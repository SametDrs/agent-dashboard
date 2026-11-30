// Controlled sessions: owns every provider process the app started, turns adapter events into persisted
// chat items, and keeps the per-session status machine (see CONST.md "Session manager").
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import path from 'node:path';
import type {
  ApprovalAnswer, ChatItem, ControlledSession, CtlError, CtlStatus, PendingApproval, PermissionMode, Provider,
} from '../../../shared/types';
import { CLAUDE_EFFORTS } from '../providers/claude/adapter';
import type { AdapterEvent, ApprovalAsk, ProviderAdapter, ProviderSession } from '../providers/types';
import { lineDiff } from '../readers/claude';
import type { SessionPatch, SessionRecord, SessionRepo } from './repo';

/** Persisted text fields and approval details are capped at this many UTF-16 units. */
export const TEXT_CAP = 16_000;
/** Chat page size for chatSubscribe / chatOlder. */
export const CHAT_PAGE = 200;
const DELTA_MS = 50;
const TITLE_LEN = 60;
const WRITE_PREVIEW_LINES = 200;
const DIFF_CONTEXT = 3;

/** Efforts known without a resolved adapter (a loaded session before its first resume). */
const KNOWN_EFFORTS: Record<Provider, readonly string[]> = { claude: CLAUDE_EFFORTS, codex: [], agy: [] };

type AdapterSource = ProviderAdapter | null | (() => ProviderAdapter | null);
type ItemBody = ChatItem extends infer T ? T extends ChatItem ? Omit<T, 'seq' | 'ts'> : never : never;

export interface SessionManagerOptions {
  repo: SessionRepo;
  /** An adapter, or a function resolving one at create/resume time (null = binary not found). */
  adapters: { claude: AdapterSource };
  now?: () => number;
  publish: (s: ControlledSession) => void;
  chat: (sessionId: string, items: ChatItem[]) => void;
  delta: (sessionId: string, text: string) => void;
  log?: (msg: string) => void;
}
export interface CreateRequest {
  provider: 'claude'; cwd: string; model: string | null; effort: string | null; permissionMode: PermissionMode;
}
export interface SetRequest { model?: string; effort?: string; permissionMode?: PermissionMode }
export type CreateResult = { ok: true; sessionId: string } | { ok: false; error: CtlError; detail?: string };

interface Runtime {
  rec: SessionRecord;
  status: CtlStatus;
  /** A process is attached or about to start (a deferred start waits for the previous process to exit). */
  live: boolean;
  proc: ProviderSession | null;
  /** Model reported by the CLI's init (display only; the record keeps the requested model). */
  resolvedModel: string | null;
  /** Bumped on every attach and detach: events of an older process are ignored. */
  gen: number;
  initSeen: boolean;
  /** Messages sent while a deferred start waits; written once the process exists. */
  outbox: string[];
  /** close() of the previous process; a resume starts only after it resolved. */
  closing: Promise<void> | null;
  pending: PendingApproval[];
  models: { value: string; label: string }[];
  efforts: string[];
  costUsd: number | null;
  lastSeq: number;
  titled: boolean;
  deltaText: string;
  deltaTimer: NodeJS.Timeout | null;
}

const WIN_ABSOLUTE = /^(?:[a-zA-Z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/;

function isDirectory(cwd: string): boolean {
  const absolute = process.platform === 'win32' ? WIN_ABSOLUTE.test(cwd) : path.isAbsolute(cwd);
  if (!absolute) return false;
  try { return statSync(cwd).isDirectory(); } catch { return false; }
}

/** Cuts to `max` UTF-16 units without leaving a lone high surrogate at the end. */
function clip(text: string, max = TEXT_CAP): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}
function capped(text: string): { text: string; truncated?: true } {
  return text.length <= TEXT_CAP ? { text } : { text: clip(text), truncated: true };
}
/** Keeps the last `max` UTF-16 units without starting on a lone low surrogate. */
function tail(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 0) return '';
  const cut = text.slice(text.length - max);
  const first = cut.charCodeAt(0);
  return first >= 0xdc00 && first <= 0xdfff ? cut.slice(1) : cut;
}
/** `{code, stderr}` as JSON within TEXT_CAP: stderr is cut (keeping its end) before encoding, never the JSON. */
function noticeDetail(code: number | null, stderr: string): string {
  const encode = (text: string) => JSON.stringify({ code, stderr: text });
  if (encode(stderr).length <= TEXT_CAP) return encode(stderr);
  // Longest tail that still fits once escaped (the encoded length grows with the tail length).
  let lo = 0, hi = stderr.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (encode(tail(stderr, mid)).length <= TEXT_CAP) lo = mid;
    else hi = mid - 1;
  }
  return encode(tail(stderr, lo));
}
function defaultTitle(cwd: string): string {
  return clip(path.basename(cwd) || cwd, TITLE_LEN);
}
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function obj(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
}
function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}
function pretty(value: unknown): string {
  if (value === undefined) return '';
  try { return JSON.stringify(value, null, 2) ?? ''; } catch { return String(value); }
}

function hunk(oldS: string, newS: string): string {
  const d = lineDiff(oldS, newS);
  return [
    '@@',
    ...d.ctxBefore.slice(-DIFF_CONTEXT).map(l => ' ' + l),
    ...d.removed.map(l => '-' + l),
    ...d.added.map(l => '+' + l),
    ...d.ctxAfter.slice(0, DIFF_CONTEXT).map(l => ' ' + l),
  ].join('\n');
}

export function approvalSummary(tool: string, input: unknown): string {
  const i = obj(input);
  const pick = tool === 'Bash' ? str(i.command)
    : tool === 'Edit' || tool === 'Write' || tool === 'MultiEdit' ? str(i.file_path) : null;
  return clip(pick || tool);
}

export function approvalDetail(tool: string, input: unknown): string {
  const i = obj(input);
  let detail: string | null = null;
  if (tool === 'Edit') {
    const a = str(i.old_string), b = str(i.new_string);
    if (a !== null && b !== null) detail = hunk(a, b);
  } else if (tool === 'MultiEdit' && Array.isArray(i.edits)) {
    const hunks: string[] = [];
    let total = 0;
    for (const e of i.edits) {
      const a = str(obj(e).old_string), b = str(obj(e).new_string);
      if (a === null || b === null) continue;
      const h = hunk(a, b);
      hunks.push(h);
      total += h.length;
      if (total > TEXT_CAP) break;
    }
    detail = hunks.join('\n');
  } else if (tool === 'Write') {
    const content = str(i.content);
    if (content !== null) detail = content.split('\n', WRITE_PREVIEW_LINES).join('\n');
  } else if (tool === 'ExitPlanMode') {
    detail = str(i.plan);
  } else if (tool === 'AskUserQuestion' && i.questions !== undefined) {
    detail = pretty(i.questions);
  }
  return clip(detail ?? pretty(input));
}

export class SessionManager {
  private readonly sessions = new Map<string, Runtime>();
  private readonly closings = new Set<Promise<void>>();
  private readonly now: () => number;
  private readonly log: (msg: string) => void;
  private closed = false;

  constructor(private readonly opts: SessionManagerOptions) {
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (m => console.warn(`[sessions] ${m}`));
  }

  /** Open records → status 'idle', live false; they resume lazily (`--resume`) on send or restart. */
  load(): void {
    for (const rec of this.opts.repo.open()) {
      if (this.sessions.has(rec.id)) continue;
      const rt = this.runtime(rec, 'idle');
      rt.lastSeq = this.opts.repo.lastSeq(rec.id);
      this.sessions.set(rec.id, rt);
    }
  }

  list(): ControlledSession[] {
    return [...this.sessions.values()].map(rt => this.view(rt));
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  async create(req: CreateRequest): Promise<CreateResult> {
    if (this.closed) return { ok: false, error: 'spawn-failed' };
    if (!isDirectory(req.cwd)) return { ok: false, error: 'invalid-cwd' };
    const adapter = this.adapter(req.provider);
    if (!adapter) return { ok: false, error: 'claude-not-found' };
    if (req.effort !== null && !adapter.efforts.includes(req.effort)) return { ok: false, error: 'invalid-input' };
    const id = randomUUID();
    const now = this.now();
    const rec: SessionRecord = {
      id, provider: req.provider, nativeId: id, cwd: req.cwd, model: req.model, effort: req.effort,
      permissionMode: req.permissionMode, parentId: null, title: defaultTitle(req.cwd),
      createdAt: now, updatedAt: now, endedAt: null,
    };
    const rt = this.runtime(rec, 'starting');
    rt.efforts = [...adapter.efforts];
    // The record exists before start(): an adapter may emit events (even exit) synchronously.
    try {
      this.opts.repo.insert(rec);
    } catch (error) {
      return { ok: false, error: 'spawn-failed', detail: message(error) };
    }
    this.sessions.set(id, rt);
    rt.live = true;
    const gen = ++rt.gen;
    let proc: ProviderSession;
    try {
      proc = adapter.start(
        { cwd: rec.cwd, model: rec.model, effort: rec.effort, permissionMode: rec.permissionMode, sessionId: id, resume: false },
        e => this.onEvent(rt, gen, e),
      );
    } catch (error) {
      rt.gen++;
      this.sessions.delete(id);
      try { this.opts.repo.remove(id); } catch (e) { this.log(`remove failed: ${message(e)}`); }
      return { ok: false, error: 'spawn-failed', detail: message(error) };
    }
    this.adopt(rt, gen, proc);
    this.publish(rt);
    return { ok: true, sessionId: id };
  }

  send(sessionId: string, text: string): CtlError | null {
    const rt = this.sessions.get(sessionId);
    if (!rt) return 'unknown-session';
    if (rt.status === 'ended') return 'ended';
    if (this.closed) return 'spawn-failed';
    // While a turn runs the message is still written: the CLI queues it.
    if (!rt.live) {
      const error = this.resume(rt);
      if (error) {
        this.publish(rt);
        return error;
      }
    }
    if (!rt.titled) {
      const title = clip(text.trim().replace(/\s+/g, ' '), TITLE_LEN);
      if (title) {
        rt.titled = true;
        rt.rec.title = title;
        this.opts.repo.update(rt.rec.id, { title });
      }
    }
    this.append(rt, { kind: 'user', ...capped(text) });
    if (rt.status !== 'waiting') rt.status = 'running';
    if (rt.proc) rt.proc.send(text);
    else rt.outbox.push(text);
    this.touch(rt);
    this.publish(rt);
    return null;
  }

  /** Answers a pending approval. An unknown or already answered id is ignored (null). */
  approve(sessionId: string, approvalId: string, answer: ApprovalAnswer): CtlError | null {
    const rt = this.sessions.get(sessionId);
    if (!rt) return 'unknown-session';
    if (rt.status === 'ended' || this.closed) return 'ended';
    const p = rt.pending.find(x => x.id === approvalId);
    if (!p) return null;
    if (answer.decision === 'answer' && p.kind !== 'question') return 'invalid-input';
    const ok = rt.proc ? rt.proc.respond(p.id, answer) : false;
    rt.pending = rt.pending.filter(x => x !== p);
    // false: the CLI no longer waits for it (answered elsewhere or dropped); it cannot be answered any more.
    this.append(rt, { kind: 'approval', approvalId: p.id, tool: p.tool, summary: p.summary, decision: ok ? answer.decision : 'cancelled' });
    if (rt.pending.length === 0 && rt.status === 'waiting') rt.status = 'running';
    this.publish(rt);
    return null;
  }

  /**
   * Forwarded only while a turn runs; otherwise a no-op (an interrupt mark would leak into the next turn).
   * During a deferred start (no process yet) the start is cancelled and the queued messages are dropped.
   */
  interrupt(sessionId: string): CtlError | null {
    const rt = this.sessions.get(sessionId);
    if (!rt) return 'unknown-session';
    if (rt.status === 'ended' || this.closed) return 'ended';
    if (rt.status !== 'running' && rt.status !== 'waiting') return null;
    if (rt.proc) {
      rt.proc.interrupt().catch(error => this.log(`interrupt failed: ${message(error)}`));
    } else if (rt.live) {
      this.detach(rt);
      rt.status = 'idle';
      this.publish(rt);
    }
    return null;
  }

  set(sessionId: string, req: SetRequest): CtlError | null {
    const rt = this.sessions.get(sessionId);
    if (!rt) return 'unknown-session';
    if (rt.status === 'ended' || this.closed) return 'ended';
    const effortChange = req.effort !== undefined && req.effort !== rt.rec.effort;
    if (effortChange) {
      if (!rt.efforts.includes(req.effort!)) return 'invalid-input';
      if (rt.status === 'running' || rt.status === 'waiting') return 'busy';
    }
    const patch: SessionPatch = {};
    if (effortChange) {
      // No effort control request exists: close now, the next send resumes with the new --effort.
      if (rt.live) {
        this.detach(rt);
        if (rt.status === 'starting') rt.status = 'idle';
      }
      patch.effort = req.effort;
    }
    const live = rt.live && rt.proc ? rt.proc : null;
    const gen = rt.gen;
    if (req.model !== undefined && req.model !== rt.rec.model) {
      const prev = rt.rec.model;
      const wanted = req.model;
      patch.model = wanted;
      rt.resolvedModel = null; // unknown until the next init
      live?.setModel(wanted).catch(error => this.revert(rt, gen, 'model', wanted, prev, error));
    }
    if (req.permissionMode !== undefined && req.permissionMode !== rt.rec.permissionMode) {
      const prev = rt.rec.permissionMode;
      const wanted = req.permissionMode;
      patch.permissionMode = wanted;
      live?.setPermissionMode(wanted).catch(error => this.revert(rt, gen, 'permissionMode', wanted, prev, error));
    }
    if (Object.keys(patch).length > 0) {
      patch.updatedAt = this.now();
      this.opts.repo.update(rt.rec.id, patch);
      Object.assign(rt.rec, patch);
    }
    this.publish(rt);
    return null;
  }

  /** A live model/mode change the CLI rejected: the record goes back to what the process still uses. */
  private revert<K extends 'model' | 'permissionMode'>(
    rt: Runtime, gen: number, key: K, wanted: SessionRecord[K], prev: SessionRecord[K], error: unknown,
  ) {
    this.log(`set ${key} failed: ${message(error)}`);
    // A newer process or a newer value supersedes this change; nothing to undo.
    if (this.closed || rt.gen !== gen || rt.status === 'ended' || rt.rec[key] !== wanted) return;
    try {
      this.opts.repo.update(rt.rec.id, { [key]: prev });
      rt.rec[key] = prev;
      this.publish(rt);
    } catch (e) {
      this.log(`revert ${key} failed: ${message(e)}`);
    }
  }

  end(sessionId: string): CtlError | null {
    const rt = this.sessions.get(sessionId);
    if (!rt) return 'unknown-session';
    if (rt.status === 'ended' || this.closed) return 'ended';
    if (rt.live) this.detach(rt);
    rt.status = 'ended';
    const now = this.now();
    rt.rec.endedAt = now;
    rt.rec.updatedAt = now;
    this.opts.repo.update(rt.rec.id, { endedAt: now, updatedAt: now });
    this.publish(rt);
    return null;
  }

  /** Closes the process if any and resumes with `--resume` (the recovery path after an error). */
  restart(sessionId: string): CtlError | null {
    const rt = this.sessions.get(sessionId);
    if (!rt) return 'unknown-session';
    if (rt.status === 'ended') return 'ended';
    if (this.closed) return 'spawn-failed';
    if (rt.live) {
      this.detach(rt);
      // The turn died with the process; stays 'error' if the resume below fails.
      if (rt.status === 'starting' || rt.status === 'running' || rt.status === 'waiting') rt.status = 'error';
    }
    const error = this.resume(rt);
    this.publish(rt);
    return error;
  }

  /** The streaming text not yet replaced by its assistant item ('' when none). */
  currentDelta(sessionId: string): string {
    return this.sessions.get(sessionId)?.deltaText ?? '';
  }

  page(sessionId: string, beforeSeq: number | null): { items: ChatItem[]; hasMore: boolean } {
    return this.opts.repo.page(sessionId, beforeSeq, CHAT_PAGE);
  }

  /** Closes every live process and waits for them to exit. Records are not marked ended. Idempotent. */
  async closeAll(): Promise<void> {
    this.closed = true;
    for (const rt of this.sessions.values()) {
      if (!rt.live) continue;
      try { this.detach(rt); } catch (error) { this.log(`detach failed: ${message(error)}`); }
      // The turn died with the process; after a restart the session resumes lazily.
      if (rt.status === 'starting' || rt.status === 'running' || rt.status === 'waiting') rt.status = 'idle';
    }
    await Promise.allSettled([...this.closings]);
  }

  // ---- internals ----

  private runtime(rec: SessionRecord, status: CtlStatus): Runtime {
    return {
      rec, status, live: false, proc: null, resolvedModel: null, gen: 0, initSeen: false, outbox: [], closing: null, pending: [],
      models: [], efforts: [...KNOWN_EFFORTS[rec.provider]], costUsd: null, lastSeq: -1,
      titled: rec.title !== defaultTitle(rec.cwd), deltaText: '', deltaTimer: null,
    };
  }

  private adapter(provider: Provider): ProviderAdapter | null {
    if (provider !== 'claude') return null;
    const source = this.opts.adapters.claude;
    try {
      return typeof source === 'function' ? source() : source;
    } catch (error) {
      this.log(`adapter lookup failed: ${message(error)}`);
      return null;
    }
  }

  private view(rt: Runtime): ControlledSession {
    const r = rt.rec;
    return {
      id: r.id, provider: r.provider, nativeId: r.nativeId, cwd: r.cwd, title: r.title, model: r.model,
      resolvedModel: rt.resolvedModel, effort: r.effort,
      permissionMode: r.permissionMode, status: rt.status, live: rt.live,
      models: rt.models.map(m => ({ ...m })), efforts: [...rt.efforts], pending: rt.pending.map(p => ({ ...p })),
      costUsd: rt.costUsd, createdAt: r.createdAt, endedAt: r.endedAt,
    };
  }

  private publish(rt: Runtime) {
    try { this.opts.publish(this.view(rt)); } catch (error) { this.log(`publish listener threw: ${message(error)}`); }
  }

  private append(rt: Runtime, body: ItemBody) {
    const item = { ...body, seq: rt.lastSeq + 1, ts: this.now() } as ChatItem;
    this.opts.repo.appendItem(rt.rec.id, item);
    rt.lastSeq = item.seq;
    try { this.opts.chat(rt.rec.id, [item]); } catch (error) { this.log(`chat listener threw: ${message(error)}`); }
  }

  private emitDelta(rt: Runtime, text: string) {
    try { this.opts.delta(rt.rec.id, text); } catch (error) { this.log(`delta listener threw: ${message(error)}`); }
  }

  private touch(rt: Runtime) {
    rt.rec.updatedAt = this.now();
    this.opts.repo.update(rt.rec.id, { updatedAt: rt.rec.updatedAt });
  }

  /** Drops the streaming text; tells the client to clear it if anything was shown or scheduled. */
  private resetDelta(rt: Runtime, notify: 'always' | 'ifAny') {
    const had = rt.deltaText !== '' || rt.deltaTimer !== null;
    if (rt.deltaTimer) clearTimeout(rt.deltaTimer);
    rt.deltaTimer = null;
    rt.deltaText = '';
    if (notify === 'always' || had) this.emitDelta(rt, '');
  }

  private cancelPending(rt: Runtime) {
    const pending = rt.pending;
    rt.pending = [];
    for (const p of pending) {
      this.append(rt, { kind: 'approval', approvalId: p.id, tool: p.tool, summary: p.summary, decision: 'cancelled' });
    }
  }

  /** Detaches the current process (its later events are ignored) and closes it. Status is the caller's. */
  private detach(rt: Runtime) {
    rt.gen++;
    const proc = rt.proc;
    rt.proc = null;
    rt.live = false;
    rt.outbox = [];
    // Close first: a failing database write below must never leak the child process.
    if (proc) this.trackClose(rt, proc);
    try { this.cancelPending(rt); } catch (error) { this.log(`cancel approvals failed: ${message(error)}`); }
    if (rt.deltaText !== '' || rt.deltaTimer !== null) this.resetDelta(rt, 'always');
  }

  /** Attaches a started process unless it already exited (or was detached) inside start(). */
  private adopt(rt: Runtime, gen: number, proc: ProviderSession): boolean {
    if (rt.gen === gen && !this.closed) {
      rt.proc = proc;
      return true;
    }
    this.trackClose(rt, proc);
    return false;
  }

  private trackClose(rt: Runtime, proc: ProviderSession) {
    let closing: Promise<void>;
    try {
      closing = proc.close().catch(error => this.log(`close failed: ${message(error)}`));
    } catch (error) {
      this.log(`close failed: ${message(error)}`);
      return;
    }
    const tracked: Promise<void> = closing.then(() => {
      this.closings.delete(tracked);
      if (rt.closing === tracked) rt.closing = null;
    });
    rt.closing = tracked;
    this.closings.add(tracked);
  }

  /** Starts the adapter with `resume: true` (after the previous process exited). */
  private resume(rt: Runtime): CtlError | null {
    if (this.closed) return 'spawn-failed';
    if (!isDirectory(rt.rec.cwd)) return 'invalid-cwd';
    const adapter = this.adapter(rt.rec.provider);
    if (!adapter) return 'claude-not-found';
    rt.efforts = [...adapter.efforts];
    rt.live = true;
    rt.status = 'starting';
    rt.initSeen = false;
    rt.outbox = [];
    const gen = ++rt.gen;
    const begin = (): CtlError | null => {
      if (rt.gen !== gen || this.closed) return null;
      const r = rt.rec;
      let proc: ProviderSession;
      try {
        proc = adapter.start(
          { cwd: r.cwd, model: r.model, effort: r.effort, permissionMode: r.permissionMode, sessionId: r.nativeId, resume: true },
          e => this.onEvent(rt, gen, e),
        );
      } catch (error) {
        this.failStart(rt, message(error));
        return 'spawn-failed';
      }
      // Exited inside start(): the exit handler already recorded it.
      if (!this.adopt(rt, gen, proc)) return 'spawn-failed';
      this.append(rt, { kind: 'notice', code: 'resumed' });
      const queued = rt.outbox;
      rt.outbox = [];
      for (const text of queued) proc.send(text);
      return null;
    };
    if (!rt.closing) return begin();
    const deferred = () => {
      try {
        if (begin()) this.publish(rt);
      } catch (error) { this.log(`deferred resume failed: ${message(error)}`); }
    };
    void rt.closing.then(deferred, deferred);
    return null;
  }

  private failStart(rt: Runtime, detail: string) {
    rt.gen++;
    rt.proc = null;
    rt.live = false;
    rt.outbox = [];
    rt.status = 'error';
    this.cancelPending(rt);
    this.resetDelta(rt, 'ifAny');
    this.append(rt, { kind: 'notice', code: 'spawnFailed', detail: noticeDetail(null, detail) });
  }

  private onEvent(rt: Runtime, gen: number, e: AdapterEvent) {
    if (gen !== rt.gen || rt.status === 'ended' || this.closed) return;
    try {
      this.handle(rt, gen, e);
    } catch (error) {
      this.log(`event ${e.type} failed: ${message(error)}`);
    }
  }

  private handle(rt: Runtime, gen: number, e: AdapterEvent) {
    switch (e.type) {
      case 'init': {
        rt.initSeen = true;
        if (e.model !== null) rt.resolvedModel = e.model;
        if (e.models.length > 0) rt.models = e.models.map(m => ({ ...m }));
        if (e.nativeId !== rt.rec.nativeId) {
          // --resume copied a session that was running elsewhere: follow the new id.
          rt.rec.nativeId = e.nativeId;
          this.opts.repo.update(rt.rec.id, { nativeId: e.nativeId });
          this.append(rt, { kind: 'notice', code: 'forked' });
        }
        if (rt.status === 'starting') rt.status = 'idle';
        this.publish(rt);
        return;
      }
      case 'delta': {
        this.activity(rt);
        // Capped like the persisted text: past the cap nothing grows and nothing more is sent.
        if (rt.deltaText.length >= TEXT_CAP - 1) return;
        rt.deltaText = clip(rt.deltaText + e.text);
        if (rt.deltaTimer) return;
        rt.deltaTimer = setTimeout(() => {
          rt.deltaTimer = null;
          if (rt.gen === gen && rt.deltaText !== '') this.emitDelta(rt, rt.deltaText);
        }, DELTA_MS);
        return;
      }
      case 'assistant': {
        this.activity(rt);
        if (rt.deltaTimer) clearTimeout(rt.deltaTimer);
        rt.deltaTimer = null;
        rt.deltaText = '';
        this.append(rt, { kind: 'assistant', ...capped(e.text) });
        this.emitDelta(rt, '');
        return;
      }
      case 'tool.call':
        this.activity(rt);
        this.append(rt, { kind: 'tool', toolUseId: e.toolUseId, name: e.name, summary: approvalSummary(e.name, e.input) });
        return;
      case 'tool.result':
        this.activity(rt);
        this.append(rt, { kind: 'toolResult', toolUseId: e.toolUseId, ok: e.ok, ...capped(e.text) });
        return;
      case 'approval.request': {
        if (rt.pending.some(p => p.id === e.ask.id)) return;
        rt.pending.push(this.pendingFrom(rt, e.ask));
        rt.status = 'waiting';
        this.publish(rt);
        return;
      }
      case 'turn.end': {
        // The adapter dropped its pending approvals on `result`; they can no longer be answered.
        this.cancelPending(rt);
        this.resetDelta(rt, 'ifAny');
        this.append(rt, { kind: 'turn', ok: e.ok, interrupted: e.interrupted, durationMs: e.durationMs, costUsd: e.costUsd });
        if (e.costUsd !== null) rt.costUsd = e.costUsd;
        rt.status = 'idle';
        this.touch(rt);
        this.publish(rt);
        return;
      }
      case 'exit': {
        const inTurn = rt.status === 'running' || rt.status === 'waiting';
        const spawnFailed = !rt.initSeen && e.code === null;
        rt.gen++;
        rt.proc = null;
        rt.live = false;
        rt.outbox = [];
        this.cancelPending(rt);
        this.resetDelta(rt, 'ifAny');
        this.append(rt, {
          kind: 'notice', code: spawnFailed ? 'spawnFailed' : 'exited',
          detail: noticeDetail(e.code, e.stderrTail),
        });
        rt.status = inTurn || e.code !== 0 ? 'error' : 'idle';
        this.touch(rt);
        this.publish(rt);
        return;
      }
    }
  }

  /** Output while idle: the CLI started a message queued during the previous turn. */
  private activity(rt: Runtime) {
    if (rt.status !== 'idle') return;
    rt.status = 'running';
    this.publish(rt);
  }

  private pendingFrom(rt: Runtime, ask: ApprovalAsk): PendingApproval {
    return {
      id: ask.id, sessionId: rt.rec.id, tool: ask.tool, kind: ask.kind,
      summary: approvalSummary(ask.tool, ask.input), detail: approvalDetail(ask.tool, ask.input),
      canAllowSession: ask.canAllowSession, createdAt: this.now(),
    };
  }
}
