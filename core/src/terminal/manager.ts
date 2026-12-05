import { randomUUID } from 'node:crypto';
import type { Provider, TerminalCtlError, TerminalKind, TerminalView } from '../../../shared/types';
import { killPidTree } from '../providers/processTree';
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
  killTree?: (pid: number) => Promise<void>;
}

interface Term {
  view: TerminalView;
  pty: PtyProcess;
  ring: OutputRing;
  pending: string;
  flushTimer: unknown;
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
  /** Closed but not yet dead: they still count toward the limit, so open/close cannot pile up processes. */
  const dying = new Set<Term>();
  let disposed = false;

  const sizeOk = (cols: number, rows: number) => Number.isInteger(cols) && Number.isInteger(rows)
    && cols >= limits.minCols && cols <= limits.maxCols && rows >= limits.minRows && rows <= limits.maxRows;
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(v) ? Math.trunc(v) : lo));
  const list = (): TerminalView[] => Array.from(terms.values(), t => ({ ...t.view }));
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
      closing: undefined, exited, markExited, disposers: [] };
    terms.set(view.id, term);
    try {
      term.disposers.push(pty.onData(data => {
        if (term.closing || term.view.exited || typeof data !== 'string' || data === '') return;
        term.pending += data;
        // A flood flushes early instead of growing the pending buffer past the replay cap.
        if (term.pending.length >= limits.ringCap) flush(term);
        else term.flushTimer ??= timers.setTimeout(() => { term.flushTimer = undefined; flush(term); }, limits.coalesceMs);
      }));
      term.disposers.push(pty.onExit(e => {
        if (term.view.exited) return;
        flush(term);
        term.view.exited = true;
        term.view.exitCode = typeof e?.exitCode === 'number' && Number.isFinite(e.exitCode) ? e.exitCode : null;
        term.markExited();
        if (term.closing) return;
        report(() => opts.onExit(view.id, term.view.exitCode));
        changed();
      }));
    } catch (error) {
      // Listener wiring failed: do not keep an unobservable process.
      console.error('terminal: pty wiring failed:', error);
      terms.delete(view.id);
      dying.add(term);
      term.closing = stop(term).then(() => true, () => true).finally(() => { dying.delete(term); });
      return { ok: false, error: 'spawn-failed' };
    }
    changed();
    return { ok: true, view: { ...view } };
  };

  /** kill(), then a tree kill if no exit arrived within the grace period. Never rejects. */
  const stop = async (term: Term): Promise<void> => {
    // Also after an exit: on Windows kill() releases the ConPTY handles, which otherwise stay open.
    try { term.pty.kill(); } catch { /* already gone */ }
    if (!term.view.exited) {
      let timer: unknown;
      const graceOver = new Promise<'grace'>(resolve => { timer = timers.setTimeout(() => resolve('grace'), limits.graceMs); });
      const outcome = await Promise.race([term.exited.then(() => 'exit' as const), graceOver]);
      timers.clearTimeout(timer);
      if (outcome === 'grace') {
        try { await killTree(term.pty.pid); } catch (error) { console.error('terminal: tree kill failed:', error); }
      }
    }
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
    terms.delete(id);
    dying.add(term);
    term.closing = stop(term).then(() => true, () => true).finally(() => { dying.delete(term); });
    changed();
    return term.closing;
  };

  return {
    open,
    write(id, data) {
      const term = terms.get(id);
      if (!term || term.closing || term.view.exited || typeof data !== 'string' || data.length > limits.maxInput) return false;
      try { term.pty.write(data); return true; } catch { return false; }
    },
    resize(id, cols, rows) {
      const term = terms.get(id);
      if (!term || term.closing || term.view.exited || !sizeOk(cols, rows)) return false;
      try { term.pty.resize(cols, rows); } catch { return false; }
      term.view.cols = cols;
      term.view.rows = rows;
      return true;
    },
    replay(id) {
      const term = terms.get(id);
      return term ? term.ring.snapshot() : null;
    },
    close,
    list,
    async closeAll() {
      disposed = true;
      const closing = [...terms.keys()].map(id => close(id));
      const pending = [...dying].map(t => t.closing ?? Promise.resolve(true));
      await Promise.all([...closing, ...pending]);
    },
  };
}
