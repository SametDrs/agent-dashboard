import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { watch, type FSWatcher } from 'chokidar';
import type { Limits, Provider, Session, Tokens } from '../../shared/types';
import { isStatuslineSnapshot } from './bridge/statusline';
import { DailyTokens } from './daily';
import { linkAgents } from './linking';
import type { Paths } from './paths';
import { AgyModel, readAgyConversation } from './readers/agy';
import { ClaudeTranscript, readClaudeSessionFile, readSubagentMeta, type ClaudeLive, type SubagentMeta } from './readers/claude';
import { CodexRollout } from './readers/codex';
import type { TranscriptModel } from './readers/model';
import { readStatusline } from './readers/statusline';
import { classifyExternalLiveness, isLivePid, type ExternalSessionMetadata, type ExternalSessionSnapshot } from './sessions/external';
import { Store } from './store';
import { JsonlTail } from './util/jsonlTail';
import { toWorkspace } from './util/workspace';
import { localTranscriptCwd, normalizeWorkspacePath } from './workspaces/path';

const week = 7 * 24 * 60 * 60_000;
type AgentInput = Parameters<Store['upsertAgent']>[0];
type SessionInput = { session: Session; mtime?: number; evidence?: Parameters<Store['upsertSession']>[3] };
type Statusline = NonNullable<ReturnType<typeof readStatusline>>;

export function localDay(time: number): string {
  const d = new Date(time);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}

function summarize(model: TranscriptModel) {
  const files = model.diffs();
  return {
    model: model.model(), task: model.task(), now: model.now(), steps: model.steps(), tokens: model.tokens(),
    startedAt: model.startedAt(), lastEventAt: model.lastEventAt(), finished: model.finished(),
    openToolCall: model.openToolCall(), diff: files.reduce((stat, file) => ({
      files: stat.files + 1, added: stat.added + file.added, removed: stat.removed + file.removed,
    }), { files: 0, added: 0, removed: 0 }),
  };
}

interface Transcript {
  file: string;
  id: string;
  provider: Provider;
  parent: string | null;
  cwd: string | null;
  model: ClaudeTranscript | CodexRollout | AgyModel;
  fields: ReturnType<typeof summarize>;
  firstUserText: string | null;
  tail?: JsonlTail;
  identity: string;
  mtime: number;
  days: Record<string, number>;
}

function total(tokens: Tokens | null) { return tokens ? tokens.input + tokens.output : 0; }

// Measure the reader's normalized usage at day boundaries. This preserves its
// de-duplication of split Claude messages and Codex's cumulative counter.
function ingestDays(entry: Transcript, rows: unknown[], cached: boolean) {
  let day = '';
  let start = 0;
  let previous = total(entry.fields.tokens);
  function ingest(end: number) {
    entry.model.ingest(rows.slice(start, end));
    const next = total(entry.model.tokens());
    if (next !== previous) entry.days[day] = (entry.days[day] ?? 0) + next - previous;
    previous = next;
    start = end;
  }
  for (const [i, row] of rows.entries()) {
    if (!row || typeof row !== 'object') continue;
    if (!entry.cwd && 'cwd' in row && typeof row.cwd === 'string') entry.cwd = row.cwd;
    if (cached || !('timestamp' in row) || typeof row.timestamp !== 'string') continue;
    const time = Date.parse(row.timestamp);
    if (!Number.isFinite(time)) continue;
    const nextDay = localDay(time);
    if (day && day !== nextDay) ingest(i);
    day = nextDay;
  }
  if (cached) entry.model.ingest(rows);
  else {
    day ||= localDay(entry.mtime);
    ingest(rows.length);
  }
}

function within(root: string, file: string) {
  const rel = path.relative(root, file);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

// The nearest existing ancestor also observes providers first installed after startup.
function watchAnchor(dir: string) {
  while (!existsSync(dir) && dir !== path.dirname(dir)) dir = path.dirname(dir);
  return dir;
}

// events.once() rejects on any 'error' before 'ready'. chokidar errors can be
// transient (EPERM on a busy file), so they are logged by the caller's error
// listener and startup keeps waiting; only an abort ends the wait early.
function ready(watcher: FSWatcher, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const done = () => { signal.removeEventListener('abort', aborted); resolve(); };
    const aborted = () => { watcher.off('ready', done); reject(signal.reason); };
    watcher.once('ready', done);
    signal.addEventListener('abort', aborted, { once: true });
  });
}

export class DashboardWatcher {
  private readonly transcripts = new Map<string, Transcript>();
  private readonly lives = new Map<string, ClaudeLive>();
  private readonly meta = new Map<string, SubagentMeta>();
  private readonly status = new Map<string, Statusline>();
  readonly targets = new Map<string, Transcript>();
  private externalTargets = new Set<string>();
  private sessions = new Map<string, SessionInput>();
  private agents = new Map<string, AgentInput>();
  private limits: Partial<Limits> = {};
  private lastDaily: ReturnType<DailyTokens['last7']> = [];
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly pending = new Set<string>();
  private work: Promise<void> = Promise.resolve();
  private watcher?: FSWatcher;
  private scanning = true;
  private stopped = false;

  constructor(private readonly roots: Paths, private readonly home: string, private readonly store: Store,
    private readonly daily: DailyTokens, private readonly changed: (id: string, reset: boolean) => void) {}

  private kind(file: string) {
    const r = this.roots;
    const name = path.basename(file);
    const dir = path.dirname(file);
    if (dir === r.claudeSessions && /^\d+\.json$/.test(name)) return 'live';
    if (dir === r.claudeStatuslineDir && isStatuslineSnapshot(name)) return 'status';
    if (dir === r.agyConversations && /\.db(?:-wal|-journal)?$/.test(name)) return 'agy';
    if (within(r.codexSessions, file) && /^rollout-.+\.jsonl$/.test(name)) return 'codex';
    const parts = path.relative(r.claudeProjects, file).split(path.sep);
    if (!within(r.claudeProjects, file)) return;
    if (parts.length === 2 && name.endsWith('.jsonl')) return 'claude';
    if (parts.length === 4 && parts[2] === 'subagents') {
      if (/^agent-.+\.meta\.json$/.test(name)) return 'meta';
      if (/^agent-.+\.jsonl$/.test(name)) return 'claude';
    }
  }

  async start(signal: AbortSignal) {
    const r = this.roots;
    const sources = [r.claudeSessions, r.claudeProjects, r.claudeStatuslineDir, r.codexSessions, r.agyConversations];
    const roots = [path.dirname(r.claudeSessions), r.claudeStatuslineDir, r.codexSessions, r.agyConversations];
    this.watcher = watch([...new Set(roots.map(watchAnchor))], {
      awaitWriteFinish: false, usePolling: false, followSymlinks: false,
      ignored: (raw, stat) => {
        const file = path.resolve(raw);
        if (stat?.isSymbolicLink()) return true;
        if (stat?.isFile()) return !this.kind(file);
        return !sources.some(dir => within(dir, file) || within(file, dir));
      },
    });
    this.watcher.on('all', (event, raw) => {
      if (!['add', 'change', 'unlink'].includes(event)) return;
      let file = path.resolve(raw);
      const kind = this.kind(file);
      if (!kind || this.stopped) return;
      if (kind === 'agy') file = file.replace(/-(wal|journal)$/, '');
      if (this.scanning) this.pending.add(file);
      else {
        clearTimeout(this.timers.get(file));
        this.timers.set(file, setTimeout(() => {
          this.timers.delete(file);
          this.pending.add(file);
          this.work = this.work.then(() => this.flush()).catch(error => console.error('Watcher:', error));
        }, 150));
      }
    });
    this.watcher.on('error', error => console.error('Watcher:', error));
    // Collect initial add events first. Queue live reads behind that baseline
    // so an append racing a baseline read always uses the same tail offset.
    await ready(this.watcher, signal);
    this.scanning = false;
    const baseline = this.flush(signal);
    this.work = baseline.catch(() => {});
    await baseline;
    await this.work;
  }

  async close() {
    this.stopped = true;
    for (const [file, timer] of this.timers) {
      clearTimeout(timer);
      this.pending.add(file);
    }
    this.timers.clear();
    try { await this.watcher?.close(); }
    finally {
      await this.work;
      if (!this.scanning) await this.flush();
    }
  }

  private async flush(signal?: AbortSignal) {
    const batch = Array.from(this.pending);
    this.pending.clear();
    const changes = new Map<string, boolean>();
    for (const file of batch) {
      signal?.throwIfAborted();
      try { await this.read(file, changes); }
      catch (error) { console.error('Watcher:', error); }
    }
    if (batch.length) {
      this.reconcile();
      for (const [id, reset] of changes) this.changed(id, reset);
    }
  }

  private async read(file: string, changes: Map<string, boolean>) {
    const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      return null;
    });
    const kind = this.kind(file);
    let mtime = stat?.mtimeMs ?? 0;
    if (kind === 'agy' && stat?.isFile()) {
      const wal = await lstat(file + '-wal').catch(() => null);
      if (wal?.isFile()) mtime = Math.max(mtime, wal.mtimeMs);
    }
    if (!stat?.isFile() || mtime < Date.now() - week) {
      this.lives.delete(file);
      this.meta.delete(file);
      this.status.delete(file);
      this.transcripts.delete(file);
      return;
    }
    if (kind === 'live') {
      const live = readClaudeSessionFile(file);
      if (live) this.lives.set(file, live);
      // Claude can leave a partial write while the last known PID is still live.
      return;
    }
    if (kind === 'meta') {
      const meta = readSubagentMeta(file);
      if (meta) this.meta.set(file, meta);
      return;
    }
    if (kind === 'status') {
      const status = readStatusline(file);
      if (status) this.status.set(file, status);
      return;
    }
    if (!kind) return;
    let entry = this.transcripts.get(file);
    const identity = `${stat.ino}:${stat.birthtimeMs}`;
    let cached = !entry && this.daily.isFresh(file, mtime);
    const replaced = entry && (entry.identity !== identity || (entry.tail && stat.size < entry.tail.offset));
    const reset = !entry || !!replaced;
    if (!entry || replaced) {
      const stem = path.basename(file, path.extname(file));
      const subagent = kind === 'claude' && path.basename(path.dirname(file)) === 'subagents';
      const model = kind === 'agy' ? new AgyModel() : kind === 'claude' ? new ClaudeTranscript() : new CodexRollout();
      entry = {
        file, id: kind === 'codex' ? '' : kind + ':' + (subagent ? stem.slice('agent-'.length) : stem),
        parent: subagent ? 'claude:' + path.basename(path.dirname(path.dirname(file))) : null,
        provider: kind, model, fields: summarize(model), tail: kind === 'agy' ? undefined : new JsonlTail(file),
        cwd: null, identity, mtime, days: {}, firstUserText: null,
      };
    }
    // Subscribers need the full page again when lines they already hold changed.
    let resend = reset;
    if (entry.model instanceof AgyModel) {
      const result = readAgyConversation(file, undefined, entry.model);
      if (!result) return;
      const rewritten = entry.model.takeRewritten();
      resend ||= rewritten;
      entry.cwd = result.cwd;
      // gen_metadata exposes a conversation total, without a verified call date.
      if (reset && !replaced) entry.days = this.daily.perDay(file);
      let previous = Object.values(entry.days).reduce((sum, n) => sum + n, 0);
      const current = total(entry.model.tokens());
      if (previous > current) { entry.days = {}; previous = 0; }
      const delta = current - previous;
      const day = localDay(entry.model.lastEventAt() || mtime);
      if (delta) entry.days[day] = (entry.days[day] ?? 0) + delta;
      cached &&= !delta;
    } else {
      const tail = entry.tail!;
      const records = await tail.readNew();
      // The file can grow between lstat and the tail's open. A previously fresh
      // cache describes only the original prefix in that case.
      cached &&= tail.offset === stat.size;
      if (cached) entry.days = this.daily.perDay(file);
      entry.mtime = mtime;
      ingestDays(entry, records, cached);
      if (entry.model instanceof CodexRollout) {
        const meta = entry.model.meta();
        if (meta) { entry.id = 'codex:' + meta.sessionId; entry.cwd = meta.cwd; }
      }
    }
    entry.mtime = mtime;
    entry.fields = summarize(entry.model);
    if (resend || entry.firstUserText === null) {
      entry.firstUserText = entry.model.conv().find(line => line.kind === 'user')?.text ?? null;
    }
    this.transcripts.set(file, entry);
    if (!cached) this.daily.update(file, mtime, entry.days, kind);
    if (entry.id) changes.set(entry.id, resend || !!changes.get(entry.id));
  }

  private reconcile() {
    const lives = new Map(Array.from(this.lives.values(), l => ['claude:' + l.sessionId, l]));
    const pids = new Map<string, number[]>();
    for (const live of this.lives.values()) {
      const id = 'claude:' + live.sessionId;
      const previous = pids.get(id);
      if (previous) previous.push(live.pid);
      else pids.set(id, [live.pid]);
    }
    const contexts = new Map<string, Statusline>();
    let newestLimits: Statusline | undefined;
    for (const s of this.status.values()) {
      if ((s.fiveHour || s.weekly) && (!newestLimits || s.at >= newestLimits.at)) newestLimits = s;
      if (s.at >= (contexts.get(s.sessionId)?.at ?? 0)) contexts.set(s.sessionId, s);
    }
    const input: Parameters<typeof linkAgents>[0] = { claude: [], codex: [], agy: [] };
    let codex: ReturnType<CodexRollout['limits']> = null;
    this.targets.clear();
    for (const t of this.transcripts.values()) {
      if (!t.id) continue;
      this.targets.set(t.id, t);
      if (t.model instanceof ClaudeTranscript && !t.parent) {
        input.claude.push({ sessionId: t.id, cwd: lives.get(t.id)?.cwd ?? t.cwd ?? '', calls: t.model.findCliCalls() });
      } else if (t.model instanceof CodexRollout) {
        const meta = t.model.meta();
        if (meta) input.codex.push({ ...meta, id: t.id });
        const limits = t.model.limits();
        if (limits && (!codex || limits.at >= codex.at)) codex = limits;
      } else if (t.provider === 'agy') input.agy.push({ id: t.id, cwd: t.cwd, ts: t.fields.startedAt });
    }
    const links = linkAgents(input);
    const sessions = new Map<string, SessionInput>();
    const externalTargets = new Set<string>();
    const agents = new Map<string, AgentInput>();
    const session = (id: string, provider: Provider, live?: ClaudeLive, t?: Transcript) => {
      const cwd = localTranscriptCwd(live?.cwd ?? t?.cwd) ?? '';
      const livePids = pids.get(id);
      const active = livePids?.some(isLivePid) ?? false;
      sessions.set(id, { mtime: t?.mtime, evidence: { livePids, lastLiveAt: live?.updatedAt, openToolCall: t?.fields.openToolCall }, session: {
        id, provider, cwd, project: '', workspace: '', ...(cwd ? toWorkspace(cwd, this.home) : {}),
        active, endedAt: active ? null : t?.mtime ?? live?.updatedAt ?? null,
        model: t?.fields.model ?? null, startedAt: live?.startedAt ?? (t?.fields.startedAt || t?.mtime || 0),
        contextPct: provider === 'claude' ? contexts.get(id.slice(7))?.contextPct ?? null : null,
        tokens: t?.fields.tokens ?? null, agentIds: [],
      } });
    };
    for (const [id, live] of lives) session(id, 'claude', live);
    for (const [file, t] of this.transcripts) {
      if (!t.id) continue;
      const link = links.get(t.id);
      if (!t.parent && !link?.isSubagent) {
        externalTargets.add(t.id);
        session(t.id, t.provider, lives.get(t.id), t);
        continue;
      }
      const parent = t.parent ?? link?.sessionId ?? null;
      const meta = t.parent ? this.meta.get(file.replace(/\.jsonl$/, '.meta.json')) : undefined;
      const finished = t.fields.finished ?? (meta?.finished ? 'done' : null);
      const lastEventAt = t.fields.lastEventAt || t.mtime;
      agents.set(t.id, {
        ...t.fields, id: t.id, provider: t.provider, cwd: localTranscriptCwd(t.cwd ?? (parent && lives.get(parent)?.cwd)),
        model: meta?.model ?? t.fields.model, task: meta?.description || t.fields.task || meta?.agentType || '',
        sessionId: parent, link: t.parent ? 'exact' : link?.link ?? 'none',
        startedAt: t.fields.startedAt || t.mtime, lastEventAt, finished, endedAt: finished ? lastEventAt : null,
      });
    }
    this.externalTargets = externalTargets;
    for (const a of agents.values()) if (a.sessionId) sessions.get(a.sessionId)?.session.agentIds.push(a.id);
    const removedParents = new Set<string>();
    for (const id of this.sessions.keys()) {
      if (!sessions.has(id)) { this.store.removeSession(id); removedParents.add(id); }
    }
    let removedAgent = false;
    for (const id of this.agents.keys()) {
      if (!agents.has(id)) { this.store.removeAgent(id); removedAgent = true; }
    }
    const now = Date.now();
    for (const [id, s] of sessions) {
      s.session.agentIds.sort();
      if (!isDeepStrictEqual(this.sessions.get(id), s)) this.store.upsertSession(s.session, s.mtime, now, s.evidence);
    }
    for (const [id, a] of agents) {
      const previous = this.agents.get(id);
      if (!isDeepStrictEqual(previous, a) || (previous?.sessionId && removedParents.has(previous.sessionId))) {
        this.store.upsertAgent(a, now);
      }
    }
    this.sessions = sessions;
    this.agents = agents;
    const limits = {
      codex: { fiveHour: codex?.fiveHour ?? null, weekly: codex?.weekly ?? null, updatedAt: codex?.at ?? null },
      claude: { fiveHour: newestLimits?.fiveHour ?? null, weekly: newestLimits?.weekly ?? null, updatedAt: newestLimits?.at ?? null },
    };
    if (!isDeepStrictEqual(limits, this.limits)) { this.limits = limits; this.store.setLimits(limits); }
    this.publishDaily();
    // The wire protocol has no agentRemoved message.
    if (removedAgent) this.store.emit('msg', this.store.snapshot());
  }

  externalSnapshot(targetId: string): ExternalSessionSnapshot | null {
    const target = this.targets.get(targetId);
    if (this.stopped || !target || !this.externalTargets.has(targetId)) return null;
    let mtime: number | undefined;
    try {
      const stat = lstatSync(target.file);
      if (!stat.isFile() || target.identity !== stat.ino + ':' + stat.birthtimeMs) return null;
      mtime = stat.mtimeMs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    }
    if (target.provider === 'agy' && mtime !== undefined) {
      try {
        const wal = lstatSync(target.file + '-wal');
        if (wal.isFile()) mtime = Math.max(mtime, wal.mtimeMs);
      } catch { /* A closed DB typically has no WAL. */ }
    }
    let livenessMtime = mtime;
    let lives: ClaudeLive[] = [];
    if (target.provider === 'claude') {
      const current = this.currentClaudeLives();
      lives = current.lives;
      if (current.unreadable) livenessMtime = undefined;
    }
    const live = this.readerLive(target, lives);
    const metadata = this.readerMetadata(target, mtime, live, Date.now(), livenessMtime);
    return {
      ...metadata, ...(livenessMtime === undefined && { activityUnknown: true as const }),
      lines: target.model.conv().slice(), diffs: target.model.diffs(),
    };
  }

  externalSnapshots(): ExternalSessionSnapshot[] {
    if (this.stopped) return [];
    const now = Date.now();
    const lives = [...this.lives.values()];
    return [...this.externalTargets].flatMap(id => {
      const target = this.targets.get(id);
      if (!target) return [];
      const live = this.readerLive(target, lives);
      return [{
        ...this.readerMetadata(target, target.mtime, live, now, target.mtime),
        lines: target.model.conv().slice(), diffs: target.model.diffs(),
      }];
    });
  }

  externalHistory(workspaceKey: string): ExternalSessionMetadata[] {
    if (this.stopped) return [];
    const now = Date.now();
    const active = new Map<string, ClaudeLive>();
    for (const live of this.lives.values()) {
      if (!active.has(live.sessionId) && isLivePid(live.pid)) active.set(live.sessionId, live);
    }
    const history: ExternalSessionMetadata[] = [];
    for (const id of this.externalTargets) {
      const target = this.targets.get(id);
      if (!target) continue;
      const live = target.provider === 'claude' ? active.get(id.slice(7)) : undefined;
      const cwd = localTranscriptCwd(live?.cwd || target.cwd);
      if (cwd && normalizeWorkspacePath(cwd)?.key === workspaceKey) {
        history.push(this.readerMetadata(target, target.mtime, live, now, target.mtime));
      }
    }
    return history;
  }

  private currentClaudeLives(): { lives: ClaudeLive[]; unreadable: boolean } {
    try {
      const lives: ClaudeLive[] = [];
      let unreadable = false;
      for (const file of readdirSync(this.roots.claudeSessions, { withFileTypes: true })) {
        if (!file.isFile() || !/^\d+\.json$/u.test(file.name)) continue;
        const filename = path.join(this.roots.claudeSessions, file.name);
        const live = readClaudeSessionFile(filename);
        if (live) lives.push(live);
        else {
          unreadable = true;
          const cached = this.lives.get(filename);
          if (cached) lives.push(cached);
        }
      }
      return { lives, unreadable };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { lives: [], unreadable: false };
      return { lives: [...this.lives.values()], unreadable: true };
    }
  }

  private readerLive(target: Transcript, lives: ClaudeLive[]): ClaudeLive | undefined {
    if (target.provider !== 'claude') return undefined;
    const nativeId = target.id.slice(7);
    return lives.find(entry => entry.sessionId === nativeId && isLivePid(entry.pid));
  }

  private readerMetadata(target: Transcript, mtime: number | undefined, live: ClaudeLive | undefined, now: number,
    livenessMtime: number | undefined): ExternalSessionMetadata {
    const { id: targetId, provider, fields, firstUserText } = target;
    const nativeId = targetId.slice(provider.length + 1);
    const cwd = localTranscriptCwd(live?.cwd || target.cwd);
    return {
      targetId, provider, nativeId, cwd,
      title: fields.task || (cwd && path.basename(cwd)) || nativeId,
      firstUserText, mtime: mtime ?? target.mtime,
      liveness: classifyExternalLiveness({ provider, now, mtime: livenessMtime, livePid: !!live,
        finished: fields.finished, openToolCall: fields.openToolCall }),
    };
  }

  publishDaily() {
    const daily = this.daily.last7(localDay(Date.now()));
    if (!isDeepStrictEqual(this.lastDaily, daily)) {
      this.lastDaily = daily;
      this.store.emit('msg', { type: 'daily', daily });
    }
  }

  agyRunning(stuckMinutes: number) {
    const now = Date.now();
    for (const t of this.targets.values()) {
      if (t.provider === 'agy' && !t.fields.finished &&
          now - (t.fields.lastEventAt || t.mtime) < stuckMinutes * 60_000 &&
          (this.agents.has(t.id) || now - t.mtime < 600_000)) return true;
    }
    return false;
  }
}
