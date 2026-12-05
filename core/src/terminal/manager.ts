import { randomUUID } from 'node:crypto';
import type { Provider, TerminalCtlError, TerminalKind, TerminalView } from '../../../shared/types';
import { killPidTree } from '../providers/processTree';
import { createProcessJob, type ProcessJob } from '../process/job';
import type { PtyProcess, PtySpawn } from './pty';
import { OutputRing } from './ring';
import { scrubTerminalEnv } from './shell';

export interface TerminalLimits {
  maxTerminals: number; maxInput: number; ringCap: number; coalesceMs: number; graceMs: number;
  minCols: number; maxCols: number; minRows: number; maxRows: number;
}
export const TERMINAL_LIMITS: Readonly<TerminalLimits> = Object.freeze({
  maxTerminals: 8, maxInput: 65_536, ringCap: 512 * 1024, coalesceMs: 16, graceMs: 2000,
  minCols: 2, maxCols: 500, minRows: 1, maxRows: 200,
});
export const TERMINAL_ID = /^term-[0-9a-f-]{36}$/;

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
// Looked up at call time, so fake timers installed after creation still apply.
const defaultTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: handle => clearTimeout(handle as NodeJS.Timeout),
};

export type TermLaunch = { file: string; args: string[]; cwd: string; title: string };
export type TermMeta = { kind: TerminalKind; provider: Provider | null; workspaceId: string | null };
export type TermOpenResult = { ok: true; view: TerminalView } | { ok: false; error: TerminalCtlError };

export interface TerminalManager {
  open(meta: TermMeta, launch: TermLaunch, size: { cols: number; rows: number }): TermOpenResult;
  write(id: string, data: string): boolean;
  resize(id: string, cols: number, rows: number): boolean;
  replay(id: string): { data: string; truncated: boolean } | null;
  close(id: string): Promise<boolean>;
  list(): TerminalView[];
  closeAll(): Promise<void>;
}

export interface TerminalManagerOptions {
  spawn: PtySpawn | null;
  env: () => Record<string, string>;
  onData(id: string, data: string): void;
  onExit(id: string, exitCode: number | null): void;
  onChange(list: TerminalView[]): void;
  limits?: Partial<TerminalLimits>;
  timers?: Timers;
  now?: () => number;
  killTree?: typeof killPidTree;
  platform?: NodeJS.Platform;
  createJob?: () => ProcessJob;
}

interface Term {
  view: TerminalView;
  pty: PtyProcess;
  ring: OutputRing;
  pending: string;
  flushTimer: unknown;
  exitTimer?: unknown;
  observedExit: boolean;
  groupCleanup?: Promise<void>;
  paused: boolean;
  job?: ProcessJob;
  /** Set once close() started: no more output or events are reported for it. */
  closing: Promise<boolean> | undefined;
  /** Resolves when the process exited (or immediately if it already had). */
  exited: Promise<void>;
  markExited: () => void;
  disposers: { dispose(): void }[];
}

export function createTerminalManager(opts: TerminalManagerOptions): TerminalManager {
  const limits: TerminalLimits = { ...TERMINAL_LIMITS, ...opts.limits };
  const timers = opts.timers ?? defaultTimers;
  const now = opts.now ?? Date.now;
  const killTree = opts.killTree ?? killPidTree;
  /** Listed terminals, in open order. */
  const terms = new Map<string, Term>();
  const dying = new Set<Promise<void>>();
  const windows = (opts.platform ?? process.platform) === 'win32';
  let disposed = false;

  const sizeOk = (cols: number, rows: number) => Number.isInteger(cols) && Number.isInteger(rows)
    && cols >= limits.minCols && cols <= limits.maxCols && rows >= limits.minRows && rows <= limits.maxRows;
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(v) ? Math.trunc(v) : lo));
  const list = (): TerminalView[] => Array.from(terms.values()).filter(t => !t.closing).map(t => ({ ...t.view }));
  const changed = () => {
    try { opts.onChange(list()); } catch (error) { console.error('terminal: onChange failed:', error); }
  };
  const report = (fn: () => void) => {
    try { fn(); } catch (error) { console.error('terminal: listener failed:', error); }
  };

  const flush = (term: Term) => {
    if (term.flushTimer !== undefined) { timers.clearTimeout(term.flushTimer); term.flushTimer = undefined; }
    if (term.pending === '' || term.closing) { term.pending = ''; return; }
    const data = term.pending;
    term.pending = '';
    term.ring.push(data);
    report(() => opts.onData(term.view.id, data));
    if (term.paused) {
      term.paused = false;
      if (!term.closing) report(() => term.pty.resume());
    }
  };

  const open: TerminalManager['open'] = (meta, launch, size) => {
    if (disposed || !opts.spawn) return { ok: false, error: 'terminal-unavailable' };
    if (terms.size + dying.size >= limits.maxTerminals) return { ok: false, error: 'terminal-limit' };
    const cols = clamp(size.cols, limits.minCols, limits.maxCols);
    const rows = clamp(size.rows, limits.minRows, limits.maxRows);
    let pty: PtyProcess;
    try {
      pty = opts.spawn(launch.file, launch.args.slice(), {
        cwd: launch.cwd, env: scrubTerminalEnv(opts.env()), cols, rows, name: 'xterm-256color',
      });
    } catch (error) {
      console.error('terminal: spawn failed:', error instanceof Error ? error.message : String(error));
      return { ok: false, error: 'spawn-failed' };
    }
    const view: TerminalView = {
      id: `term-${randomUUID()}`, kind: meta.kind, provider: meta.provider, workspaceId: meta.workspaceId,
      cwd: launch.cwd, title: launch.title, cols, rows, exited: false, exitCode: null, createdAt: now(),
    };
    let markExited!: () => void;
    const exited = new Promise<void>(resolve => { markExited = resolve; });
    const term: Term = { view, pty, ring: new OutputRing(limits.ringCap), pending: '', flushTimer: undefined,
      closing: undefined, exited, markExited, disposers: [], paused: false, observedExit: false };
    terms.set(view.id, term);
    try {
      term.disposers.push(pty.onData(data => {
        if (term.closing || term.view.exited || typeof data !== 'string' || data === '') return;
        term.pending += data;
        term.flushTimer ??= timers.setTimeout(() => flush(term), limits.coalesceMs);
        if (!term.paused && term.pending.length >= limits.ringCap) {
          term.paused = true;
          pty.pause();
        }
      }));
      term.disposers.push(pty.onExit(e => {
        if (term.observedExit) return;
        term.observedExit = true;
        term.markExited();
        if (!windows) {
          // A terminal may remain listed for hours. Clean up while the group ID is fresh.
          term.groupCleanup = killTree(pty.pid, false).catch(error => console.error('terminal: group cleanup failed:', error));
        }
        const code = !e?.signal && Number.isFinite(e?.exitCode) ? e.exitCode : null;
        // ConPTY may deliver its final data after announcing the process exit.
        term.exitTimer = timers.setTimeout(() => {
          flush(term);
          term.view.exited = true;
          term.view.exitCode = code;
          if (!term.closing) {
            report(() => opts.onExit(view.id, code));
            changed();
          }
        }, limits.coalesceMs);
      }));
    } catch (error) {
      // Listener wiring failed: do not keep an unobservable process.
      console.error('terminal: pty wiring failed:', error);
      terms.delete(view.id);
      disposeListeners(term);
      const cleanup = stop(term).finally(() => {
        releasePty(term);
        dying.delete(cleanup);
      });
      dying.add(cleanup);
      void cleanup.catch(error => console.error('terminal: spawn cleanup failed:', error));
      return { ok: false, error: 'spawn-failed' };
    }
    if (windows && !term.observedExit) {
      let job: ProcessJob | undefined;
      try {
        job = (opts.createJob ?? createProcessJob)();
        job.assign(pty.pid);
        term.job = job;
      } catch {
        job?.close();
      }
    }
    changed();
    return { ok: true, view: { ...view } };
  };

  const stop = async (term: Term): Promise<void> => {
    if (windows) {
      if (term.job) term.job.close();
      else if (!term.observedExit) {
        try { await killTree(term.pty.pid); }
        catch (error) { if (!term.observedExit) throw error; }
      }
      return;
    }
    if (!term.observedExit) {
      try { term.pty.kill(); } catch { /* escalate after grace */ }
    }
    if (!term.observedExit) {
      let timer: unknown;
      const graceOver = new Promise<'grace'>(resolve => { timer = timers.setTimeout(() => resolve('grace'), limits.graceMs); });
      await Promise.race([term.exited, graceOver]);
      timers.clearTimeout(timer);
    }
    if (!term.observedExit) {
      try { await killTree(term.pty.pid, true); }
      catch (error) { if (!term.observedExit) throw error; }
    }
    await term.groupCleanup;
  };

  const releasePty = (term: Term) => {
    if (windows) report(() => term.pty.release?.());
  };

  const disposeListeners = (term: Term) => {
    timers.clearTimeout(term.flushTimer);
    timers.clearTimeout(term.exitTimer);
    for (const d of term.disposers.splice(0)) {
      try { d.dispose(); } catch { /* ignore */ }
    }
  };

  const close: TerminalManager['close'] = id => {
    const term = terms.get(id);
    if (!term) return Promise.resolve(false);
    if (term.closing) return term.closing;
    // Output not yet flushed is dropped: nothing more is reported for a closed terminal.
    if (term.flushTimer !== undefined) { timers.clearTimeout(term.flushTimer); term.flushTimer = undefined; }
    term.pending = '';
    let resolve!: (closed: boolean) => void;
    let reject!: (error: unknown) => void;
    const closing = new Promise<boolean>((yes, no) => { resolve = yes; reject = no; });
    term.closing = closing;
    changed();
    void stop(term).then(() => {
      disposeListeners(term);
      releasePty(term);
      terms.delete(id);
      resolve(true);
    }, error => {
      if (disposed) {
        disposeListeners(term);
        releasePty(term);
        terms.delete(id);
        reject(error);
        return;
      }
      term.closing = undefined;
      if (term.paused && !term.observedExit) {
        term.paused = false;
        report(() => term.pty.resume());
      }
      changed();
      reject(error);
    });
    return closing;
  };

  return {
    open,
    write(id, data) {
      const term = terms.get(id);
      if (!term || term.closing || term.observedExit || typeof data !== 'string' || data.length > limits.maxInput) return false;
      try { term.pty.write(data); return true; } catch { return false; }
    },
    resize(id, cols, rows) {
      const term = terms.get(id);
      if (!term || term.closing || term.observedExit || !sizeOk(cols, rows)) return false;
      try { term.pty.resize(cols, rows); } catch { return false; }
      term.view.cols = cols;
      term.view.rows = rows;
      return true;
    },
    replay(id) {
      const term = terms.get(id);
      return term && !term.closing ? term.ring.snapshot() : null;
    },
    close,
    list,
    async closeAll() {
      disposed = true;
      const closing = [...terms.keys()].map(id => close(id));
      const outcomes = await Promise.allSettled([...closing, ...dying]);
      const errors = outcomes.flatMap(r => r.status === 'rejected' ? [r.reason] : []);
      if (errors.length) throw new AggregateError(errors, 'Terminal shutdown failed');
    },
  };
}
