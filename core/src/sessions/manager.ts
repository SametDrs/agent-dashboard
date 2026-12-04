// Controlled sessions: owns every provider process the app started, turns adapter events into persisted
// chat items, and keeps the per-session status machine (see CONST.md "Session manager").
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_SETTINGS, SELF_HANDOFF_REQUEST_ID } from '../../../shared/types';
import type {
  AgentFailure, AgentRunView, AgentState, AgentStatusResult, AgentToolError, ApprovalAnswer, ChatItem, ControlledSession, CtlError, CtlStatus,
  ExternalSessionCtlError, HandoffDoneMsg, OrchestrationAvailability, PendingApproval, PermissionMode, Provider, ProviderCapabilities, Question, RoleView,
  ServerSettings, SpawnError, WorkspaceHistoryEntry, WorktreeAction, WorktreeError, WorktreePreview,
} from '../../../shared/types';
import { createSessionMcp, ORCHESTRATION_INSTRUCTIONS, sessionMcpRedactor } from '../mcp/orchestration';
import { redactAgentText } from '../mcp/redaction';
import type { McpLease } from '../mcp/server';
import type { ModelCatalog } from '../models/catalog';
import { isAgyMcpUnavailableNotice } from '../providers/agy/notices';
import { copyCapabilities, KNOWN_EFFORTS, PROVIDER_CAPABILITIES } from '../providers/capabilities';
import { boundedEditedFiles, NeedsRestartError, type AdapterEvent, type ApprovalAsk, type ProviderAdapter, type ProviderSession, type StartOptions } from '../providers/types';
import { lineDiff } from '../readers/claude';
import { rolePolicy } from '../roles/policy';
import { createAgentWorktrees, type AgentWorktree } from '../workspaces/agentWorktree';
import { existingWorkspacePath, localTranscriptCwd, normalizeWorkspacePath } from '../workspaces/path';
import type { WorkspaceRepo } from '../workspaces/repo';
import { agentTaskPreview, type AgentRepo, type AgentRun, type WorktreeDisposition } from './agentRepo';
import { hasForeignSessionProcess, resumeLivenessError, type ExternalSessionMetadata, type ExternalSessionSnapshot } from './external';
import { appendHandoffDiff, buildExternalHandoffFallback, buildHandoffFallback, capHandoffText, GIT_DIFF_TIMEOUT_MS, handoffSummaryBudget, readWorkspaceDiffSummary } from './handoffSummary';
import type { SessionPatch, SessionRecord, SessionRepo, SessionRuntimeData } from './repo';
import { SPAWN_APPROVAL_MS, spawnApprovalReasons, spawnRoleName, spawnTask } from './spawnPolicy';

/** Persisted text fields and approval details are capped at this many UTF-16 units. */
export const TEXT_CAP = 16_000;
/** Chat page size for chatSubscribe / chatOlder. */
export const CHAT_PAGE = 200;
export const HANDOFF_CAPTURE_MS = 120_000;
const HANDOFF_TARGET_START_MS = 120_000;
const HANDOFF_PROMPT = 'Summarize this conversation for a developer taking over. Include the goal, decisions, work done, open work, and changed files. Reply with the summary only. Do not use tools.';
const DELTA_MS = 50;
const TITLE_LEN = 60;
const WRITE_PREVIEW_LINES = 200;
const DIFF_CONTEXT = 3;
/** Approval ids the CLI cancelled itself, remembered per session so a late answer is refused. */
const MAX_CANCELLED = 256;
/** Provider notice details (a version, an error message) are short; longer ones are cut. */
const NOTICE_CAP = 2000;
const AGENT_RESULT_CAP = 4000;
const SPAWN_APPROVAL_PREFIX = 'spawn:';
const RUNNING_ELSEWHERE = { error: 'busy', detail: 'running-elsewhere' } as const;
export const MAX_AGENT_WAIT_MS = 20_000;
const IDLE_AGENT_STATES: ReadonlySet<AgentState> = new Set(['idle', 'completed', 'failed', 'cancelled', 'ended']);
const EMPTY_PATCH_REVISION = createHash('sha256').digest('hex');
const maxWorktreeProbes = 2;

type AdapterSource = ProviderAdapter | null | (() => ProviderAdapter | null);
type ItemBody = ChatItem extends infer T ? T extends ChatItem ? Omit<T, 'seq' | 'ts'> : never : never;
type ExtendedSessionRepo = 'handoffItems' | 'findByNativeId' | 'transaction' | 'openChildren' | 'moveChildren';

export interface SessionManagerOptions {
  repo: Omit<SessionRepo, ExtendedSessionRepo> & Partial<Pick<SessionRepo, ExtendedSessionRepo>>;
  catalog?: ModelCatalog;
  workspaces: WorkspaceRepo;
  agents?: AgentRepo;
  dataDir?: string;
  roles?: () => RoleView[];
  spawnSettings?: () => Pick<ServerSettings, 'spawnApprovalMode' | 'concurrentAgentLimit'>;
  issueMcpLease?: (parentId: string, generation: number) => McpLease | undefined;
  mcpAvailable?: () => boolean;
  nativeSubagents?: () => boolean;
  agentRunChanged?: (agent: AgentRunView) => void;
  workspaceChanged: () => void;
  worktreeAvailabilityChanged?: (workspaceKey: string) => void;
  /** Per provider: an adapter, or a function resolving one at create/resume time (null = binary not found). */
  adapters: Record<Provider, AdapterSource>;
  now?: () => number;
  publish: (s: ControlledSession) => void;
  chat: (sessionId: string, items: ChatItem[]) => void;
  delta: (sessionId: string, text: string) => void;
  readDiff?: (cwd: string, signal: AbortSignal) => Promise<string | null>;
  handoffDone?: (msg: HandoffDoneMsg) => void;
  externalLookup?: (targetId: string) => ExternalSessionSnapshot | null;
  externalList?: (workspaceKey: string) => ExternalSessionMetadata[];
  checkForeignProcess?: (nativeId: string, signal: AbortSignal) => Promise<boolean | null>;
  log?: (msg: string) => void;
}
export interface CreateRequest {
  provider: Provider; cwd: string; model: string | null; effort: string | null; permissionMode: PermissionMode;
}
export interface SetRequest { model?: string; effort?: string; permissionMode?: PermissionMode }
export type CreateResult = { ok: true; sessionId: string } | { ok: false; error: CtlError; detail?: string };
type ExternalResumeResult = CreateResult | { ok: false; error: ExternalSessionCtlError; detail?: never };
type ChildCreateResult = CreateResult | { ok: false; error: 'worktree-unavailable'; detail?: never };
export type McpCaller = { parentId: string; generation: number };
export type SpawnCaller = McpCaller | { parentId: string; source: 'renderer' };
export type SpawnAccepted = { ok: true; id: string; state: 'pending-approval' | 'starting' };
export type SpawnRejected = { ok: false; error: SpawnError };
type AgentToolFailure = { error: AgentToolError };
type AgentWaitResult = { agent: AgentStatusResult; timedOut: boolean } | AgentToolFailure;
type WorktreeFailure = { ok: false; error: 'busy' | WorktreeError; conflictPaths?: string[] };
type WorktreeResult<T = object> = ({ ok: true } & T) | WorktreeFailure;

function worktreeUnavailable(): { ok: false; error: 'worktree-unavailable' } { return { ok: false, error: 'worktree-unavailable' }; }

type SpawnAuthority = { source: 'mcp'; generation: number } | { source: 'renderer' };

type SpawnReservation = SpawnAuthority & {
  id: string;
  parent: Runtime;
  provider: Provider;
  abort: AbortController;
  approval?: { card: PendingApproval; deadline: number; timer: NodeJS.Timeout };
};
/** A failed control request: a CtlError code, or only a detail (e.g. the CLI rejected a change). */
export type CtlFailure = { error?: CtlError; detail?: string };
type SessionCommandResult = CtlError | null | Promise<CtlFailure | null>;
type Confirmable = 'model' | 'permissionMode' | 'effort';
/** Runtime counters when an interrupt was requested. */
interface InterruptSnap { queued: number; sent: number; ended: number; aborted: number }

interface SetBatch {
  gen: number;
  seq: Record<Confirmable, number>;
  retired: boolean;
  rejected: Set<Confirmable>;
  pending: Set<Confirmable>;
  requestRestart(): void;
}

interface SetRetirement {
  wait?: Promise<CtlFailure | null>;
  cancel(): void;
}

type QueuedControl = { text: string } | { req: SetRequest; reply: (failure: CtlFailure | null) => void };

interface HandoffTurn {
  /** Null until the adapter identifies the capture prompt's turn. */
  text: string | null;
  timer: NodeJS.Timeout;
  /** Events emitted inside send() wait for the write to be accepted and counted. */
  events: AdapterEvent[] | null;
}

interface Handoff {
  sourceId: string;
  cwd: string;
  targetCwd?: string;
  source?: Runtime;
  requestId: number;
  provider: Provider;
  fallback: string;
  summary: string | null;
  diff: string | null | undefined;
  abort: AbortController;
  /** Prompts that could not reach the resuming process. Present only for automatic recovery. */
  droppedPrompts?: string[];
}

interface Runtime {
  rec: SessionRecord;
  status: CtlStatus;
  /** A process is attached or about to start (a deferred start waits for the previous process to exit). */
  live: boolean;
  proc: ProviderSession | null;
  closeFailed?: true;
  cleanExitGeneration?: number;
  /** Model reported by the CLI's init (display only; the record keeps the requested model). */
  resolvedModel: string | null;
  /** Bumped on every attach and detach: events of an older process are ignored. */
  gen: number;
  revokedSpawnGeneration?: number;
  mcpLease?: McpLease;
  orchestration: OrchestrationAvailability;
  initSeen: boolean;
  resuming: boolean;
  resumeForPrompt: boolean;
  selfHandoffInFlight: boolean;
  selfHandoffTargetSessionId?: string;
  agentReply?: string;
  agentWriteEvents?: AdapterEvent[];
  claimingChildSlot?: true;
  startingChild?: true;
  disabledDuringChildStart?: Provider;
  /** Messages sent while a deferred start waits; written (and recorded) once the process exists. */
  outbox: string[];
  /** Commands behind an idle live setting whose adapter may still request a restart. */
  controls: QueuedControl[];
  /** Prompts in a drain batch that has been removed from controls. */
  drainingPrompts: number;
  /** Prompts written to the CLI whose `result` has not arrived yet (queued ones included). */
  turns: number;
  /** Monotonic (never reset): prompts written, `result`s read, interrupted `result`s read. */
  sentCount: number;
  endedCount: number;
  abortedCount: number;
  /**
   * `endedCount` when a confirmed interrupt last left one aborted `result` expected; null = none expected.
   * A second confirmed interrupt with no `result` since means the CLI had nothing to abort (a miscount).
   */
  abortExpected: number | null;
  /** A user message reached the CLI at least once (so `--resume` has a conversation). null = not known yet. */
  conversation: boolean | null;
  /** Model/mode/effort the attached process is known to use (start values, confirmed changes, CLI reports in wire order). */
  confirmed: { model: string | null; permissionMode: PermissionMode; effort: string | null };
  /** Live model/mode changes not yet answered by the CLI; the record follows `confirmed` once none is left. */
  inFlight: Record<Confirmable, number>;
  /** Monotonic per-field token of the newest live change (never reset). */
  setSeq: Record<Confirmable, number>;
  /** Token of the change `confirmed` was last taken from (older answers never overwrite a newer one). */
  confirmedSeq: Record<Confirmable, number>;
  /** Monotonic count of `mode` events read. */
  modeReports: number;
  /** close() of the previous process; a resume starts only after it resolved. */
  closing: Promise<void> | null;
  /** Ends a retiring process immediately if shutdown/end interrupts a multi-field set. */
  finishClose: (() => void) | null;
  pending: PendingApproval[];
  /** Ids of approvals the CLI cancelled itself (bounded, insertion order). */
  cancelled: Set<string>;
  models: { value: string; label: string }[];
  efforts: string[];
  effortsDiscovered: boolean;
  /** The adapter's capabilities once resolved, else the provider's known ones. */
  capabilities: ProviderCapabilities;
  tokens: number | null;
  contextWindow: number | null;
  /** Coalesces `usage` publishes (DELTA_MS); any other publish carries the values and clears it. */
  usageTimer: NodeJS.Timeout | null;
  costUsd: number | null;
  lastSeq: number;
  titled: boolean;
  deltaText: string;
  deltaTimer: NodeJS.Timeout | null;
  handoff: Handoff | null;
  handoffTurn: HandoffTurn | null;
  captureStop: Promise<CtlFailure | null> | null;
}

const CLAUDE_NATIVE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const WIN_ABSOLUTE = /^(?:[a-zA-Z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/;

function isDirectory(cwd: string): boolean {
  const absolute = process.platform === 'win32' ? WIN_ABSOLUTE.test(cwd) : path.isAbsolute(cwd);
  if (!absolute) return false;
  try { return statSync(cwd).isDirectory(); } catch { return false; }
}

function validateEffort(effort: string | null | undefined, efforts: readonly string[]): CtlError | null {
  if (effort == null) return null;
  if (!efforts.length) return 'unsupported';
  return efforts.includes(effort) ? null : 'invalid-input';
}

/** A non-negative finite number, else null. */
function finiteOrNull(n: number | null): number | null {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
}
function copyQuestions(qs: Question[]): Question[] {
  return qs.map(q => ({ ...q, options: q.options.map(o => ({ ...o })) }));
}
function copyPending(p: PendingApproval): PendingApproval {
  return {
    ...p,
    ...(p.questions && { questions: copyQuestions(p.questions) }),
    ...(p.spawn && { spawn: { ...p.spawn, reason: [...p.spawn.reason] } }),
  };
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
  const pick = tool === 'Bash' || tool === 'PowerShell' || tool === 'shell' ? str(i.command)
    : tool === 'execute' || tool === 'run_command' ? str(i.title) || str(obj(i.rawInput).CommandLine) || str(i.CommandLine)
    : tool === 'Edit' || tool === 'Write' || tool === 'MultiEdit' ? str(i.file_path)
    : tool === 'edit' ? str(obj(editEntries(i)[0]).path) : null;
  return clip(pick || tool);
}

function editedCallPaths(provider: Provider, name: string, input: unknown): string[] {
  const data = obj(input);
  if (provider === 'claude' && (name === 'Edit' || name === 'Write' || name === 'MultiEdit')) {
    return boundedEditedFiles([data.file_path]);
  }
  if (name !== 'edit') return [];
  if (provider === 'codex' && Array.isArray(data.changes)) {
    return boundedEditedFiles(data.changes.map(change => obj(change).path));
  }
  if (provider === 'agy') {
    return boundedEditedFiles([data.Path, obj(data.rawInput).Path, obj(data.args).Path]);
  }
  return [];
}

function editEntries(input: Record<string, unknown>): unknown[] {
  if (Array.isArray(input.changes)) return input.changes;
  return Array.isArray(input.diff) ? input.diff : [];
}

export function approvalDetail(tool: string, input: unknown): string {
  const i = obj(input);
  let detail: string | null = null;
  if (tool === 'edit') {
    const diffs: string[] = [];
    let total = 0;
    for (const entry of editEntries(i)) {
      const change = obj(entry);
      const file = str(change.path);
      const newText = str(change.newText);
      const diff = str(change.diff) ?? (newText === null ? null : hunk(str(change.oldText) ?? '', newText));
      if (diff === null) continue;
      const section = file ? `--- ${file}\n${diff}` : diff;
      diffs.push(section);
      total += section.length + 1;
      if (total > TEXT_CAP) break;
    }
    if (diffs.length) detail = diffs.join('\n');
  } else if (tool === 'Edit') {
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
  private readonly externalHandoffs = new Map<string, Handoff>();
  private readonly externalResumes = new Map<string, {
    confirmed: boolean; abort: AbortController; pending: Promise<ExternalResumeResult>;
  }>();
  private readonly reopenChecks = new Map<Runtime, { abort: AbortController; pending: Promise<CtlFailure | null> }>();
  private readonly handoffStarts = new Set<Promise<CreateResult>>();
  private readonly handoffDiffs = new Set<Promise<void>>();
  private readonly disabledProviders = new Set<Provider>();
  private readonly launchingAgents = new Map<string, { parentId: string; signal: AbortSignal }>();
  private readonly spawns = new Map<string, SpawnReservation>();
  private readonly spawnStarts = new Set<Promise<void>>();
  private readonly agentWaiters = new Map<string, () => void>();
  private readonly worktrees: ReturnType<typeof createAgentWorktrees> | null;
  private readonly worktreeOperations = new Map<string, Promise<unknown>>();
  private readonly worktreeCheckouts = new Map<string, Promise<unknown>>();
  private readonly worktreeAvailability = new Map<string, { checking?: Promise<boolean>; available?: boolean }>();
  private readonly waitingWorktreeProbes: (() => void)[] = [];
  private activeWorktreeProbes = 0;
  private worktreeRecovery?: Promise<void>;
  private readonly resolvingWorktrees = new Set<string>();
  private readonly reviewedWorktrees = new Map<string, string>();
  private readonly now: () => number;
  private readonly log: (msg: string) => void;
  private closed = false;

  constructor(private readonly opts: SessionManagerOptions) {
    this.worktrees = opts.dataDir ? createAgentWorktrees(opts.dataDir) : null;
    this.now = opts.now ?? Date.now;
    const log = opts.log ?? (m => console.warn(`[sessions] ${m}`));
    this.log = m => {
      try { log(m); } catch { /* diagnostics must not interrupt session state changes */ }
    };
  }

  /**
   * Open records resume lazily (`--resume`) on send or restart, retaining an unresolved resume error. A record that
   * never got a native id (the process died before `init`) cannot be resumed: it is ended with a `spawnFailed`
   * notice and not listed.
   */
  load(): void {
    const records = this.opts.repo.open();
    // A child's root may have been created after it, during a root self hand-off.
    records.sort((a, b) => Number(a.parentId !== null) - Number(b.parentId !== null));
    for (const rec of records) {
      if (this.sessions.has(rec.id)) continue;
      // Workspace attachment commits a target whose first prompt has been recorded.
      if ((rec.handoffSourceSessionId !== null || rec.runtime?.external) && rec.workspaceId === null) {
        this.safe('remove uncommitted session', () => this.opts.repo.remove(rec.id));
        continue;
      }
      if (!Object.hasOwn(PROVIDER_CAPABILITIES, rec.provider)) {
        this.log(`skipped session with unknown provider (${String(rec.provider).length} chars)`);
        continue;
      }
      const rt = this.runtime(rec, 'idle');
      rt.lastSeq = this.opts.repo.lastSeq(rec.id);
      const orphaned = rec.parentId !== null && !this.openRoot(rec.parentId, rec.workspaceId);
      const missingRun = !!rec.agentId && !this.currentAgent(rec);
      const disposition = this.currentAgent(rec)?.worktreeDisposition;
      if (disposition?.state === 'merged' || disposition?.state === 'discarded') {
        this.safe('end resolved worktree session', () => this.sessionTransaction(() => {
          const now = this.now();
          this.opts.repo.update(rec.id, { endedAt: now, updatedAt: now });
          this.updateAgent(rt, 'ended', null, undefined, now);
        }));
        continue;
      }
      const missingConversation = rec.nativeId === '' || (rec.parentId !== null && !this.hasChildConversation(rt));
      if (orphaned || missingRun || missingConversation) {
        const now = this.now();
        try {
          this.sessionTransaction(() => {
            this.opts.repo.update(rec.id, { endedAt: now, updatedAt: now });
            if (missingConversation) this.updateAgent(rt, 'failed', 'spawn-failed', undefined, now);
            else if (orphaned) {
              const state = this.currentAgent(rec)?.state;
              if (state === 'starting' || state === 'running' || state === 'waiting') {
                this.updateAgent(rt, 'failed', 'interrupted', undefined, now);
              } else this.updateAgent(rt, 'ended', null, undefined, now);
            }
          });
        } catch (error) {
          this.log(`end unrecoverable session failed: ${message(error)}`);
          continue;
        }
        this.safe('notice', () => {
          const last = this.latestItem(rec.id, i => i.kind !== 'user' || !i.undelivered);
          const code = missingConversation ? 'spawnFailed' : 'warning';
          if (last?.kind !== 'notice' || last.code !== code) {
            const detail = orphaned ? 'parent-unavailable' : missingRun ? 'agent-session-unavailable' : undefined;
            this.append(rt, { kind: 'notice', code, ...(detail && { detail }) });
          }
        });
        continue;
      }
      this.safe('restore resume error', () => {
        const last = this.latestItem(rec.id, item => item.kind !== 'user' || !item.undelivered);
        if (last?.kind === 'notice' && last.code === 'resumeFailed') rt.status = 'error';
      });
      this.sessions.set(rec.id, rt);
    }
    this.settleUnstarted();
    for (const rt of this.sessions.values()) this.settleStoppedAgent(rt, 'interrupted');
    this.worktreeRecovery ??= this.recoverWorktreeAllocations();
    if (this.opts.issueMcpLease) {
      for (const rt of this.sessions.values()) {
        const workspace = rt.rec.workspaceId && this.opts.workspaces.get(rt.rec.workspaceId);
        if (rt.rec.parentId === null && workspace && !workspace.archived) void this.checkWorktreeAvailability(workspace.path);
      }
    }
  }

  private async recoverWorktreeAllocations(): Promise<void> {
    if (!this.worktrees) return;
    try {
      await this.worktrees.sweep();
      for (const run of this.opts.agents?.allocatingWorktrees() ?? []) {
        await this.undoWorktreeAllocation(run.id, run.worktree!);
        this.publishAgentRun(run.parentId, run.id);
      }
    } catch { this.log('worktree startup cleanup failed'); }
  }

  private async undoWorktreeAllocation(id: string, tree: AgentWorktree): Promise<void> {
    try {
      await this.worktrees!.remove(tree, true);
      this.sessionTransaction(() => this.opts.agents!.clearWorktree(id));
    } catch { this.log('worktree allocation cleanup failed'); }
  }

  cachedWorktreeAvailability(workspace: string): boolean | undefined {
    const folder = normalizeWorkspacePath(workspace);
    return folder ? this.worktreeAvailability.get(folder.key)?.available : false;
  }

  checkWorktreeAvailability(workspace: string): Promise<boolean> {
    const folder = normalizeWorkspacePath(workspace);
    if (this.closed || !this.worktrees || !folder) return Promise.resolve(false);
    const entry = this.worktreeAvailability.get(folder.key) ?? {};
    if (entry.available !== undefined) return Promise.resolve(entry.available);
    if (entry.checking) return entry.checking;
    entry.checking = this.probeWorktreeAvailability(folder.path).then(available => {
      entry.available = available;
      delete entry.checking;
      if (!this.closed) this.safe('publish worktree availability', () =>
        this.opts.worktreeAvailabilityChanged?.(folder.key));
      return available;
    });
    this.worktreeAvailability.set(folder.key, entry);
    return entry.checking;
  }

  private async probeWorktreeAvailability(folder: string): Promise<boolean> {
    if (this.activeWorktreeProbes < maxWorktreeProbes) this.activeWorktreeProbes++;
    else await new Promise<void>(resolve => this.waitingWorktreeProbes.push(resolve));
    try {
      return !this.closed && await this.worktrees!.available(folder);
    } finally {
      const next = this.waitingWorktreeProbes.shift();
      if (next) next();
      else this.activeWorktreeProbes--;
    }
  }

  private openRoot(parentId: string, workspaceId: string | null): Runtime | undefined {
    const root = this.sessions.get(parentId);
    return workspaceId !== null && root?.rec.parentId === null && root.rec.agentId == null && root.rec.endedAt === null &&
      !root.selfHandoffInFlight && root.rec.workspaceId === workspaceId ? root : undefined;
  }

  private sessionTransaction<T>(action: () => T): T {
    const { repo, agents } = this.opts;
    if (repo.transaction) return repo.transaction(action);
    if (agents) throw new Error('Agent sessions require a transactional session repository');
    return action();
  }

  private currentAgent(rec: SessionRecord): AgentRun | null {
    const run = rec.agentId ? this.opts.agents?.get(rec.agentId) : null;
    return run && run.sessionId === rec.id && run.parentId === rec.parentId && run.workspaceId === rec.workspaceId &&
      run.role.provider === rec.provider ? run : null;
  }

  private updateAgent(rt: Runtime, state: AgentState, error: AgentFailure | null = null, result?: string | null, now?: number) {
    const run = this.currentAgent(rt.rec);
    if (!run || (run.state === state && run.error === error && (result === undefined || run.result === result))) return;
    this.opts.agents!.update(run.id, { state, error, result, updatedAt: now ?? this.now() });
    return run;
  }

  private agentState(rt: Runtime, state: AgentState, error: AgentFailure | null = null, result?: string | null) {
    this.safe('agent state', () => {
      const run = this.updateAgent(rt, state, error, result);
      if (run) this.publishAgentRun(run.parentId, run.id);
    });
  }

  private settleStoppedAgent(rt: Runtime, error: AgentFailure) {
    const state = this.currentAgent(rt.rec)?.state;
    if (state === 'starting' || state === 'running' || state === 'waiting') this.agentState(rt, 'failed', error);
    delete rt.agentReply;
  }

  private agentStartFailure(error: CtlError, run: AgentRun | null | undefined, providerDisabled = false): AgentFailure {
    if (error === 'cli-not-found') return providerDisabled ? 'provider-disabled' : 'cli-not-found';
    if (error === 'unsupported') return 'unsupported-role-policy';
    if (error === 'invalid-cwd' && run?.role.workingFolder === 'worktree') return 'worktree-unavailable';
    return 'spawn-failed';
  }

  private settleUnstarted(parentId?: string, disabled?: Provider, updatedAt?: number) {
    const agents = this.opts.agents;
    const changed: AgentRunView[] = [];
    for (const run of agents?.list() ?? []) {
      if (run.sessionId !== null || (run.state !== 'starting' && run.state !== 'pending-approval')) continue;
      if (parentId !== undefined && run.parentId !== parentId) continue;
      if (disabled !== undefined && run.provider !== disabled && this.sessions.get(run.parentId)?.rec.provider !== disabled) continue;
      agents!.update(run.id, { state: 'cancelled', error: disabled ? 'provider-disabled' : 'cancelled', updatedAt: updatedAt ?? this.now() });
      if (!this.spawns.has(run.id)) changed.push(run);
    }
    return changed;
  }

  /** The provider of a known session, else null. */
  providerOf(sessionId: string): Provider | null {
    return this.sessions.get(sessionId)?.rec.provider ?? null;
  }

  setEnabledProviders(enabled: Record<Provider, boolean>): void {
    const disabled = (Object.keys(enabled) as Provider[]).filter(provider => !enabled[provider] && !this.disabledProviders.has(provider));
    for (const provider of Object.keys(enabled) as Provider[]) {
      if (enabled[provider]) this.disabledProviders.delete(provider);
      else this.disabledProviders.add(provider);
    }
    if (!disabled.length || this.closed) return;
    this.cancelSpawns(({ parent, provider }) =>
      this.disabledProviders.has(parent.rec.provider) || this.disabledProviders.has(provider), 'provider-disabled');
    for (const provider of disabled) this.safe('cancel reserved agents', () => {
      for (const run of this.settleUnstarted(undefined, provider)) this.publishAgentRun(run.parentId, run.id);
    });
    for (const [targetId, { abort }] of this.externalResumes) {
      const provider = this.opts.externalLookup?.(targetId)?.provider;
      if (provider && this.disabledProviders.has(provider)) abort.abort();
    }
    for (const claim of this.externalHandoffs.values()) {
      if (!this.disabledProviders.has(claim.provider)) continue;
      this.clearHandoff(claim);
      claim.abort.abort();
      this.reportHandoff(claim, { ok: false, error: 'cli-not-found', detail: claim.provider });
    }
    for (const rt of this.sessions.values()) {
      const provider = rt.rec.provider;
      if (rt.startingChild) {
        const parentProvider = rt.rec.parentId && this.providerOf(rt.rec.parentId);
        const disabledProvider = parentProvider && this.disabledProviders.has(parentProvider) ? parentProvider
          : this.disabledProviders.has(provider) ? provider : null;
        if (disabledProvider) {
          rt.disabledDuringChildStart = disabledProvider;
          if (rt.rec.endedAt === null && rt.sentCount === 0) {
            this.safe('end unprompted child', () => this.endChildStartup(rt, 'provider-disabled'));
            continue;
          }
        }
      }
      const suspended = this.disabledProviders.has(provider) && rt.rec.endedAt === null;
      const target = rt.handoff?.provider;
      const cancel = target !== undefined && (suspended || this.disabledProviders.has(target));
      if (!suspended && !cancel) continue;
      if (cancel && !suspended && rt.handoffTurn) void this.stopCapture(rt, rt.handoffTurn);
      const claim = cancel ? this.cancelHandoff(rt) : null;
      if (suspended) {
        this.cancelReopenCheck(rt, { error: 'cli-not-found', detail: provider });
        rt.finishClose?.();
        this.settleStoppedAgent(rt, 'provider-disabled');
        if (rt.live) this.safe('suspend provider', () => this.detach(rt));
        if (rt.status !== 'error') rt.status = 'idle';
      }
      this.publish(rt);
      if (claim) this.reportHandoff(claim, { ok: false, error: 'cli-not-found', detail: suspended ? provider : claim.provider });
    }
  }

  list(): ControlledSession[] {
    return [...this.sessions.values()].map(rt => this.view(rt));
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  listAgentRuns(): AgentRunView[] {
    return this.opts.agents?.list() ?? [];
  }

  private publishAgentRun(parentId: string, id: string) {
    this.agentWaiters.get(id)?.();
    if (!this.opts.agentRunChanged) return;
    this.safe('publish agent run', () => {
      const view = this.opts.agents?.getOwned(parentId, id);
      if (view) this.opts.agentRunChanged!(view);
    });
  }

  private worktreeOperation<T>(id: string, action: () => Promise<WorktreeResult<T>>): Promise<WorktreeResult<T>> {
    const pending = Promise.resolve(this.worktreeRecovery).then(action).catch(worktreeUnavailable);
    this.worktreeOperations.set(id, pending);
    return pending.finally(() => {
      this.worktreeOperations.delete(id);
      this.resolvingWorktrees.delete(id);
    });
  }

  private async resolveInCheckout(tree: AgentWorktree, action: () => Promise<WorktreeResult>): Promise<WorktreeResult> {
    const key = normalizeWorkspacePath(tree.original.common)?.key ?? tree.original.common;
    const previous = this.worktreeCheckouts.get(key);
    const pending = Promise.resolve(previous).catch(() => {}).then(action);
    this.worktreeCheckouts.set(key, pending);
    try { return await pending; }
    finally { if (this.worktreeCheckouts.get(key) === pending) this.worktreeCheckouts.delete(key); }
  }

  private worktreeReviewBusy(run: AgentRun): boolean {
    const rt = run.sessionId ? this.sessions.get(run.sessionId) : undefined;
    return !IDLE_AGENT_STATES.has(run.state) || this.launchingAgents.has(run.id) ||
      !!(rt && (rt.handoff || rt.startingChild || rt.agentWriteEvents || rt.claimingChildSlot || rt.drainingPrompts ||
        rt.status === 'starting' || rt.turns || rt.pending.length || rt.outbox.length || rt.controls.some(control => 'text' in control)));
  }

  previewAgentWorktree(id: string): Promise<WorktreeResult<{ preview: WorktreePreview }>> {
    if (this.worktreeOperations.has(id)) return Promise.resolve({ ok: false, error: 'busy' });
    return this.worktreeOperation<{ preview: WorktreePreview }>(id, async () => {
      const run = this.opts.agents?.get(id);
      if (this.closed || !this.worktrees || !run?.worktree || !run.worktreeReady) return worktreeUnavailable();
      if (this.worktreeReviewBusy(run)) return { ok: false, error: 'busy' };
      const disposition = run.worktreeDisposition;
      if (disposition?.state === 'partial') return { ok: false, error: 'worktree-partial', conflictPaths: disposition.paths };
      if (disposition?.state === 'merged' || disposition?.state === 'discarded') {
        return { ok: true, preview: { revision: disposition.revision, files: [], unassigned: [], truncated: false } };
      }
      const { preview } = await this.worktrees.preview(run.worktree);
      const latest = this.opts.agents?.get(id);
      if (!latest || latest.sessionId !== run.sessionId || this.worktreeReviewBusy(latest)) return { ok: false, error: 'busy' };
      preview.unassigned = [...new Set([...this.unassignedWorktreePaths(run, run.worktree, preview), ...preview.unassigned])];
      this.reviewedWorktrees.delete(id);
      this.reviewedWorktrees.set(id, preview.revision);
      if (this.reviewedWorktrees.size > 256) this.reviewedWorktrees.delete(this.reviewedWorktrees.keys().next().value!);
      return { ok: true, preview };
    });
  }

  private unassignedWorktreePaths(run: AgentRun, tree: AgentWorktree, preview: WorktreePreview): string[] {
    const key = (file: string) => process.platform === 'win32' ? file.toLowerCase() : file;
    const unassigned = new Map(preview.files.map(file => [key(file.path), file.path]));
    const nestedCwd = path.relative(tree.path, tree.cwd) !== '';
    const attribute = (files: readonly string[] = [], reader = false) => {
      for (const file of files) {
        if (!file || file.includes('\0')) continue;
        if (path.isAbsolute(file)) {
          if (!normalizeWorkspacePath(file)) continue;
        } else {
          // Reader diffs retain the path but do not identify its base within a nested worktree.
          if ((reader && nestedCwd) || (process.platform === 'win32' && /^[a-z]:/iu.test(file))) continue;
        }
        const relative = path.relative(tree.path, path.resolve(tree.cwd, file));
        if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
        unassigned.delete(key(relative.split(path.sep).join('/')));
      }
    };
    let sessionId = run.sessionId;
    let remaining = 10_000;
    const seen = new Set<string>();
    while (sessionId && unassigned.size && remaining && !seen.has(sessionId)) {
      const rec = this.opts.repo.get(sessionId);
      if (!rec || rec.agentId !== run.id || path.relative(rec.cwd, tree.cwd)) break;
      seen.add(sessionId);
      const snapshot = this.opts.externalLookup?.(`${rec.provider}:${rec.nativeId}`);
      if (snapshot?.nativeId === rec.nativeId && snapshot.provider === rec.provider && snapshot.cwd &&
          normalizeWorkspacePath(snapshot.cwd)?.key === normalizeWorkspacePath(tree.cwd)?.key) {
        attribute(snapshot.diffs.map(file => file.path), true);
      }
      const results = new Map<string, string[] | null>();
      for (const item of this.opts.repo.handoffItems?.(sessionId) ?? []) {
        if (!remaining || !unassigned.size) break;
        remaining--;
        if ((item.kind !== 'tool' && item.kind !== 'toolResult') || typeof item.toolUseId !== 'string' || !item.toolUseId.trim()) continue;
        if (item.kind === 'toolResult') {
          if (!results.has(item.toolUseId)) results.set(item.toolUseId, item.ok === true ? boundedEditedFiles(item.editedFiles ?? []) : null);
        } else {
          const confirmed = results.get(item.toolUseId);
          if (!confirmed) continue;
          results.set(item.toolUseId, null);
          attribute(confirmed);
          const legacyEdit = ['Write', 'Edit', 'MultiEdit', 'edit'].includes(item.name) && typeof item.summary === 'string' &&
            /[/\\]|\.[\w-]+$/u.test(item.summary) ? [item.summary] : [];
          attribute(boundedEditedFiles(item.editedFiles ?? legacyEdit));
        }
      }
      sessionId = rec.handoffSourceSessionId;
    }
    return [...unassigned.values()];
  }

  resolveAgentWorktree(id: string, revision: string | undefined, action: WorktreeAction): Promise<WorktreeResult> {
    if (this.worktreeOperations.has(id)) return Promise.resolve({ ok: false, error: 'busy' });
    this.resolvingWorktrees.add(id);
    return this.worktreeOperation<object>(id, async () => {
      const tree = this.opts.agents?.get(id)?.worktree;
      if (!tree) return worktreeUnavailable();
      return this.resolveInCheckout(tree, () => this.resolveCheckedWorktree(id, revision, action));
    });
  }

  private async resolveCheckedWorktree(id: string, revision: string | undefined, action: WorktreeAction): Promise<WorktreeResult> {
    const { agents } = this.opts;
    const run = agents?.get(id);
    const service = this.worktrees;
    const tree = run?.worktree;
    if (this.closed || !agents || !service || !tree || !run.worktreeReady) return worktreeUnavailable();
    let disposition = run.worktreeDisposition;
    if (disposition?.state === 'merged' || disposition?.state === 'discarded') return this.cleanupResolvedWorktree(run, tree, disposition);
    if (disposition?.state === 'partial') return { ok: false, error: 'worktree-partial', conflictPaths: disposition.paths };
    if (this.worktreeReviewBusy(run)) return { ok: false, error: 'busy' };
    if (!disposition && (revision ? this.reviewedWorktrees.get(id) !== revision : action === 'merge')) {
      return { ok: false, error: 'worktree-stale' };
    }

    const runtimes = [...this.sessions.values()].filter(rt => rt.rec.agentId === id);
    for (const rt of runtimes) {
      this.cancelReopenCheck(rt, { error: 'busy' });
      rt.finishClose?.();
      if (rt.live) {
        this.detach(rt);
        rt.status = 'idle';
        this.publish(rt);
      }
    }
    await Promise.all(runtimes.map(rt => rt.closing));
    if (runtimes.some(rt => rt.closeFailed)) return worktreeUnavailable();

    const persist = (value: WorktreeDisposition | null) => agents.setWorktreeDisposition(id, value);
    const partial = (revision: string, paths: string[]): WorktreeFailure => {
      persist({ state: 'partial', revision, paths });
      this.reviewedWorktrees.delete(id);
      this.publishAgentRun(run.parentId, id);
      return { ok: false, error: 'worktree-partial', conflictPaths: paths };
    };
    const candidate = await service.preview(tree).catch(() => null);
    const files = candidate?.preview.files.map(file => file.path) ?? [];
    if (disposition?.state === 'applying') {
      if (!candidate?.patch || candidate.preview.revision !== disposition.revision) {
        return partial(disposition.revision, disposition.paths ?? []);
      }
      const recovered = await service.apply(tree, candidate.patch, files, () => {}, true).catch(() => null);
      if (!recovered || (!recovered.applied && recovered.partial)) return partial(disposition.revision, disposition.paths ?? files);
      if (!recovered.applied) {
        persist(null);
        this.reviewedWorktrees.delete(id);
        return { ok: false, error: 'worktree-stale' };
      }
      disposition = { state: 'merged', revision: disposition.revision };
    } else {
      if (candidate && candidate.preview.revision !== revision) return { ok: false, error: 'worktree-stale' };
      if (!candidate && (revision || action === 'merge')) return worktreeUnavailable();
      if (action === 'merge') {
        if (!candidate?.patch || !revision) return worktreeUnavailable();
        let journaled = false;
        const merged = await service.apply(tree, candidate.patch, files, () => {
          persist({ state: 'applying', revision, paths: files });
          journaled = true;
        });
        if (!merged.applied) {
          if (merged.partial) return partial(revision, merged.conflictPaths);
          if (journaled) persist(null);
          return { ok: false, error: 'worktree-conflict', conflictPaths: merged.conflictPaths };
        }
      }
      disposition = { state: action === 'merge' ? 'merged' : 'discarded', revision: revision ?? EMPTY_PATCH_REVISION };
    }
    try { persist(disposition); }
    catch {
      if (disposition.state === 'merged' || agents.get(id)?.worktreeDisposition?.state === 'discarded') {
        return { ok: false, error: 'worktree-cleanup-failed' };
      }
      return worktreeUnavailable();
    }
    return this.cleanupResolvedWorktree(run, tree, disposition);
  }

  private async cleanupResolvedWorktree(run: AgentRun, tree: AgentWorktree,
    disposition: Extract<WorktreeDisposition, { cleaned?: boolean }>): Promise<WorktreeResult> {
    if (disposition.cleaned) return { ok: true };
    const { id, parentId, sessionId } = run;
    this.reviewedWorktrees.delete(id);
    try {
      const child = sessionId ? this.sessions.get(sessionId) : undefined;
      if (child && child.rec.endedAt === null) this.endRuntime(child);
      this.publishAgentRun(parentId, id);
      await this.worktrees!.remove(tree);
      this.opts.agents!.setWorktreeDisposition(id, { ...disposition, cleaned: true });
      this.publishAgentRun(parentId, id);
      return { ok: true };
    } catch { return { ok: false, error: 'worktree-cleanup-failed' }; }
  }

  agentToolCallerError(caller: McpCaller): SpawnError | null {
    const parent = this.sessions.get(caller.parentId);
    if (parent && (parent.rec.parentId !== null || parent.rec.agentId != null)) return 'depth-limit';
    if (!parent || this.closed || parent.rec.endedAt !== null || parent.selfHandoffInFlight ||
      this.disabledProviders.has(parent.rec.provider) || !parent.mcpLease || !this.hasSpawnLease(parent, caller.generation)) return 'ended';
    return null;
  }

  agentToolsDiscovered(caller: McpCaller): void {
    if (this.agentToolCallerError(caller)) return;
    const parent = this.sessions.get(caller.parentId)!;
    if (parent.orchestration === 'available') return;
    parent.orchestration = 'available';
    this.publish(parent);
  }

  listAgentRoles(caller: McpCaller): RoleView[] | AgentToolFailure {
    const before = this.agentToolCallerError(caller);
    if (before) return { error: before };
    const roles = (this.opts.roles?.() ?? []).filter(role => !role.inactiveReason && !this.disabledProviders.has(role.provider));
    const after = this.agentToolCallerError(caller);
    return after ? { error: after } : roles;
  }

  redactAgentToolText(caller: McpCaller, text: string, length: number): string {
    const parent = this.sessions.get(caller.parentId);
    return redactAgentText(text, length, parent?.gen === caller.generation ? parent.mcpLease : undefined);
  }

  getAgentStatus(caller: McpCaller, id: string): AgentStatusResult | AgentToolFailure {
    const error = this.agentToolCallerError(caller);
    if (error) return { error };
    const run = this.opts.agents?.getOwned(caller.parentId, id);
    if (!run) return { error: 'unknown-agent' };
    return { id: run.id, state: run.state, result: run.result, error: run.error };
  }

  waitForAgent(caller: McpCaller, id: string, timeout: number, requestSignal: AbortSignal): AgentWaitResult | Promise<AgentWaitResult> {
    const initial = this.getAgentStatus(caller, id);
    if (!('id' in initial)) return initial;
    if (requestSignal.aborted) return { error: 'cancelled' };
    if (IDLE_AGENT_STATES.has(initial.state)) return { agent: initial, timedOut: false };
    if (this.agentWaiters.has(id)) return { error: 'busy' };
    const delay = timeout > 0 ? Math.min(MAX_AGENT_WAIT_MS, timeout) : 0;
    if (delay === 0) return { agent: initial, timedOut: true };
    const lease = this.sessions.get(caller.parentId)!.mcpLease!;
    const signal = AbortSignal.any([requestSignal, lease.signal]);
    return new Promise<AgentWaitResult>(resolve => {
      const finish = (result: AgentWaitResult) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        this.agentWaiters.delete(id);
        resolve(result);
      };
      const cancel = () => finish({ error: 'cancelled' });
      const check = (expired: boolean) => {
        try {
          const agent = this.getAgentStatus(caller, id);
          if (!('id' in agent)) finish(agent.error === 'ended' ? { error: 'cancelled' } : agent);
          else if (IDLE_AGENT_STATES.has(agent.state)) finish({ agent, timedOut: false });
          else if (expired) finish({ agent, timedOut: true });
        } catch {
          finish({ error: 'internal' });
        }
      };
      const timer = setTimeout(() => check(true), delay);
      this.agentWaiters.set(id, () => check(false));
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
      else check(false);
    });
  }

  async sendToAgent(caller: McpCaller, id: string, text: string, requestSignal: AbortSignal): Promise<AgentToolError | null> {
    if (!spawnTask.safeParse(text).success) return 'invalid-input';
    const error = this.agentToolCallerError(caller);
    if (error) return error;
    const signal = AbortSignal.any([requestSignal, this.sessions.get(caller.parentId)!.mcpLease!.signal]);
    const run = this.opts.agents?.getOwned(caller.parentId, id);
    if (!run) return 'unknown-agent';
    const child = run.sessionId ? this.sessions.get(run.sessionId) : undefined;
    if (run.state === 'ended' || run.state === 'cancelled') return 'ended';
    if (!child) return run.state === 'pending-approval' || run.state === 'starting' ? 'agent-not-ready' : 'ended';
    const invalidFolder = this.currentAgent(child.rec)?.role.workingFolder === 'worktree' ? 'worktree-unavailable' : 'invalid-cwd';
    const ready = (view: AgentRunView | null | undefined): AgentToolError | null => {
      const retired = this.agentToolCallerError(caller);
      if (retired) return retired;
      if (signal.aborted) return 'cancelled';
      if (!view) return 'unknown-agent';
      const worktreeGuard = this.worktreeStartGuard(child.rec);
      if (worktreeGuard) return worktreeGuard === 'busy' ? 'busy' : 'worktree-unavailable';
      if (view.state === 'ended' || view.state === 'cancelled' || child.rec.endedAt !== null) return 'ended';
      if (view.state === 'pending-approval' || view.state === 'starting' || child.startingChild ||
        view.sessionId !== child.rec.id || child.rec.parentId !== caller.parentId || child.rec.agentId !== id ||
        child.rec.workspaceId !== view.workspaceId || child.rec.provider !== view.provider) return 'agent-not-ready';
      if (this.disabledProviders.has(child.rec.provider)) return 'provider-disabled';
      if (view.state === 'running' || view.state === 'waiting' || child.turns || child.pending.length || child.agentWriteEvents ||
        child.status === 'running' || child.status === 'waiting' || child.status === 'starting' || child.outbox.length ||
        child.drainingPrompts || child.controls.some(control => 'text' in control) || child.handoff) return 'busy';
      const cwd = this.workingDirectory(child.rec);
      return cwd && existingWorkspacePath(cwd) ? null : invalidFolder;
    };
    let refused = ready(run);
    if (refused) return refused;
    const sent = this.beforeReopenedStart(child, false, () => this.sendPrompt(child, text, false, () => {
      refused = ready(this.opts.agents?.getOwned(caller.parentId, id));
      return refused ? 'busy' : null;
    }), signal);
    const rejected = typeof sent === 'string' || sent === null ? sent : (await sent)?.error ?? null;
    if (rejected) {
      const retired = this.agentToolCallerError(caller);
      if (retired) return retired;
      if (signal.aborted) return 'cancelled';
    }
    if (refused) return refused;
    switch (rejected) {
      case null: return null;
      case 'invalid-cwd': return invalidFolder;
      case 'cli-not-found': return this.disabledProviders.has(child.rec.provider) ? 'provider-disabled' : rejected;
      case 'unsupported': return 'unsupported-role-policy';
      case 'confirm-required': return 'busy';
      case 'busy': case 'ended': case 'spawn-failed': return rejected;
      default: return 'spawn-failed';
    }
  }

  private activeChildren(): Map<string, string> {
    const active = new Map<string, string>();
    for (const [id, { parentId, signal }] of this.launchingAgents) {
      if (!signal.aborted) active.set(id, parentId);
    }
    for (const spawn of this.spawns.values()) active.set(spawn.id, spawn.parent.rec.id);
    for (const rt of this.sessions.values()) {
      const { parentId, agentId, endedAt } = rt.rec;
      if (parentId && agentId && endedAt === null && (rt.claimingChildSlot || rt.selfHandoffInFlight ||
        rt.drainingPrompts || rt.controls.some(c => 'text' in c) ||
        (rt.live && (rt.startingChild || rt.agentWriteEvents || rt.turns || rt.outbox.length ||
          rt.status === 'starting' || rt.status === 'running' || rt.status === 'waiting')))) {
        active.set(agentId, parentId);
      }
    }
    return active;
  }

  private spawnSettings() {
    return this.opts.spawnSettings?.() ?? DEFAULT_SETTINGS;
  }

  private withChildSlot(rt: Runtime, action: () => CtlError | null, queued = false): CtlError | null {
    const { agentId, parentId } = rt.rec;
    if (!agentId || !parentId) return action();
    const worktreeGuard = this.worktreeStartGuard(rt.rec);
    if (worktreeGuard) return worktreeGuard;
    if (rt.claimingChildSlot) return 'busy';
    if (!queued) {
      const { concurrentAgentLimit } = this.spawnSettings();
      const active = this.activeChildren();
      if (!active.has(agentId) && [...active.values()].filter(id => id === parentId).length >= concurrentAgentLimit) return 'busy';
    }
    // Closing and resuming can call listeners before the replacement process or prompt is active.
    rt.claimingChildSlot = true;
    try {
      return action();
    } finally {
      delete rt.claimingChildSlot;
    }
  }

  requestRoleSpawn(caller: SpawnCaller, name: string, task: string): SpawnAccepted | SpawnRejected {
    return this.reserveRoleSpawn(caller, name, task, workspace => {
      const available = this.cachedWorktreeAvailability(workspace) === true;
      void this.checkWorktreeAvailability(workspace);
      return available;
    });
  }

  requestRoleSpawnChecked(caller: SpawnCaller, name: string, task: string): Promise<SpawnAccepted | SpawnRejected> {
    return Promise.resolve(this.reserveRoleSpawn(caller, name, task, workspace => this.checkWorktreeAvailability(workspace)));
  }

  private reserveRoleSpawn(caller: SpawnCaller, name: string, task: string,
    available: (workspace: string) => boolean): SpawnAccepted | SpawnRejected;
  private reserveRoleSpawn(caller: SpawnCaller, name: string, task: string,
    available: (workspace: string) => Promise<boolean>): SpawnAccepted | SpawnRejected | Promise<SpawnAccepted | SpawnRejected>;
  private reserveRoleSpawn(caller: SpawnCaller, name: string, task: string, available: (workspace: string) => boolean | Promise<boolean>):
    SpawnAccepted | SpawnRejected | Promise<SpawnAccepted | SpawnRejected> {
    const roleName = spawnRoleName.safeParse(name);
    if (!roleName.success || !spawnTask.safeParse(task).success) return { ok: false, error: 'invalid-input' };
    const parent = this.sessions.get(caller.parentId);
    if (!parent) return { ok: false, error: 'unknown-session' };
    const parentRecord = parent.rec;
    if (parentRecord.parentId !== null || parentRecord.agentId != null) return { ok: false, error: 'depth-limit' };
    const authority: SpawnAuthority = 'generation' in caller ? { source: 'mcp', generation: caller.generation } : { source: 'renderer' };
    if (this.closed || parentRecord.endedAt !== null || parent.selfHandoffInFlight ||
      (authority.source === 'mcp' && !this.hasSpawnLease(parent, authority.generation))) {
      return { ok: false, error: 'ended' };
    }
    if (this.disabledProviders.has(parent.rec.provider)) return { ok: false, error: 'provider-disabled' };

    const { agents } = this.opts;
    if (!agents) return { ok: false, error: 'spawn-failed' };
    try {
      const slug = roleName.data.toLowerCase();
      const found = this.opts.roles?.().find(role => role.name.toLowerCase() === slug);
      if (!found) return { ok: false, error: 'unknown-role' };
      const { inactiveReason, ...role } = found;
      if (this.disabledProviders.has(role.provider)) return { ok: false, error: 'provider-disabled' };
      if (inactiveReason) return { ok: false, error: inactiveReason };
      const workspace = parent.rec.workspaceId && this.opts.workspaces.get(parent.rec.workspaceId);
      if (!workspace || workspace.archived || !existingWorkspacePath(workspace.path)) return { ok: false, error: 'invalid-cwd' };
      const adapter = this.adapter(role.provider);
      if (!adapter) return { ok: false, error: 'cli-not-found' };
      const policy = rolePolicy(role, {
        provider: adapter.provider, available: true, capabilities: adapter.capabilities, efforts: [...adapter.efforts],
      });
      if (!policy.ok || validateEffort(role.effort, adapter.efforts)) return { ok: false, error: 'unsupported-role-policy' };

      const reserve = (): SpawnAccepted | SpawnRejected => {
        const { spawnApprovalMode, concurrentAgentLimit } = this.spawnSettings();
        const now = this.now();
        if (this.closed || parent.rec !== parentRecord || this.openRoot(caller.parentId, workspace.id) !== parent ||
          (authority.source === 'mcp' && !this.hasSpawnLease(parent, authority.generation))) return { ok: false, error: 'ended' };
        if (this.disabledProviders.has(parent.rec.provider) || this.disabledProviders.has(role.provider)) {
          return { ok: false, error: 'provider-disabled' };
        }
        const active = this.activeChildren();
        // A root cannot exceed its own limit. Over the app-wide threshold, another root needs approval.
        if ([...active.values()].filter(id => id === caller.parentId).length >= concurrentAgentLimit) {
          return { ok: false, error: 'busy' };
        }
        const reason = spawnApprovalReasons(role, spawnApprovalMode, policy.requiresBypassConfirmation, active.size >= concurrentAgentLimit);
        const id = randomUUID();
        const state = reason.length ? 'pending-approval' : 'starting';
        agents.insert({ id, parentId: caller.parentId, workspaceId: workspace.id, role, task, state, now });
        const spawn: SpawnReservation = {
          ...authority, id, parent, provider: role.provider, abort: new AbortController(),
        };
        this.spawns.set(id, spawn);
        if (reason.length) {
          const { name: roleName, provider, model, effort } = role;
          const card: PendingApproval = {
            id: SPAWN_APPROVAL_PREFIX + id, sessionId: caller.parentId, kind: 'spawn', tool: 'spawn_agent',
            summary: roleName, detail: '', canAllowSession: false, createdAt: now,
            spawn: { agentId: id, role: roleName, provider, model, effort, taskPreview: agentTaskPreview(task), reason,
              bypass: policy.requiresBypassConfirmation },
          };
          const timer = setTimeout(() => this.cancelSpawn(spawn, 'approval-expired'), SPAWN_APPROVAL_MS);
          spawn.approval = { card, deadline: now + SPAWN_APPROVAL_MS, timer };
          parent.pending.push(card);
        } else {
          this.queueRoleChild(spawn);
        }
        this.publishAgentRun(caller.parentId, id);
        if (spawn.approval) this.publish(parent);
        return { ok: true, id, state };
      };
      if (role.workingFolder !== 'worktree') return reserve();
      const availableHere = available(workspace.path);
      if (typeof availableHere === 'boolean') return availableHere ? reserve() : worktreeUnavailable();
      return availableHere.then(value => {
        if (!value || this.opts.workspaces.get(workspace.id)?.archived !== false) return worktreeUnavailable();
        return reserve();
      }).catch(error => {
        this.log(`reserve agent failed: ${message(error)}`);
        return { ok: false, error: 'spawn-failed' };
      });
    } catch (error) {
      this.log(`reserve agent failed: ${message(error)}`);
      return { ok: false, error: 'spawn-failed' };
    }
  }

  /** Retires the spawn authority for a lease. A late revoke cannot affect a newer generation. */
  revokeRoleSpawns(parentId: string, generation: number): void {
    const parent = this.sessions.get(parentId);
    if (!parent || parent.gen !== generation || parent.revokedSpawnGeneration === generation) return;
    parent.revokedSpawnGeneration = generation;
    this.retireMcpLease(parent, 'local-server-unavailable');
    this.cancelStaleMcpSpawns(parent);
  }

  private hasSpawnLease(parent: Runtime, generation: number): boolean {
    return parent.gen === generation && parent.proc !== null && parent.revokedSpawnGeneration !== generation &&
      (!this.opts.issueMcpLease || (parent.mcpLease !== undefined && !parent.mcpLease.signal.aborted));
  }

  private cancelStaleMcpSpawns(parent: Runtime) {
    this.cancelSpawns(spawn => spawn.parent === parent && spawn.source === 'mcp' && !this.hasSpawnLease(parent, spawn.generation));
  }

  private spawnIsCurrent(spawn: SpawnReservation): boolean {
    const { parent } = spawn;
    return this.spawns.get(spawn.id) === spawn && !this.closed &&
      (spawn.source === 'renderer' || this.hasSpawnLease(parent, spawn.generation)) &&
      parent.rec.endedAt === null && !parent.selfHandoffInFlight && !this.disabledProviders.has(parent.rec.provider) &&
      !this.disabledProviders.has(spawn.provider);
  }

  private takeSpawnCard(spawn: SpawnReservation): PendingApproval | undefined {
    const approval = spawn.approval;
    if (!approval) return;
    delete spawn.approval;
    clearTimeout(approval.timer);
    spawn.parent.pending = spawn.parent.pending.filter(p => p !== approval.card);
    return approval.card;
  }

  private recordSpawnDecision(parent: Runtime, card: PendingApproval, decision: 'allow' | 'deny' | 'cancelled') {
    this.safe('spawn approval item', () => this.append(parent, {
      kind: 'approval', approvalId: card.id, tool: card.tool, summary: card.summary, decision,
    }));
    this.publish(parent);
  }

  private cancelSpawn(spawn: SpawnReservation, error: AgentFailure) {
    this.settleSpawns([spawn], error);
  }

  private cancelSpawns(matches: (spawn: SpawnReservation) => boolean, error: AgentFailure = 'cancelled') {
    this.settleSpawns([...this.spawns.values()].filter(matches), error);
  }

  private settleSpawns(spawns: SpawnReservation[], error: AgentFailure) {
    const settled: { spawn: SpawnReservation; card: PendingApproval | undefined }[] = [];
    // Retire all matching cards before abort or publish callbacks can reenter approve().
    for (const spawn of spawns) {
      if (this.spawns.delete(spawn.id)) settled.push({ spawn, card: this.takeSpawnCard(spawn) });
    }
    for (const { spawn } of settled) spawn.abort.abort();
    for (const { spawn, card } of settled) {
      let published = false;
      this.safe('settle spawn', () => {
        const run = this.opts.agents!.get(spawn.id);
        const child = run?.sessionId && this.sessions.get(run.sessionId);
        if (child && child.startingChild && child.rec.endedAt === null) {
          try {
            this.endRuntime(child, error);
            published = true;
          } finally {
            if (child.live) this.safe('close cancelled child', () => this.detach(child));
          }
        } else if (run?.sessionId === null && (run.state === 'pending-approval' || run.state === 'starting')) {
          this.opts.agents!.update(spawn.id, {
            state: error === 'spawn-failed' ? 'failed' : 'cancelled', error, updatedAt: this.now(),
          });
        }
      });
      if (!published) this.publishAgentRun(spawn.parent.rec.id, spawn.id);
      if (card) this.recordSpawnDecision(spawn.parent, card, error === 'approval-denied' ? 'deny' : 'cancelled');
    }
  }

  private approveSpawn(rt: Runtime, card: PendingApproval, answer: ApprovalAnswer): CtlError | null {
    const spawn = this.spawns.get(card.spawn!.agentId);
    const approval = spawn?.approval;
    if (!spawn || spawn.parent !== rt || approval?.card !== card) return null;
    const now = this.now();
    if (spawn.approval !== approval) return null;
    if (!this.spawnIsCurrent(spawn)) {
      this.cancelSpawn(spawn, 'cancelled');
      return null;
    }
    if (now >= approval.deadline) {
      this.cancelSpawn(spawn, 'approval-expired');
      return null;
    }
    if (answer.decision === 'deny') {
      this.cancelSpawn(spawn, 'approval-denied');
      return null;
    }
    if (answer.decision !== 'allow') return 'invalid-input';
    try {
      if (!this.opts.agents!.approvePending(spawn.id, now)) {
        this.cancelSpawn(spawn, 'cancelled');
        return null;
      }
    } catch (error) {
      this.log(`approve spawn failed: ${message(error)}`);
      this.cancelSpawn(spawn, 'spawn-failed');
      return 'spawn-failed';
    }
    this.takeSpawnCard(spawn);
    this.queueRoleChild(spawn);
    this.publishAgentRun(rt.rec.id, spawn.id);
    this.recordSpawnDecision(rt, card, 'allow');
    return null;
  }

  private queueRoleChild(spawn: SpawnReservation) {
    const pending = Promise.resolve().then(async () => {
      try {
        if (!this.spawnIsCurrent(spawn)) {
          this.cancelSpawn(spawn, 'cancelled');
          return;
        }
        const result = await this.startRoleChild(spawn.id, spawn.abort.signal);
        if (!result.ok && this.opts.agents!.get(spawn.id)?.state === 'starting') this.cancelSpawn(spawn, 'spawn-failed');
      } catch (error) {
        this.log(`start child failed: ${message(error)}`);
        this.cancelSpawn(spawn, 'spawn-failed');
      } finally {
        if (this.spawns.get(spawn.id) === spawn) this.spawns.delete(spawn.id);
      }
    });
    this.spawnStarts.add(pending);
    void pending.then(() => this.spawnStarts.delete(pending));
  }

  async create(req: CreateRequest): Promise<CreateResult> {
    return this.startNew(req);
  }

  async startRoleChild(id: string, signal: AbortSignal): Promise<ChildCreateResult> {
    const agents = this.opts.agents;
    const child = agents?.get(id);
    if (!child) return { ok: false, error: 'unknown-session' };
    const spawn = this.spawns.get(id);
    if (spawn && (spawn.approval || spawn.abort.signal !== signal || !this.spawnIsCurrent(spawn))) {
      return { ok: false, error: 'busy' };
    }
    if (child.state !== 'starting' || child.sessionId !== null || this.launchingAgents.has(id)) return { ok: false, error: 'busy' };
    const parent = this.openRoot(child.parentId, child.workspaceId);
    const workspace = this.opts.workspaces.get(child.workspaceId);
    const fail = (error: CtlError | 'worktree-unavailable', failure: AgentFailure, detail?: string): ChildCreateResult => {
      const current = agents?.get(id);
      if (current?.state === 'starting' && current.sessionId === null) {
        agents!.update(id, { state: failure === 'cancelled' || failure === 'provider-disabled' ? 'cancelled' : 'failed',
          error: failure, updatedAt: this.now() });
        this.publishAgentRun(current.parentId, id);
      }
      return error === 'worktree-unavailable' ? worktreeUnavailable() : { ok: false, error, ...(detail && { detail }) };
    };
    if (this.closed || signal.aborted || !parent) return fail('ended', 'cancelled');
    if (this.disabledProviders.has(parent.rec.provider) || this.disabledProviders.has(child.role.provider)) {
      return fail('cli-not-found', 'provider-disabled', this.disabledProviders.has(parent.rec.provider) ? parent.rec.provider : child.role.provider);
    }
    if (child.role.permissionMode === 'bypass' && !spawn) return fail('unsupported', 'unsupported-role-policy');
    if (!workspace || workspace.archived) return fail('unknown-workspace', 'spawn-failed');
    const { provider, model, effort, permissionMode } = child.role;
    this.launchingAgents.set(id, { parentId: child.parentId, signal });
    let result: CreateResult | undefined;
    let allocated: AgentWorktree | undefined;
    try {
      let cwd = workspace.path;
      if (child.role.workingFolder === 'worktree') {
        if (!this.worktrees) {
          if (!child.worktreePath) return fail('invalid-cwd', 'worktree-unavailable');
          cwd = child.worktreePath;
        } else {
          try {
            await this.worktreeRecovery;
            const tree = await this.worktrees.allocate(workspace.path, metadata => {
              if (this.closed || signal.aborted || this.openRoot(child.parentId, child.workspaceId) !== parent ||
                  agents!.get(id)?.state !== 'starting') throw new Error('ended');
              this.sessionTransaction(() => agents!.setWorktree(id, metadata));
              allocated = metadata;
            }, parent.rec.cwd);
            cwd = tree.cwd;
            this.publishAgentRun(child.parentId, id);
          } catch {
            return this.closed || signal.aborted ? fail('ended', 'cancelled') : fail('worktree-unavailable', 'worktree-unavailable');
          }
        }
      }
      const currentWorkspace = this.opts.workspaces.get(child.workspaceId);
      if (!currentWorkspace || currentWorkspace.archived) return fail('unknown-workspace', 'spawn-failed');
      result = await this.startNew({ provider, model, effort, permissionMode, cwd }, undefined, { run: child, signal });
    } finally {
      if (allocated && !result?.ok) {
        const sessionId = agents!.get(id)?.sessionId;
        const runtime = sessionId ? this.sessions.get(sessionId) : undefined;
        await runtime?.closing;
        if (!runtime?.closeFailed && (!runtime || !this.hasChildConversation(runtime))) {
          await this.undoWorktreeAllocation(id, allocated);
        }
      }
      this.launchingAgents.delete(id);
      const current = agents?.get(id);
      if (current && (allocated || current.worktree)) this.publishAgentRun(current.parentId, id);
    }
    if (result.ok) return result;
    if (result.error === 'ended') return fail('ended', 'cancelled');
    const providerDisabled = this.disabledProviders.has(parent.rec.provider) || this.disabledProviders.has(provider);
    return fail(result.error, this.agentStartFailure(result.error, child, providerDisabled), result.detail);
  }

  private childOptions(run: AgentRun, adapter: ProviderAdapter): Partial<StartOptions> | null {
    const { provider, capabilities, efforts } = adapter;
    const policy = rolePolicy(run.role, { provider, capabilities, efforts: [...efforts], available: true });
    return policy.ok ? { ...policy.options, sessionInstructions: run.role.instructions } : null;
  }

  private async startNew(req: CreateRequest, handoff?: { claim: Handoff; text: string },
    child?: { run: AgentRun; signal: AbortSignal }): Promise<CreateResult> {
    if (this.closed) return { ok: false, error: 'spawn-failed' };
    const source = handoff?.claim.droppedPrompts ? handoff.claim.source : undefined;
    const agents = this.opts.agents;
    const run = child?.run ?? (source && this.currentAgent(source.rec));
    if (source?.rec.agentId && !run) return { ok: false, error: 'spawn-failed' };
    const startupCancellation = (): Extract<CreateResult, { ok: false }> | null => {
      const root = child && this.openRoot(child.run.parentId, child.run.workspaceId);
      const disabled = root && this.disabledProviders.has(root.rec.provider) ? root.rec.provider
        : this.disabledProviders.has(req.provider) ? req.provider : null;
      if (disabled) return { ok: false, error: 'cli-not-found', detail: disabled };
      if (this.closed || (handoff && !this.isHandoffCurrent(handoff.claim)) || (child && (child.signal.aborted || !root))) {
        return { ok: false, error: 'ended' };
      }
      return null;
    };
    const cancelled = () => startupCancellation() !== null;
    const folder = existingWorkspacePath(req.cwd);
    if (!folder) return { ok: false, error: 'invalid-cwd' };
    const adapter = this.adapter(req.provider);
    if (!adapter) return startupCancellation() ?? { ok: false, error: 'cli-not-found', detail: req.provider };
    const caps = adapter.capabilities;
    const roleOptions = run && this.childOptions(run, adapter);
    if (run && !roleOptions) return { ok: false, error: 'unsupported' };
    if (!caps.permissionModes.includes(req.permissionMode)) return { ok: false, error: 'unsupported' };
    const effortError = validateEffort(req.effort, adapter.efforts);
    if (effortError) return { ok: false, error: effortError };
    if (!child && !source?.rec.parentId && this.worktrees && this.opts.issueMcpLease) {
      // MCP's synchronous reservation uses the root's last completed asynchronous Git check.
      await this.checkWorktreeAvailability(folder.path);
    }
    const cancellation = startupCancellation();
    if (cancellation) return cancellation;
    const id = randomUUID();
    const now = this.now();
    // Without chooseSessionId the CLI picks the id: '' until the first `init` reports it.
    const nativeId = caps.chooseSessionId ? id : '';
    const rec: SessionRecord = {
      id, provider: req.provider, nativeId, cwd: folder.path, model: req.model, effort: req.effort,
      permissionMode: roleOptions?.permissionMode ?? req.permissionMode,
      parentId: run?.parentId ?? source?.rec.parentId ?? null, agentId: run?.id ?? null,
      title: source?.rec.title ?? defaultTitle(folder.path),
      createdAt: now, updatedAt: now, endedAt: null,
      workspaceId: null, handoffSourceSessionId: handoff?.claim.sourceId ?? null,
    };
    const rt = this.runtime(rec, 'starting');
    if (child) rt.startingChild = true;
    if (source) rt.titled = true;
    try {
      if (!child) this.opts.repo.insert(rec);
    } catch (error) {
      this.log(`create persistence failed: ${message(error)}`);
      return { ok: false, error: 'spawn-failed' };
    }
    rt.efforts = [...adapter.efforts];
    rt.capabilities = copyCapabilities(caps);
    rt.conversation = false; // nothing reached the CLI yet
    rt.live = true;
    const gen = ++rt.gen;
    // Hold startup events until the workspace and any initial hand-off prompt are committed.
    let startupEvents: AdapterEvent[] | null = [];
    let wakeStartup: (() => void) | undefined;
    let startupFailed = false;
    let assignedNativeId = '';
    let proc: ProviderSession | undefined;
    let moved: Runtime[] = [];
    try {
      proc = this.startProcess(rt, gen, adapter,
        {
          cwd: rec.cwd, model: rec.model, effort: rec.effort, permissionMode: rec.permissionMode,
          sessionId: caps.chooseSessionId ? id : null, resume: false, ...roleOptions,
        },
        event => {
          if (!startupEvents) {
            this.onEvent(rt, gen, event);
            return;
          }
          startupEvents.push(event);
          if (event.type === 'exit' || (event.type === 'notice' && event.code === 'resumeFailed')) startupFailed = true;
          if (event.type === 'init' && event.nativeId) assignedNativeId ||= event.nativeId;
          if (startupFailed || assignedNativeId) wakeStartup?.();
        },
      );
      if (handoff) {
        const needsInit = !!source || !nativeId;
        if (startupFailed || cancelled() || !this.write(rt, proc, handoff.text, { staged: true })) {
          throw new Error('Hand-off target refused its first prompt');
        }
        if (startupFailed || cancelled()) throw new Error('Hand-off target failed during the first write');
        rt.status = 'running';
        this.recordPromptActivity(rt, handoff.text);
        if (needsInit && !assignedNativeId && !startupFailed && !cancelled()) {
          const { signal } = handoff.claim.abort;
          const ready = new Promise<void>(resolve => { wakeStartup = resolve; });
          const wake = wakeStartup!;
          const timer = setTimeout(wake, HANDOFF_TARGET_START_MS);
          signal.addEventListener('abort', wake, { once: true });
          try { await ready; }
          finally {
            signal.removeEventListener('abort', wake);
            clearTimeout(timer);
            wakeStartup = undefined;
          }
        }
        if (startupFailed || cancelled() || (needsInit && !assignedNativeId)) {
          throw new Error('Hand-off target failed to initialize');
        }
        if (!nativeId || (source && assignedNativeId !== nativeId)) {
          this.opts.repo.update(id, { nativeId: assignedNativeId });
          rec.nativeId = assignedNativeId;
        }
      }
      if (cancelled()) throw new Error('Session startup cancelled');
      if (source) {
        const endedAt = this.now();
        const sourceRuntime = { ...this.runtimeData(source), selfHandoff: true } as const;
        const targetRuntime = { ...this.runtimeData(rt), selfHandoff: true } as const;
        const commit = (workspaceId: string) => {
          if (cancelled() || startupFailed || workspaceId !== source.rec.workspaceId) return false;
          if (run && this.currentAgent(source.rec)?.id !== run.id) return false;
          this.append(rt, { kind: 'notice', code: 'selfHandoff' }, false);
          this.opts.repo.update(id, { parentId: source.rec.parentId, workspaceId, runtime: targetRuntime });
          this.opts.repo.update(source.rec.id, { endedAt, updatedAt: endedAt, runtime: sourceRuntime });
          if (run) agents!.update(run.id, { sessionId: id, state: 'running', result: null, error: null, updatedAt: endedAt });
          if (source.rec.parentId === null) {
            if (agents && !this.opts.repo.moveChildren) throw new Error('Agent sessions require moving child session records');
            this.settleUnstarted(source.rec.id, undefined, endedAt);
            this.opts.repo.moveChildren?.(source.rec.id, id);
            agents?.moveChildren(source.rec.id, id, endedAt);
          }
          return true;
        };
        // A child's cwd may be a worktree, while its workspace remains the root's workspace.
        const workspaceId = source.rec.parentId === null
          ? this.opts.workspaces.attachSession(id, folder, now, commit)
          : this.sessionTransaction(() => {
            const existing = source.rec.workspaceId && this.opts.workspaces.get(source.rec.workspaceId);
            if (!existing || existing.archived || !this.openRoot(source.rec.parentId!, existing.id)) return null;
            return commit(existing.id) ? existing.id : null;
          });
        if (!workspaceId) throw new Error('Self hand-off was cancelled or changed workspaces');
        rec.workspaceId = workspaceId;
        rec.parentId = source.rec.parentId;
        rec.runtime = targetRuntime;
        source.rec.runtime = sourceRuntime;
        source.selfHandoffTargetSessionId = id;
        this.markEnded(source, endedAt);
        moved = [...this.sessions.values()].filter(session => session.rec.parentId === source.rec.id);
        for (const session of moved) session.rec.parentId = id;
      } else if (child) {
        const run = agents!.get(child.run.id);
        if (startupFailed || run?.state !== 'starting' || run.sessionId !== null || run.parentId !== child.run.parentId) {
          throw new Error('Child failed or lost ownership during startup');
        }
        rec.workspaceId = run.workspaceId;
        this.sessionTransaction(() => {
          this.opts.repo.insert(rec);
          agents!.update(run.id, { sessionId: id, updatedAt: now });
          if (run.worktree && !run.worktreeReady) agents!.markWorktreeReady(run.id);
        });
      } else {
        rec.workspaceId = this.opts.workspaces.attachSession(id, folder, now);
        if (handoff) {
          // The workspace update is reentrant. Keep the target private until the source still owns the claim.
          this.safe('publish workspaces', this.opts.workspaceChanged);
          if (cancelled() || startupFailed) throw new Error('Hand-off target cancelled or failed before publication');
        } else if (cancelled()) {
          throw new Error('Session startup cancelled');
        }
      }
    } catch (error) {
      rt.gen++;
      this.retireMcpLease(rt);
      startupEvents = null;
      if (proc) {
        this.trackClose(rt, proc);
        if (child && agents?.get(child.run.id)?.worktree) await rt.closing;
        this.log(`create failed: ${message(error)}`);
      }
      if (!child) this.safe('remove failed create', () => this.opts.repo.remove(id));
      const cancellation = child && startupCancellation();
      if (cancellation) return cancellation;
      return proc ? { ok: false, error: 'spawn-failed' } : { ok: false, error: 'spawn-failed', detail: message(error) };
    }
    this.sessions.set(id, rt);
    if (handoff || child) {
      this.adopt(rt, gen, proc);
      // The target is committed. Source cancellation can no longer change its outcome.
      if (handoff) this.clearHandoff(handoff.claim);
    } else this.safe('publish workspaces', this.opts.workspaceChanged);
    const created = { ok: true, sessionId: id } as const;
    try {
      if (source) {
        this.cancelSpawns(spawn => spawn.parent === source);
        this.cancelReopenCheck(source);
        this.publish(source);
        if (!this.closed) this.safe('publish workspaces', this.opts.workspaceChanged);
      }
      for (const session of moved) {
        if (!this.closed && session.rec.endedAt === null) this.publish(session);
      }
      if (source && run) this.publishAgentRun(run.parentId, run.id);
      if (source?.rec.parentId === null) {
        for (const movedRun of this.listAgentRuns()) {
          if (movedRun.parentId === id) this.publishAgentRun(id, movedRun.id);
        }
      }
      for (const event of startupEvents) {
        if (this.closed || rt.gen !== gen) break;
        this.onEvent(rt, gen, event);
      }
      startupEvents = null;
      if (!handoff && !child) this.adopt(rt, gen, proc);
      if (!this.closed && rt.rec.endedAt === null) this.publish(rt);
    } finally {
      startupEvents = null;
      if (handoff) {
        if (source) this.reportHandoff(handoff.claim, created);
        else this.publishHandoffResult(handoff.claim, created);
      }
    }
    if (child) {
      try {
        const cancellation = rt.disabledDuringChildStart
          ? { ok: false, error: 'cli-not-found', detail: rt.disabledDuringChildStart } as const : startupCancellation();
        if (cancellation) {
          this.endChildStartup(rt, cancellation.error === 'cli-not-found' ? 'provider-disabled' : 'cancelled');
          return cancellation;
        }
        if (rt.rec.endedAt !== null) return { ok: false, error: 'ended' };
        if (rt.gen !== gen) throw new Error('Child exited before receiving its initial task');
        const endedCount = rt.endedCount;
        if (!this.write(rt, proc, child.run.task)) throw new Error('Child refused its initial task');
        this.recordPromptActivity(rt, child.run.task);
        if (rt.gen !== gen && rt.endedCount === endedCount) return { ok: false, error: 'spawn-failed' };
        this.publish(rt);
      } catch (error) {
        if (rt.rec.endedAt === null) {
          this.safe('end failed child', () => this.endChildStartup(rt, 'spawn-failed'));
          this.safe('notice', () => this.append(rt, { kind: 'notice', code: 'spawnFailed', detail: noticeDetail(null, message(error)) }));
        }
        return { ok: false, error: 'spawn-failed' };
      } finally {
        delete rt.startingChild;
        delete rt.disabledDuringChildStart;
      }
    }
    return created;
  }

  private endChildStartup(rt: Runtime, error: 'spawn-failed' | 'provider-disabled' | 'cancelled') {
    if (rt.rec.endedAt !== null) return;
    try {
      this.endRuntime(rt, error);
    } finally {
      if (rt.live) this.safe('close unprompted child', () => this.detach(rt));
    }
  }

  /** Claims the source before dispatch. Completion is delivered independently of the request reply. */
  handoff(sourceSessionId: string, provider: Provider, requestId = 0): CtlError | null {
    const rt = this.sessions.get(sourceSessionId);
    if (!rt) return 'unknown-session';
    if (rt.status === 'ended' || this.closed) return 'ended';
    const worktreeGuard = this.worktreeStartGuard(rt.rec);
    if (worktreeGuard) return worktreeGuard;
    if (this.disabledProviders.has(rt.rec.provider) || this.disabledProviders.has(provider)) return 'cli-not-found';
    if (rt.handoff || rt.startingChild) return 'busy';
    if (provider === rt.rec.provider) return 'invalid-input';
    const workspace = rt.rec.workspaceId && this.opts.workspaces.get(rt.rec.workspaceId);
    if (!workspace || workspace.archived) return 'unknown-workspace';
    const cwd = this.workingDirectory(rt.rec);
    const folder = cwd && existingWorkspacePath(cwd);
    const target = this.currentAgent(rt.rec)?.role.workingFolder === 'worktree' ? existingWorkspacePath(workspace.path) : folder;
    if (!folder || !target || target.key !== normalizeWorkspacePath(workspace.path)?.key) return 'invalid-cwd';
    const adapter = this.adapter(provider);
    if (!adapter) return 'cli-not-found';
    if (!adapter.capabilities.permissionModes.includes('ask')) return 'unsupported';

    const repo = this.opts.repo;
    if (!repo.handoffItems) return 'unsupported';
    let fallback: string;
    try {
      fallback = buildHandoffFallback(repo.handoffItems(sourceSessionId));
    } catch (error) {
      this.log(`hand-off transcript failed: ${message(error)}`);
      return 'spawn-failed';
    }
    if (this.closed || rt.rec.endedAt !== null) return 'ended';
    if (rt.handoff) return 'busy';
    const claim: Handoff = { sourceId: sourceSessionId, cwd: folder.path, targetCwd: target.path, source: rt,
      requestId, provider, fallback, summary: null, diff: undefined, abort: new AbortController() };
    rt.handoff = claim;
    // Once claimed, every downstream failure is a completion, even if a listener throws synchronously.
    try {
      this.publish(rt);
      if (this.isHandoffCurrent(claim)) {
        this.trackHandoffDiff(claim);
        if (claim.summary === null) this.captureHandoff(rt, claim);
      }
    } catch (error) {
      this.log(`hand-off dispatch failed: ${message(error)}`);
      if (this.isHandoffCurrent(claim)) {
        this.cancelHandoff(rt);
        this.publish(rt);
        this.reportHandoff(claim, { ok: false, error: 'spawn-failed' });
      }
    }
    return null;
  }

  handoffExternal(targetId: string, provider: Provider, requestId = 0): CtlError | ExternalSessionCtlError | null {
    if (this.closed) return 'ended';
    if (this.externalHandoffs.has(targetId)) return 'busy';
    const snapshot = this.opts.externalLookup?.(targetId);
    if (!snapshot) return 'unknown-session';
    if (snapshot.agentRunId) return 'session-owned-by-run';
    const cwd = localTranscriptCwd(snapshot.cwd);
    const folder = cwd && existingWorkspacePath(cwd);
    if (!folder) return 'invalid-cwd';
    const adapter = this.adapter(provider);
    if (!adapter) return 'cli-not-found';
    if (!adapter.capabilities.permissionModes.includes('ask')) return 'unsupported';
    if (this.closed) return 'ended';
    if (this.externalHandoffs.has(targetId)) return 'busy';

    const claim: Handoff = { sourceId: targetId, cwd: folder.path, requestId, provider,
      fallback: '', summary: null, diff: undefined, abort: new AbortController() };
    this.externalHandoffs.set(targetId, claim);
    this.trackHandoffDiff(claim, snapshot);
    return null;
  }

  private isHandoffCurrent(claim: Handoff): boolean {
    const rt = claim.source;
    return !this.closed && (rt
      ? rt.handoff === claim && rt.status !== 'ended'
      : this.externalHandoffs.get(claim.sourceId) === claim);
  }

  private clearHandoff(claim: Handoff) {
    if (claim.source) {
      claim.source.handoff = null;
      claim.source.selfHandoffInFlight = false;
    } else this.externalHandoffs.delete(claim.sourceId);
  }

  private trackHandoffDiff(claim: Handoff, snapshot?: ExternalSessionSnapshot) {
    const reading = this.readHandoffDiff(claim, snapshot);
    this.handoffDiffs.add(reading);
    void reading.then(() => this.handoffDiffs.delete(reading));
  }

  private captureHandoff(rt: Runtime, claim: Handoff) {
    const proc = rt.proc;
    if (!proc?.handoffCapture || !rt.live || rt.status !== 'idle' || rt.turns || rt.captureStop ||
        rt.pending.length || rt.outbox.length || rt.controls.length ||
        (rt.confirmed.permissionMode !== 'ask' && proc.handoffCapture !== 'any') ||
        rt.inFlight.model || rt.inFlight.effort || rt.inFlight.permissionMode || rt.closing) {
      this.settleCapture(rt);
      return;
    }
    const gen = rt.gen;
    const events: AdapterEvent[] = [];
    const turn: HandoffTurn = {
      text: null, events, timer: setTimeout(() => { void this.stopCapture(rt, turn); }, HANDOFF_CAPTURE_MS),
    };
    rt.handoffTurn = turn;
    let accepted = false;
    try {
      accepted = this.write(rt, proc, HANDOFF_PROMPT, { handoff: true });
      if (accepted && rt.gen === gen && this.isHandoffCurrent(claim)) this.safe('touch', () => this.touch(rt));
    } catch (error) {
      this.log(`hand-off prompt failed: ${message(error)}`);
    } finally {
      turn.events = null;
      if (!accepted && rt.handoffTurn === turn) this.finishCapture(rt);
      for (const event of events) this.onEvent(rt, gen, event);
      if (this.isHandoffCurrent(claim)) this.publish(rt);
    }
  }

  private finishCapture(rt: Runtime, text?: string) {
    if (rt.handoffTurn) clearTimeout(rt.handoffTurn.timer);
    rt.handoffTurn = null;
    if (!rt.captureStop) this.settleCapture(rt, text);
  }

  private settleCapture(rt: Runtime, text?: string) {
    const claim = rt.handoff;
    if (!claim || claim.droppedPrompts || claim.summary !== null) return;
    claim.summary = text?.trim() || claim.fallback;
    if (claim.diff !== undefined) queueMicrotask(() => { void this.completeHandoff(claim); });
  }

  private async readHandoffDiff(claim: Handoff, snapshot?: ExternalSessionSnapshot) {
    // Defer work and settlement until the hub has replied.
    await Promise.resolve();
    if (!this.isHandoffCurrent(claim)) return;
    const droppedPrompts = claim.droppedPrompts;
    if (snapshot || droppedPrompts) {
      try {
        if (snapshot) claim.summary = buildExternalHandoffFallback(snapshot.lines, snapshot.diffs);
        else if (droppedPrompts) {
          const failure = this.validateSelfHandoff(claim);
          if (!this.isHandoffCurrent(claim)) return;
          if (failure) {
            this.clearHandoff(claim);
            this.publishHandoffResult(claim, failure);
            return;
          }
        }
      } catch (error) {
        this.log(`hand-off transcript failed: ${message(error)}`);
        if (this.isHandoffCurrent(claim)) {
          this.clearHandoff(claim);
          this.publishHandoffResult(claim, { ok: false, error: 'spawn-failed' });
        }
        return;
      }
    }
    let diff: string | null;
    try {
      const { signal } = claim.abort;
      diff = this.opts.readDiff
        ? await this.readInjectedDiff(claim.cwd, signal, this.opts.readDiff)
        : await readWorkspaceDiffSummary(claim.cwd, { signal, rejectOnAbort: !!droppedPrompts });
    } catch (error) {
      if (droppedPrompts && error instanceof Error && error.name === 'AbortError') {
        if (this.isHandoffCurrent(claim)) {
          this.clearHandoff(claim);
          this.publishHandoffResult(claim, { ok: false, error: 'spawn-failed' });
        }
        return;
      }
      diff = null;
    }
    if (!this.isHandoffCurrent(claim)) return;
    claim.diff = diff;
    if (claim.summary !== null || droppedPrompts) void this.completeHandoff(claim);
  }

  private async readInjectedDiff(cwd: string, parentSignal: AbortSignal, read: NonNullable<SessionManagerOptions['readDiff']>) {
    parentSignal.throwIfAborted();
    const timeout = new AbortController();
    const signal = AbortSignal.any([parentSignal, timeout.signal]);
    let abort!: () => void;
    const cancelled = new Promise<null>(resolve => { abort = () => resolve(null); });
    signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => timeout.abort(), GIT_DIFF_TIMEOUT_MS);
    try {
      const diff = await Promise.race([cancelled, read(cwd, signal)]);
      parentSignal.throwIfAborted();
      return diff;
    }
    finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
  }

  private async completeHandoff(claim: Handoff) {
    if (!this.isHandoffCurrent(claim) || claim.diff === undefined) return;
    let result: CreateResult;
    try {
      const source = claim.droppedPrompts ? claim.source?.rec : undefined;
      const summary = claim.droppedPrompts ? this.selfHandoffSummary(claim, claim.droppedPrompts, claim.diff) : claim.summary;
      if (summary === null) return;
      const start = this.startNew({
        provider: claim.provider, cwd: claim.targetCwd ?? claim.cwd, model: source?.model ?? null, effort: source?.effort ?? null,
        permissionMode: source?.permissionMode ?? 'ask',
      }, {
        claim, text: appendHandoffDiff(summary, claim.diff),
      });
      this.handoffStarts.add(start);
      try { result = await start; }
      finally { this.handoffStarts.delete(start); }
    } catch (error) {
      this.log(`hand-off target failed: ${message(error)}`);
      result = { ok: false, error: 'spawn-failed' };
    }
    if (result.ok || !this.isHandoffCurrent(claim)) return;
    this.clearHandoff(claim);
    this.publishHandoffResult(claim, result);
  }

  private publishHandoffResult(claim: Handoff, result: CreateResult) {
    try {
      if (claim.source) {
        if (!result.ok && claim.droppedPrompts) {
          this.settleStoppedAgent(claim.source, this.agentStartFailure(
            result.error, this.currentAgent(claim.source.rec), this.disabledProviders.has(claim.provider),
          ));
        }
        this.publish(claim.source);
      }
    }
    finally { this.reportHandoff(claim, result); }
  }

  private cancelHandoff(rt: Runtime): Handoff | null {
    const claim = rt.handoff;
    if (!claim) return null;
    this.clearHandoff(claim);
    this.finishCapture(rt);
    claim.abort.abort();
    return claim;
  }

  private reportHandoff(claim: Handoff, result: CreateResult) {
    const base = { type: 'handoffDone', requestId: claim.requestId, sourceSessionId: claim.sourceId } as const;
    // Reentrant end/close during acceptance must yield to the hub's ctlReply.
    queueMicrotask(() => {
      this.safe('hand-off completion', () => this.opts.handoffDone?.(result.ok
        ? { ...base, targetSessionId: result.sessionId, error: null }
        : { ...base, targetSessionId: null, error: result.error, ...(result.error === 'cli-not-found' && { detail: result.detail }) }));
    });
  }

  resumeExternal(targetId: string, confirm?: boolean): Promise<ExternalResumeResult> {
    if (this.closed) return Promise.resolve({ ok: false, error: 'spawn-failed' });
    const confirmed = confirm === true;
    const existing = this.externalResumes.get(targetId);
    if (existing) {
      if (existing.confirmed === confirmed) return existing.pending;
      if (!confirmed) return Promise.resolve({ ok: false, error: 'busy' });
      return existing.pending.then(() => this.resumeExternal(targetId, true));
    }
    const abort = new AbortController();
    const pending = Promise.resolve()
      .then(() => this.performExternalResume(targetId, confirmed, abort.signal))
      .finally(() => this.externalResumes.delete(targetId));
    this.externalResumes.set(targetId, { confirmed, abort, pending });
    return pending;
  }

  private async performExternalResume(targetId: string, confirmed: boolean, signal: AbortSignal): Promise<ExternalResumeResult> {
    if (this.closed) return { ok: false, error: 'spawn-failed' };
    const { repo, externalLookup } = this.opts;
    const initial = externalLookup?.(targetId);
    if (!initial) return { ok: false, error: 'unknown-session' };
    if (initial.agentRunId) return { ok: false, error: 'session-owned-by-run' };
    if (!repo.findByNativeId) return { ok: false, error: 'unsupported' };
    if (this.closed) return { ok: false, error: 'spawn-failed' };
    const { provider, nativeId, liveness, mtime } = initial;
    if (signal.aborted || this.disabledProviders.has(provider)) return { ok: false, error: 'cli-not-found', detail: provider };
    const existing = repo.findByNativeId(provider, nativeId);
    if (existing?.endedAt === null) return this.reuseOpenExternal(existing);
    if (liveness === 'live') return { ok: false, error: 'busy' };
    if (provider === 'claude' && !CLAUDE_NATIVE_ID.test(nativeId)) return { ok: false, error: 'unsupported' };
    if (!localTranscriptCwd(initial.cwd)) return { ok: false, error: 'invalid-cwd' };

    const foreign = await this.checkForeignProcess(nativeId, signal);
    if (this.closed) return { ok: false, error: 'spawn-failed' };
    if (signal.aborted || this.disabledProviders.has(provider)) return { ok: false, error: 'cli-not-found', detail: provider };
    const snapshot = externalLookup?.(targetId);
    if (!snapshot || snapshot.provider !== provider || snapshot.nativeId !== nativeId) {
      return { ok: false, error: 'unknown-session' };
    }
    if (snapshot.agentRunId) return { ok: false, error: 'session-owned-by-run' };
    if (this.closed) return { ok: false, error: 'spawn-failed' };
    // A controlled row can have acquired the native id during the process check.
    const record = repo.findByNativeId(provider, nativeId);
    if (record?.endedAt === null) return this.reuseOpenExternal(record);
    const error = resumeLivenessError({ liveness, mtime }, snapshot, foreign, confirmed);
    if (error) return { ok: false, error };
    const cwd = localTranscriptCwd(snapshot.cwd);
    const folder = cwd && existingWorkspacePath(cwd);
    if (!folder) return { ok: false, error: 'invalid-cwd' };
    const adapter = this.adapter(provider);
    if (!adapter) return { ok: false, error: 'cli-not-found', detail: provider };
    if (!adapter.capabilities.permissionModes.includes('ask')) {
      return { ok: false, error: 'unsupported' };
    }
    if (this.closed) return { ok: false, error: 'spawn-failed' };

    const now = this.now();
    if (record?.parentId != null) return this.reopen(record.workspaceId ?? '', record.id, true);
    if (record) {
      const rt = this.reopenedRuntime(record);
      const runtime: SessionRuntimeData = {
        ...(record.runtime ?? this.runtimeData(rt)), external: true, reopenPending: undefined, reopenEndedAt: undefined,
      };
      const workspaceId = this.opts.workspaces.attachSession(record.id, folder, now, id =>
        repo.reopen(id, record.id, now, { cwd: folder.path, runtime }));
      if (!workspaceId) return { ok: false, error: 'unknown-session' };
      return this.completeReopen(rt, {
        ...record, workspaceId, cwd: folder.path, runtime, updatedAt: now, endedAt: null,
      }, true);
    }

    const id = randomUUID();
    const rec: SessionRecord = {
      id, provider, nativeId, cwd: folder.path, model: null, effort: null, permissionMode: 'ask', parentId: null,
      title: clip(snapshot.title, TITLE_LEN) || defaultTitle(folder.path), createdAt: now, updatedAt: now,
      endedAt: null, workspaceId: null, handoffSourceSessionId: null,
    };
    const rt = this.runtime(rec, 'idle');
    rt.capabilities = copyCapabilities(adapter.capabilities);
    rt.efforts = [...adapter.efforts];
    rec.runtime = { ...this.runtimeData(rt), external: true };
    const seed = snapshot.lines.filter(line => line.kind === 'user' || line.kind === 'ai').slice(-CHAT_PAGE)
      .map((line, seq): ChatItem => ({
        seq, ts: line.ts, kind: line.kind === 'user' ? 'user' : 'assistant', ...capped(line.text),
      }));
    repo.insert(rec, seed);
    try {
      rec.workspaceId = this.opts.workspaces.attachSession(id, folder, now);
    } catch (error) {
      this.safe('remove failed external import', () => repo.remove(id));
      throw error;
    }
    rt.lastSeq = seed.length - 1;
    this.sessions.set(id, rt);
    this.safe('publish workspaces', this.opts.workspaceChanged);
    if (!this.closed && rt.rec.endedAt === null) this.publish(rt);
    return { ok: true, sessionId: id };
  }

  private reuseOpenExternal(record: SessionRecord): CreateResult {
    if (record.handoffSourceSessionId !== null && !this.sessions.has(record.id)) {
      return { ok: false, error: 'busy' };
    }
    return { ok: true, sessionId: record.id };
  }

  history(workspaceId: string, query: string): WorkspaceHistoryEntry[] {
    const { repo, workspaces, externalList } = this.opts;
    const history = repo.history(workspaceId, query);
    for (const entry of history) {
      if (!entry.parentId) continue;
      const rec = repo.get(entry.sessionId);
      const disposition = rec?.agentId ? this.opts.agents?.get(rec.agentId)?.worktreeDisposition : undefined;
      if (disposition?.state === 'merged' || disposition?.state === 'discarded') entry.resumeUnavailableReason = 'worktree-resolved';
      if (entry.canResume) entry.canResume = !!rec && this.childReopenError(rec) === null;
    }
    if (!externalList || !repo.findByNativeId) return history;
    const workspace = workspaces.get(workspaceId);
    const folder = workspace && normalizeWorkspacePath(workspace.path);
    if (!folder || workspace.archived) return history;

    const needle = query.trim().toLowerCase();
    for (const snapshot of externalList(folder.key)) {
      const { targetId, provider, nativeId, cwd, title, firstUserText, mtime, liveness } = snapshot;
      const localCwd = localTranscriptCwd(cwd);
      if (!localCwd || normalizeWorkspacePath(localCwd)?.key !== folder.key ||
          (!title.toLowerCase().includes(needle) && !firstUserText?.toLowerCase().includes(needle)) ||
          repo.findByNativeId(provider, nativeId)) continue;
      history.push({
        sessionId: targetId, targetId, source: 'external', provider, title, endedAt: mtime, liveness,
        firstUserText: firstUserText?.slice(0, 160).replace(/[\uD800-\uDBFF]$/, '') ?? null,
        canResume: liveness !== 'live' && (provider !== 'claude' || CLAUDE_NATIVE_ID.test(nativeId)),
      });
    }
    return history.sort((a, b) => b.endedAt - a.endedAt || (a.sessionId < b.sessionId ? -1 : Number(a.sessionId !== b.sessionId)));
  }

  reopen(workspaceId: string, sessionId: string, livenessChecked = false): CreateResult {
    if (this.closed) return { ok: false, error: 'spawn-failed' };
    const workspace = this.opts.workspaces.get(workspaceId);
    if (!workspace || workspace.archived) return { ok: false, error: 'unknown-workspace' };
    const rec = this.opts.repo.get(sessionId);
    if (!rec || rec.workspaceId !== workspaceId) return { ok: false, error: 'unknown-session' };
    if (rec.nativeId === '' || !Object.hasOwn(PROVIDER_CAPABILITIES, rec.provider)) return { ok: false, error: 'unsupported' };
    const recovery = this.childReopenError(rec);
    if (recovery) return recovery;

    const endedAt = rec.endedAt;
    const rt = this.reopenedRuntime(rec);
    if (endedAt !== null) {
      const now = this.now();
      const runtime: SessionRuntimeData = {
        ...(rec.runtime ?? this.runtimeData(rt)),
        reopenPending: livenessChecked ? undefined : true, reopenEndedAt: livenessChecked ? undefined : endedAt,
      };
      const reopened = this.sessionTransaction(() => {
        if (!this.opts.repo.reopen(workspaceId, sessionId, now, { cwd: rec.cwd, runtime })) return false;
        this.updateAgent(rt, 'idle', null, undefined, now);
        return true;
      });
      if (!reopened) return { ok: false, error: 'unknown-session' };
      rec.runtime = runtime;
      rec.endedAt = null;
      rec.updatedAt = now;
    }
    return this.completeReopen(rt, rec, endedAt !== null);
  }

  private childRecoveryError(rec: SessionRecord): Extract<CreateResult, { ok: false }> | null {
    if (rec.parentId === null) return null;
    const guard = this.worktreeStartGuard(rec);
    if (guard) return { ok: false, error: guard };
    if (!this.openRoot(rec.parentId, rec.workspaceId)) return { ok: false, error: 'unknown-session', detail: 'parent-unavailable' };
    const run = this.currentAgent(rec);
    if (rec.agentId && !run) return { ok: false, error: 'unknown-session', detail: 'agent-session-unavailable' };
    const cwd = this.workingDirectory(rec);
    if (run?.worktree) {
      try {
        if (!cwd || path.relative(run.worktree.cwd, cwd) || path.relative(cwd, realpathSync(cwd))) return { ok: false, error: 'invalid-cwd' };
      } catch { return { ok: false, error: 'invalid-cwd' }; }
    }
    if (!cwd || !existingWorkspacePath(cwd)) return { ok: false, error: 'invalid-cwd' };
    return null;
  }

  private childReopenError(rec: SessionRecord): Extract<CreateResult, { ok: false }> | null {
    const recovery = this.childRecoveryError(rec);
    if (recovery) return recovery;
    if (rec.parentId !== null && !this.hasChildConversation(this.sessions.get(rec.id) ?? this.runtime(rec, 'idle'))) {
      return { ok: false, error: 'unsupported' };
    }
    return null;
  }

  private reopenedRuntime(rec: SessionRecord): Runtime {
    // Reuse the existing runtime so the lazy start still waits for its previous child to close.
    const existing = this.sessions.get(rec.id);
    if (existing) return existing;
    const rt = this.runtime(rec, 'idle');
    rt.lastSeq = this.opts.repo.lastSeq(rec.id);
    return rt;
  }

  private completeReopen(rt: Runtime, rec: SessionRecord, ended: boolean): CreateResult {
    this.safe('activate reopened session', () => this.activateReopened(rt, rec, ended));
    return { ok: true, sessionId: rec.id };
  }

  private activateReopened(rt: Runtime, rec: SessionRecord, ended: boolean) {
    const sessionId = rec.id;
    if (!ended && this.sessions.has(sessionId) && rt.status !== 'ended') return;
    rt.rec = rec;
    rt.status = 'idle';
    delete rt.selfHandoffTargetSessionId;
    this.sessions.set(sessionId, rt);
    if (ended) {
      const workspaceId = rec.workspaceId;
      if (workspaceId) this.safe('touch workspace', () => this.opts.workspaces.touch(workspaceId, rec.updatedAt));
      this.safe('publish workspaces', this.opts.workspaceChanged);
    }
    this.publish(rt);
  }

  private async checkForeignProcess(nativeId: string, signal: AbortSignal): Promise<boolean | null> {
    try {
      return await (this.opts.checkForeignProcess?.(nativeId, signal) ?? hasForeignSessionProcess(nativeId, { signal }));
    } catch { return null; }
  }

  private beforeReopenedStart(rt: Runtime, confirmed: boolean, run: () => CtlError | null,
    requestSignal?: AbortSignal): SessionCommandResult {
    if (requestSignal?.aborted) return 'ended';
    if (rt.status === 'ended' || this.closed || rt.live || !rt.rec.runtime?.reopenPending) return run();
    if (this.reopenChecks.has(rt) || rt.handoff) return 'busy';
    if (!this.workingDirectory(rt.rec)) return 'invalid-cwd';
    const { rec } = rt;
    const { provider, nativeId } = rec;
    const abort = new AbortController();
    const signal = requestSignal ? AbortSignal.any([abort.signal, requestSignal]) : abort.signal;
    const cancelled = (): CtlFailure | null => {
      if (this.closed) return { error: 'spawn-failed' };
      if (requestSignal?.aborted) return { error: 'ended' };
      if (abort.signal.aborted) return abort.signal.reason as CtlFailure;
      if (rt.rec !== rec) return { error: 'ended' };
      return null;
    };
    const lookup = () => {
      const snapshot = this.opts.externalLookup?.(`${provider}:${nativeId}`);
      if (snapshot?.provider !== provider || snapshot.nativeId !== nativeId) return null;
      const { liveness, mtime } = snapshot;
      const endedAt = rec.runtime?.reopenEndedAt;
      // A file written before we ended the session is not a sign of a second process.
      // Keep its mtime for race detection and honor Claude's independent live PID signal.
      const priorWrite = !snapshot.activityUnknown && endedAt !== undefined && mtime <= endedAt &&
        !(provider === 'claude' && liveness === 'live');
      return { liveness: priorWrite ? 'stopped' as const : liveness, mtime };
    };
    const work = Promise.resolve().then(async (): Promise<CtlFailure | null> => {
      await rt.closing;
      const before = cancelled();
      if (before) return before;
      const initial = lookup();
      const afterLookup = cancelled();
      if (afterLookup) return afterLookup;
      if (initial?.liveness === 'live') return RUNNING_ELSEWHERE;
      const foreign = await this.checkForeignProcess(nativeId, signal);
      const after = cancelled();
      if (after) return after;
      const current = lookup();
      const afterRefresh = cancelled();
      if (afterRefresh) return afterRefresh;
      const error = resumeLivenessError(initial, current, foreign, confirmed);
      if (error) return error === 'busy' ? RUNNING_ELSEWHERE : { error };
      const result = run();
      const afterStart = cancelled();
      if (afterStart) return afterStart;
      if (rt.live && rec.runtime?.reopenPending) {
        delete rec.runtime.reopenPending;
        delete rec.runtime.reopenEndedAt;
        this.saveRuntime(rt);
      }
      return result ? { error: result } : null;
    });
    let onAbort: (() => void) | undefined;
    const result = requestSignal ? Promise.race([work, new Promise<CtlFailure>(resolve => {
      onAbort = () => resolve(cancelled() ?? { error: 'ended' });
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    })]) : work;
    const pending = result.finally(() => {
      if (onAbort) signal.removeEventListener('abort', onAbort);
      if (this.reopenChecks.get(rt)?.abort === abort) this.reopenChecks.delete(rt);
    });
    this.reopenChecks.set(rt, { abort, pending });
    return pending;
  }

  private workingDirectory(rec: SessionRecord): string | null {
    // External hand-off targets keep the provider-qualified reader ID as their source.
    const fromTranscript = rec.runtime?.external || rec.handoffSourceSessionId?.includes(':');
    return fromTranscript ? localTranscriptCwd(rec.cwd) : rec.cwd;
  }

  private worktreeStartGuard(rec: SessionRecord): 'busy' | 'unsupported' | null {
    if (rec.agentId && this.resolvingWorktrees.has(rec.agentId)) return 'busy';
    const run = this.currentAgent(rec);
    return run?.worktreeDisposition || run?.worktreeInvalid ? 'unsupported' : null;
  }

  send(sessionId: string, text: string, confirm = false): SessionCommandResult {
    const rt = this.sessions.get(sessionId);
    if (!rt) return 'unknown-session';
    if (rt.status !== 'ended') {
      const guard = this.worktreeStartGuard(rt.rec);
      if (guard) return guard;
    }
    if (this.disabledProviders.has(rt.rec.provider)) return 'cli-not-found';
    if (rt.startingChild || rt.agentWriteEvents) return 'busy';
    return this.beforeReopenedStart(rt, confirm, () => this.sendPrompt(rt, text));
  }

  private sendPrompt(rt: Runtime, text: string, queued = false, guard?: () => CtlError | null): CtlError | null {
    if (rt.status === 'ended') return 'ended';
    if (this.closed) return 'spawn-failed';
    return this.withChildSlot(rt, () => guard?.() ?? this.deliverPrompt(rt, text, queued), queued);
  }

  private deliverPrompt(rt: Runtime, text: string, queued: boolean): CtlError | null {
    if (rt.handoff) {
      if (!queued) return 'busy';
      if (this.keepSelfHandoffPrompt(rt, text)) return null;
    }
    if (rt.resuming || (rt.live && !rt.proc)) rt.resumeForPrompt = true;
    if (rt.controls.length || this.awaitingIdleSet(rt)) {
      rt.controls.push({ text });
      this.agentState(rt, rt.pending.length ? 'waiting' : 'running', null, null);
      this.publish(rt);
      return null;
    }
    // While a turn runs the message is still written: the CLI queues it.
    if (!rt.live) {
      const error = this.resume(rt, true);
      if (error) {
        this.publish(rt);
        return error;
      }
    }
    const endedCount = rt.endedCount;
    try {
      if (this.keepSelfHandoffPrompt(rt, text)) return null;
      let proc = rt.proc;
      const writeGen = rt.gen;
      if (proc && !this.write(rt, proc, text)) {
        if (this.keepSelfHandoffPrompt(rt, text)) return null;
        // A callback may have cancelled the recovery and reopened the source before send() returned.
        if (this.closed || rt.rec.endedAt !== null || rt.gen !== writeGen) return 'spawn-failed';
        // The process exited but its exit event is still pending: replace it, the prompt waits in the outbox.
        // A failure records nothing: the client keeps the text for a retry (as when the first resume fails).
        this.detach(rt);
        const detachedGen = rt.gen;
        const error = this.resume(rt, true);
        if (error) {
          if (!this.closed && rt.gen === detachedGen && rt.rec.endedAt === null) rt.status = 'error';
          return error;
        }
        if (this.keepSelfHandoffPrompt(rt, text)) return null;
        proc = rt.proc;
        if (proc && !this.write(rt, proc, text)) {
          if (this.keepSelfHandoffPrompt(rt, text)) return null;
          // The replacement is gone as well.
          if (rt.proc === proc) {
            this.settleStoppedAgent(rt, 'turn-failed');
            this.detach(rt);
            rt.status = 'error';
          }
          return 'spawn-failed';
        }
      }
      // A synchronous exit inside send owns the final status. Its accepted prompt was already recorded.
      if (rt.live && rt.proc === proc && (!rt.rec.agentId || endedCount === rt.endedCount)) {
        if (rt.status !== 'waiting') rt.status = 'running';
        if (!proc) {
          rt.outbox.push(text);
          this.agentState(rt, 'running', null, null);
        }
      }
      this.recordPromptActivity(rt, text);
    } finally {
      this.publish(rt);
    }
    return null;
  }

  private recordPromptActivity(rt: Runtime, text: string) {
    if (!rt.titled) {
      const title = clip(text.trim().replace(/\s+/g, ' '), TITLE_LEN);
      if (title) {
        rt.titled = true;
        rt.rec.title = title;
        this.safe('title', () => this.opts.repo.update(rt.rec.id, { title }));
      }
    }
    this.safe('touch', () => this.touch(rt));
  }

  /** Writes a prompt to the CLI; on success counts the turn and records the user item. */
  private write(rt: Runtime, proc: ProviderSession, text: string, { staged = false, handoff = false } = {}): boolean {
    const gen = rt.gen;
    const agentWrite = !!rt.rec.agentId && !staged && !handoff;
    const events: AdapterEvent[] = [];
    if (agentWrite) rt.agentWriteEvents = events;
    const flush = () => {
      delete rt.agentWriteEvents;
      for (const event of events) this.onEvent(rt, gen, event);
    };
    let accepted: boolean;
    try {
      accepted = handoff ? proc.send(text, { handoff: true }) : proc.send(text);
    } catch (error) {
      if (agentWrite) flush();
      if (rt.selfHandoffInFlight) return false;
      throw error;
    }
    if (!accepted) {
      if (agentWrite) flush();
      return false;
    }
    if (rt.gen === gen) {
      rt.turns++;
      rt.sentCount++;
      rt.conversation = true;
      if (handoff) rt.status = 'running';
      if (agentWrite) {
        rt.status = rt.pending.length ? 'waiting' : 'running';
        this.agentState(rt, rt.status, null, null);
      }
    } else if (!rt.live) {
      rt.conversation = null; // the delivered item below is authoritative on the next resume
    }
    const item = { kind: 'user', ...capped(text), ...(handoff && { handoffCapture: true as const }) } as const;
    if (staged) this.append(rt, item, false);
    else this.safe('user item', () => this.append(rt, item));
    if (agentWrite) flush();
    return true;
  }

  /** Runs an operation whose failure must not break the state machine (it is logged). */
  private safe(what: string, fn: () => void) {
    try { fn(); } catch (error) { this.log(`${what} failed: ${message(error)}`); }
  }

  /** Answers a pending approval. An unknown or already answered id is ignored (null). */
  approve(sessionId: string, approvalId: string, answer: ApprovalAnswer): CtlError | null {
    const rt = this.sessions.get(sessionId);
    if (!rt) return 'unknown-session';
    if (rt.status === 'ended' || this.closed) return 'ended';
    const p = rt.pending.find(x => x.id === approvalId);
    // The CLI withdrew it: refused, nothing is written. Other unknown or answered ids are ignored.
    if (!p) return rt.cancelled.has(approvalId) ? 'invalid-input' : null;
    if (p.kind === 'spawn') return this.approveSpawn(rt, p, answer);
    if (answer.decision === 'allowSession' && !rt.capabilities.allowSession) return 'unsupported';
    if (answer.decision === 'answer' && p.kind !== 'question') return 'invalid-input';
    // Codex keeps the request open when any single-choice answer is missing or invalid.
    if (answer.decision === 'answer' && rt.rec.provider === 'codex' && p.questions?.some(question => {
      const label = Object.hasOwn(answer.answers, question.id) ? answer.answers[question.id] : undefined;
      return typeof label !== 'string' || (!question.allowOther && !question.options.some(option => option.label === label));
    })) return 'invalid-input';
    // A question is answered or denied; a bare allow would send no answers.
    if ((answer.decision === 'allow' || answer.decision === 'allowSession') && p.kind === 'question') return 'invalid-input';
    // Without session suggestions the adapter answers allowSession as a plain allow: record what was sent.
    const effective: ApprovalAnswer = answer.decision === 'allowSession' && !p.canAllowSession ? { ...answer, decision: 'allow' } : answer;
    // Claim the request first. A synchronous exit or cancellation during respond must not record it again.
    const gen = rt.gen;
    const endedCount = rt.endedCount;
    rt.pending = rt.pending.filter(x => x !== p);
    let ok: boolean;
    try {
      ok = rt.proc?.respond(p.id, effective) ?? false;
    } catch (error) {
      if (rt.gen === gen && rt.endedCount === endedCount && !rt.pending.some(x => x.id === p.id)) rt.pending.push(p);
      throw error;
    }
    if (!rt.pending.some(approval => approval.kind !== 'spawn') && rt.status === 'waiting') {
      rt.status = 'running';
      this.agentState(rt, 'running');
    }
    try {
      // false: the CLI no longer waits for it (answered elsewhere or dropped); it cannot be answered any more.
      this.safe('approval item', () => this.append(rt, {
        kind: 'approval', approvalId: p.id, tool: p.tool, summary: p.summary, decision: ok ? effective.decision : 'cancelled',
      }));
    } finally {
      this.publish(rt);
    }
    return null;
  }

  /**
   * Forwarded only while a turn runs; otherwise a no-op (an interrupt mark would leak into the next turn).
   * During a deferred start (no process yet) the start is cancelled and the queued messages are dropped.
   * A rejected interrupt is only logged; `interruptConfirmed` reports it.
   */
  interrupt(sessionId: string): CtlError | null {
    const r = this.startInterrupt(sessionId);
    if ('error' in r) return r.error;
    void r.wait.then(f => { if (f) this.log(`interrupt failed: ${f.detail ?? ''}`); });
    return null;
  }

  /** Like `interrupt`, resolving once the CLI answered: null = done (or nothing to do), else the failure. */
  async interruptConfirmed(sessionId: string): Promise<CtlFailure | null> {
    const r = this.startInterrupt(sessionId);
    return 'error' in r ? { error: r.error } : r.wait;
  }

  private startInterrupt(sessionId: string): { error: CtlError } | { wait: Promise<CtlFailure | null> } {
    const rt = this.sessions.get(sessionId);
    if (!rt) return { error: 'unknown-session' };
    if (rt.status === 'ended' || this.closed) return { error: 'ended' };
    this.cancelSpawns(spawn => spawn.parent === rt);
    if (rt.rec.agentId && rt.selfHandoffInFlight) {
      const claim = this.cancelHandoff(rt);
      this.settleStoppedAgent(rt, 'interrupted');
      this.publish(rt);
      if (claim) this.reportHandoff(claim, { ok: false, error: 'ended' });
      return { wait: Promise.resolve(null) };
    }
    if (rt.captureStop) return { wait: rt.captureStop };
    if (rt.handoffTurn) return { wait: this.stopCapture(rt, rt.handoffTurn) };
    this.settleCapture(rt);
    if (rt.controls.some(c => 'text' in c)) {
      const prompts = rt.controls.filter(c => 'text' in c);
      rt.controls = rt.controls.filter(c => !('text' in c));
      for (const { text } of prompts) this.undelivered(rt, text);
      if (!rt.turns && !rt.outbox.length) this.settleStoppedAgent(rt, 'interrupted');
      this.publish(rt);
    }
    if (rt.status !== 'running' && rt.status !== 'waiting') return { wait: Promise.resolve(null) };
    if (rt.proc) {
      const gen = rt.gen;
      // Nothing changes before the CLI answered: a failed interrupt leaves every written prompt running.
      const snap: InterruptSnap = { queued: rt.turns, sent: rt.sentCount, ended: rt.endedCount, aborted: rt.abortedCount };
      let p: Promise<void>;
      try { p = rt.proc.interrupt(); } catch (error) { p = Promise.reject(error); }
      return {
        wait: p.then(() => {
          // Codex and agy account for every stopped prompt before resolving the interrupt.
          if (rt.rec.provider === 'claude') this.interrupted(rt, gen, snap);
          return null;
        }, (error: unknown) => {
          // The process is gone (or replaced): its turn ended with it, nothing is left to interrupt.
          if (rt.gen !== gen || this.closed || rt.status === 'ended') return null;
          return { detail: message(error) };
        }),
      };
    }
    if (rt.live) {
      try {
        this.settleStoppedAgent(rt, 'interrupted');
        this.detach(rt);
        rt.status = 'idle';
      } finally {
        this.publish(rt);
      }
    }
    return { wait: Promise.resolve(null) };
  }

  private stopCapture(rt: Runtime, turn: HandoffTurn): Promise<CtlFailure | null> {
    if (rt.captureStop) return rt.captureStop;
    const proc = rt.proc;
    if (this.closed || rt.handoffTurn !== turn || !proc) return Promise.resolve(null);
    if (turn.events) return Promise.resolve().then(() => this.stopCapture(rt, turn));

    let resolve!: (failure: CtlFailure | null) => void;
    const promise = new Promise<CtlFailure | null>(done => { resolve = done; });
    rt.captureStop = promise;
    clearTimeout(turn.timer);
    const gen = rt.gen;
    const finish = (failure: CtlFailure | null) => {
      const current = rt.gen === gen && !this.closed && rt.status !== 'ended';
      try {
        if (current && rt.handoffTurn === turn) {
          // A refused stop (or a missing terminal event) leaves the capture process unsafe to reuse.
          rt.status = 'idle';
          this.safe('close interrupted capture', () => this.detach(rt));
          if (!this.closed && rt.rec.endedAt === null) this.publish(rt);
        }
      } finally {
        rt.captureStop = null;
        this.settleCapture(rt);
        resolve(current ? failure : null);
      }
    };
    try {
      void proc.interrupt().then(() => finish(null), error => finish({ detail: message(error) }));
    } catch (error) {
      finish({ detail: message(error) });
    }
    return promise;
  }

  /**
   * The CLI answered an interrupt: it aborted the running prompt (whose `result` follows the answer, or was
   * already read with it in one chunk) and dropped the prompts queued behind it. Prompts written after the
   * request are queued anew and still count.
   */
  private interrupted(rt: Runtime, gen: number, snap: InterruptSnap) {
    if (rt.gen !== gen || this.closed || rt.status === 'ended') return;
    const ended = rt.endedCount - snap.ended;
    // An earlier confirmed interrupt still waits for its aborted `result`: the CLI had nothing to abort.
    const stale = rt.abortExpected !== null && rt.abortExpected === rt.endedCount;
    const active = !stale && rt.abortedCount === snap.aborted && snap.queued - ended > 0 ? 1 : 0;
    rt.abortExpected = active ? rt.endedCount : null;
    const left = Math.min(rt.turns, rt.sentCount - snap.sent + active);
    if (left === rt.turns) return;
    rt.turns = left;
    if (left === 0 && rt.status === 'running') {
      rt.status = 'idle';
      this.settleStoppedAgent(rt, 'interrupted');
      this.publish(rt);
    }
  }

  /**
   * Persists each change before applying it to the process. Logs failures from live control requests.
   * Use setConfirmed to await the adapter's decision and receive the failure directly.
   */
  set(sessionId: string, req: SetRequest): CtlError | null {
    const r = this.applySet(sessionId, req);
    if ('error' in r) return r.error;
    void r.wait.then(f => { if (f) this.log(`set failed: ${f.error ?? f.detail}`); });
    return null;
  }

  /** Like `set`, resolving once the CLI answered the live changes: null = applied, else the failure. */
  async setConfirmed(sessionId: string, req: SetRequest): Promise<CtlFailure | null> {
    const r = this.applySet(sessionId, req);
    return 'error' in r ? { error: r.error } : r.wait;
  }

  private applySet(sessionId: string, req: SetRequest): { error: CtlError } | { wait: Promise<CtlFailure | null> } {
    const rt = this.sessions.get(sessionId);
    if (!rt) return { error: 'unknown-session' };
    return this.setRuntime(rt, req);
  }

  private setRuntime(rt: Runtime, req: SetRequest, queued = false): { error: CtlError } | { wait: Promise<CtlFailure | null> } {
    if (rt.status === 'ended' || this.closed) return { error: 'ended' };
    const worktreeGuard = this.worktreeStartGuard(rt.rec);
    if (worktreeGuard) return { error: worktreeGuard };
    if (rt.startingChild) return { error: 'busy' };
    if (rt.handoff && (!queued || rt.selfHandoffInFlight)) return { error: 'busy' };
    const caps = rt.capabilities;
    const effortChange = req.effort !== undefined && req.effort !== rt.rec.effort;
    const modelChange = req.model !== undefined && req.model !== rt.rec.model;
    const modeChange = req.permissionMode !== undefined && req.permissionMode !== rt.rec.permissionMode;
    if (modeChange && rt.rec.agentId) return { error: 'unsupported' };
    if (modeChange && !caps.permissionModes.includes(req.permissionMode!)) return { error: 'unsupported' };
    const effortError = validateEffort(req.effort, rt.efforts);
    if (effortError) return { error: effortError };
    // A change the process cannot take live closes it (the next send resumes with the new value): never mid-turn.
    const proc = rt.live && rt.proc ? rt.proc : null;
    const liveEffort = caps.liveEffort && (!proc || typeof proc.setEffort === 'function');
    const restart = (effortChange && !liveEffort) || (modelChange && !caps.liveModel) || (modeChange && !caps.livePermissionMode);
    const modeRequiresIdle = modeChange && (rt.rec.provider === 'codex' ||
      (rt.rec.provider === 'agy' && (req.permissionMode === 'bypass' || rt.rec.permissionMode === 'bypass')));
    if ((restart || modeRequiresIdle) && (rt.turns > 0 || rt.status === 'running' || rt.status === 'waiting')) {
      return { error: 'busy' };
    }
    // Changes to the same field may supersede one another using setSeq. Independent changes and
    // prompts issue in arrival order once an idle process has decided whether it can stay attached.
    const supersedes = (modelChange && rt.inFlight.model > 0) || (modeChange && rt.inFlight.permissionMode > 0) ||
      (effortChange && rt.inFlight.effort > 0);
    if (rt.controls.length || (!supersedes && this.awaitingIdleSet(rt))) {
      return { wait: new Promise(reply => rt.controls.push({ req: { ...req }, reply })) };
    }
    const patch: SessionPatch = {};
    if (effortChange) patch.effort = req.effort;
    if (modelChange) patch.model = req.model;
    if (modeChange) patch.permissionMode = req.permissionMode;
    if (Object.keys(patch).length === 0) {
      this.publish(rt);
      return { wait: Promise.resolve(null) };
    }
    patch.updatedAt = this.now();
    this.opts.repo.update(rt.rec.id, patch); // throws: nothing changed
    // Claim all changed fields before any setter can re-enter the manager.
    if (modelChange) rt.setSeq.model++;
    if (modeChange) rt.setSeq.permissionMode++;
    if (effortChange) rt.setSeq.effort++;
    const gen = rt.gen;
    const waits: Promise<CtlFailure | null>[] = [];
    let wait: Promise<CtlFailure | null> | undefined;
    let needsRestart = false;
    let finishEarly: ((failure: CtlFailure) => void) | undefined;
    // Dispatch all fields before retiring the process, including fields after a synchronous throw.
    // A queued start must read its options after the other fields have confirmed or rolled back.
    const batch: SetBatch = {
      gen, seq: { ...rt.setSeq }, retired: false, rejected: new Set(), pending: new Set(),
      requestRestart: () => {
        needsRestart = true;
        if (!wait || rt.gen !== gen) return;
        batch.retired = true;
        this.detach(rt, {
          wait: batch.pending.size ? wait : undefined,
          cancel: () => {
            // Late replies from this batch must stay invalid even if the session is reopened.
            batch.retired = false;
            for (const key of batch.pending) {
              if (batch.seq[key] === rt.setSeq[key]) this.reconcile(rt, key, true);
            }
            finishEarly?.({ error: 'ended' });
          },
        });
        if (rt.status === 'starting') rt.status = 'idle';
        // Detach abandoned older RPCs. A sibling failure may have deferred its rollback behind one.
        for (const key of batch.rejected) {
          if (batch.seq[key] === rt.setSeq[key]) this.reconcile(rt, key);
        }
        this.drainControls(rt);
        this.publish(rt);
      },
    };
    try {
      Object.assign(rt.rec, patch);
      if (patch.model !== undefined && (!proc || restart)) this.confirmModel(rt, patch.model);
      if (restart && rt.live) {
        // E.g. Claude has no effort control request: close now, the next send resumes with the new values.
        this.detach(rt);
        if (rt.status === 'starting') rt.status = 'idle';
      }
      const live = rt.proc;
      if (live && patch.model !== undefined) waits.push(this.confirm(rt, batch, 'model', patch.model, () => live.setModel(patch.model!)));
      if (live && patch.permissionMode !== undefined) {
        waits.push(this.confirm(rt, batch, 'permissionMode', patch.permissionMode, () => live.setPermissionMode(patch.permissionMode!)));
      }
      if (live?.setEffort && patch.effort !== undefined) {
        waits.push(this.confirm(rt, batch, 'effort', patch.effort, () => live.setEffort!(patch.effort!)));
      }
      wait = Promise.all(waits).then(rs => {
        if (rt.gen === gen && !this.awaitingIdleSet(rt)) this.drainControls(rt);
        return rs.find(r => r?.detail !== undefined) ?? rs.find(r => r !== null) ?? null;
      });
      if (waits.length > 1 && batch.pending.size) {
        wait = Promise.race([wait, new Promise<CtlFailure>(resolve => { finishEarly = resolve; })]);
      }
      if (needsRestart) batch.requestRestart();
    } finally {
      this.publish(rt);
    }
    return { wait };
  }

  /**
   * Sends one live change. Once no change of `key` is in flight any more, the record follows what the CLI is
   * known to use (`reconcile`): a rejected newest change is reverted, a CLI mode report read after the answer
   * wins. Only the newest change reports its rejection; an older one is superseded.
   */
  private confirm<K extends Confirmable>(
    rt: Runtime, batch: SetBatch, key: K, wanted: Runtime['confirmed'][K], call: () => Promise<void>,
  ): Promise<CtlFailure | null> {
    const { gen } = batch;
    const seq = batch.seq[key];
    if (rt.gen !== gen || rt.setSeq[key] !== seq) return Promise.resolve(null);
    const reports = rt.modeReports;
    rt.inFlight[key]++;
    batch.pending.add(key);
    // Only siblings of the set that retired the process may still settle. Its replacement waits for
    // this batch, and an intervening offline set takes ownership of its field by advancing setSeq.
    const current = () => !this.closed && rt.status !== 'ended' &&
      (rt.gen === gen || (batch.retired && seq === rt.setSeq[key]));
    const settled = () => {
      batch.pending.delete(key);
      if (rt.gen === gen) rt.inFlight[key]--;
    };
    const rejected = (error: unknown): CtlFailure | null => {
      settled();
      if (!current()) return null;
      const latest = seq === rt.setSeq[key];
      if (latest && error instanceof NeedsRestartError) {
        if (!batch.retired && (rt.status === 'running' || rt.status === 'waiting')) {
          return this.reconcile(rt, key, true) ?? { error: 'busy' };
        }
        if (key === 'model') this.confirmModel(rt, wanted as string | null);
        rt.confirmed[key] = wanted;
        rt.confirmedSeq[key] = seq;
        batch.requestRestart();
        return null;
      }
      if (latest) batch.rejected.add(key);
      this.log(`set ${key} failed: ${message(error)}`);
      this.reconcile(rt, key);
      return latest ? { detail: message(error) } : null;
    };
    let p: Promise<void>;
    try { p = call(); } catch (error) { return Promise.resolve(rejected(error)); }
    return p.then(() => {
      settled();
      if (!current()) return null;
      // A mode reported in wire order, including a later CLI change, wins over this promise.
      const reported = key === 'permissionMode' && rt.modeReports !== reports;
      if (!reported && seq > rt.confirmedSeq[key]) {
        if (key === 'model') this.confirmModel(rt, wanted as string | null);
        rt.confirmed[key] = wanted;
        rt.confirmedSeq[key] = seq;
      }
      this.reconcile(rt, key);
      return null;
    }, rejected);
  }

  private awaitingIdleSet(rt: Runtime): boolean {
    return !!rt.proc && !rt.proc.synchronousRestartCheck && (rt.status === 'idle' || rt.status === 'starting') &&
      (rt.inFlight.model > 0 || rt.inFlight.permissionMode > 0 || rt.inFlight.effort > 0);
  }

  private drainControls(rt: Runtime, cancelled?: CtlError) {
    if (!rt.controls.length) return;
    const queued = rt.controls;
    rt.controls = [];
    rt.drainingPrompts += queued.filter(command => 'text' in command).length;
    for (const command of queued) {
      if ('text' in command) {
        rt.drainingPrompts--;
        if (cancelled) {
          this.undelivered(rt, command.text);
          continue;
        }
        let failure: CtlFailure;
        try {
          const error = this.sendPrompt(rt, command.text, true);
          if (!error) continue;
          failure = { error };
        } catch (error) {
          failure = { detail: message(error) };
          this.log(`queued send failed: ${failure.detail}`);
        }
        this.undelivered(rt, command.text);
        this.sendFailed(rt, failure);
      } else if (cancelled) {
        command.reply({ error: cancelled });
      } else {
        try {
          const result = this.setRuntime(rt, command.req, true);
          if ('error' in result) command.reply({ error: result.error });
          else void result.wait.then(command.reply, error => command.reply({ detail: message(error) }));
        } catch (error) {
          command.reply({ detail: message(error) });
        }
      }
    }
  }

  /** With no live change of `key` in flight, makes the record (and the database) match `confirmed`. */
  private reconcile(rt: Runtime, key: Confirmable, force = false): CtlFailure | null {
    if ((!force && rt.inFlight[key] > 0) || rt.rec[key] === rt.confirmed[key]) return null;
    const patch: SessionPatch = key === 'model' ? { model: rt.confirmed.model }
      : key === 'effort' ? { effort: rt.confirmed.effort } : { permissionMode: rt.confirmed.permissionMode };
    try {
      this.opts.repo.update(rt.rec.id, patch);
      Object.assign(rt.rec, patch);
    } catch (error) {
      this.log(`update ${key} failed: ${message(error)}`);
      return { detail: message(error) };
    }
    if (!this.closed) this.publish(rt);
    return null;
  }

  end(sessionId: string): CtlError | null {
    const rt = this.sessions.get(sessionId);
    if (!rt) return 'unknown-session';
    if (rt.status === 'ended' || this.closed) return 'ended';
    this.endRuntime(rt);
    return null;
  }

  private endRuntime(rt: Runtime, error?: AgentFailure) {
    const sessionId = rt.rec.id;
    const endedAt = this.now();
    const { repo, agents } = this.opts;
    const ending = [rt];
    const changed: AgentRunView[] = [];
    this.sessionTransaction(() => {
      const children = rt.rec.parentId === null
        ? repo.openChildren?.(sessionId) ?? repo.open().filter(rec => rec.parentId === sessionId)
        : [];
      for (const rec of [rt.rec, ...children]) {
        repo.update(rec.id, { endedAt, updatedAt: endedAt });
        const run = this.currentAgent(rec);
        if (run) {
          const session = this.sessions.get(rec.id);
          const failure = error ?? (session?.startingChild && session.sentCount === 0
            ? session.disabledDuringChildStart ? 'provider-disabled' : 'cancelled'
            : null);
          agents!.update(run.id, {
            state: failure === null ? 'ended' : failure === 'spawn-failed' ? 'failed' : 'cancelled',
            error: failure, updatedAt: endedAt,
          });
        }
      }
      if (rt.rec.parentId === null) changed.push(...this.settleUnstarted(sessionId, undefined, endedAt));
      for (const rec of children) {
        const child = this.sessions.get(rec.id);
        if (child) ending.push(child);
      }
    });
    for (const session of ending) this.markEnded(session, endedAt);
    const claims: Handoff[] = [];
    for (const session of ending) {
      this.cancelReopenCheck(session);
      const cancelled = this.cancelHandoff(session);
      if (cancelled) claims.push(cancelled);
      session.finishClose?.();
      if (session.live) this.safe('end session', () => this.detach(session));
    }
    this.cancelSpawns(spawn => spawn.parent === rt);
    for (const session of ending) {
      this.publish(session);
      if (session.rec.parentId && session.rec.agentId) this.publishAgentRun(session.rec.parentId, session.rec.agentId);
    }
    for (const run of changed) this.publishAgentRun(run.parentId, run.id);
    for (const claim of claims) {
      this.reportHandoff(claim, { ok: false, error: 'ended' });
    }
  }

  private markEnded(rt: Runtime, endedAt: number) {
    rt.status = 'ended';
    rt.rec.endedAt = endedAt;
    rt.rec.updatedAt = endedAt;
    this.retireMcpLease(rt);
  }

  private cancelReopenCheck(rt: Runtime, reason: CtlFailure = { error: 'ended' }) {
    const check = this.reopenChecks.get(rt);
    if (check) {
      this.reopenChecks.delete(rt);
      check.abort.abort(reason);
    }
  }

  /** Closes the process if any and resumes with `--resume` (the recovery path after an error). */
  restart(sessionId: string, confirm = false): SessionCommandResult {
    const rt = this.sessions.get(sessionId);
    if (!rt) return 'unknown-session';
    if (rt.status !== 'ended') {
      const guard = this.worktreeStartGuard(rt.rec);
      if (guard) return guard;
    }
    if (this.disabledProviders.has(rt.rec.provider)) return 'cli-not-found';
    if (rt.startingChild || rt.agentWriteEvents) return 'busy';
    return this.beforeReopenedStart(rt, confirm, () => this.restartRuntime(rt));
  }

  private restartRuntime(rt: Runtime): CtlError | null {
    if (rt.status === 'ended') return 'ended';
    if (this.closed) return 'spawn-failed';
    if (rt.handoff) return 'busy';
    return this.withChildSlot(rt, () => {
      if (rt.live) {
        this.settleStoppedAgent(rt, 'interrupted');
        this.detach(rt);
        // The turn died with the process; stays 'error' if the resume below fails.
        if (rt.status === 'starting' || rt.status === 'running' || rt.status === 'waiting') rt.status = 'error';
      }
      const error = this.resume(rt);
      this.publish(rt);
      return error;
    });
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
    const closeCatalog = this.opts.catalog?.closeAll();
    this.cancelSpawns(() => true);
    this.safe('cancel reserved agents', () => this.settleUnstarted());
    const resumes = [...this.externalResumes.values()];
    const resumeChecks = [...resumes, ...this.reopenChecks.values()];
    for (const { abort } of resumeChecks) abort.abort();
    for (const claim of this.externalHandoffs.values()) {
      this.clearHandoff(claim);
      claim.abort.abort();
      this.reportHandoff(claim, { ok: false, error: 'ended' });
    }
    for (const rt of this.sessions.values()) {
      const cancelled = this.cancelHandoff(rt);
      rt.finishClose?.();
      if (rt.usageTimer) clearTimeout(rt.usageTimer);
      rt.usageTimer = null;
      this.settleStoppedAgent(rt, 'interrupted');
      if (rt.live) {
        try { this.detach(rt); } catch (error) { this.log(`detach failed: ${message(error)}`); }
      }
      // The turn died with the process; after a restart the session resumes lazily.
      if (rt.status === 'starting' || rt.status === 'running' || rt.status === 'waiting') rt.status = 'idle';
      if (cancelled) {
        this.publish(rt);
        this.reportHandoff(cancelled, { ok: false, error: 'ended' });
      }
    }
    // Startup and send callbacks can reenter shutdown before their caller closes its staged process.
    await Promise.resolve();
    await Promise.allSettled([closeCatalog, this.worktreeRecovery, ...this.handoffStarts, ...this.handoffDiffs, ...this.spawnStarts, ...this.worktreeOperations.values(),
      ...resumeChecks.map(({ pending }) => pending)]);
    await Promise.allSettled([...this.closings]);
  }

  // ---- internals ----

  private runtime(rec: SessionRecord, status: CtlStatus): Runtime {
    const stored = rec.runtime;
    const resolvedModel = stored?.resolvedForModel === rec.model ? stored.resolvedModel : null;
    return {
      rec, status, live: false, proc: null, resolvedModel, gen: 0, initSeen: false, outbox: [], controls: [], drainingPrompts: 0,
      orchestration: rec.parentId !== null || rec.agentId != null ? 'child-session'
        : this.opts.issueMcpLease ? 'checking' : 'local-server-unavailable',
      closing: null, finishClose: null, pending: [],
      turns: 0, sentCount: 0, endedCount: 0, abortedCount: 0, abortExpected: null,
      conversation: null, confirmed: { model: rec.model, permissionMode: rec.permissionMode, effort: rec.effort },
      inFlight: { model: 0, permissionMode: 0, effort: 0 }, setSeq: { model: 0, permissionMode: 0, effort: 0 },
      confirmedSeq: { model: 0, permissionMode: 0, effort: 0 }, modeReports: 0, cancelled: new Set(),
      models: stored?.models ?? [], efforts: stored?.efforts ?? [...KNOWN_EFFORTS[rec.provider]],
      effortsDiscovered: stored?.efforts !== undefined,
      capabilities: copyCapabilities(PROVIDER_CAPABILITIES[rec.provider]),
      tokens: stored?.tokens ?? null, contextWindow: stored?.contextWindow ?? null,
      usageTimer: null, costUsd: stored?.costUsd ?? null, lastSeq: -1,
      titled: rec.title !== defaultTitle(rec.cwd), deltaText: '', deltaTimer: null,
      resuming: false, resumeForPrompt: false, selfHandoffInFlight: false, handoff: null, handoffTurn: null, captureStop: null,
    };
  }

  private adapter(provider: Provider): ProviderAdapter | null {
    if (this.disabledProviders.has(provider) || !Object.hasOwn(this.opts.adapters, provider)) return null;
    const source = this.opts.adapters[provider];
    let adapter: ProviderAdapter | null;
    try {
      adapter = typeof source === 'function' ? source() : source;
    } catch (error) {
      this.log(`adapter lookup failed: ${message(error)}`);
      return null;
    }
    if (this.disabledProviders.has(provider)) return null;
    if (adapter && adapter.provider !== provider) {
      this.log(`adapter for ${provider} reports provider ${String(adapter.provider)}`);
      return null;
    }
    return adapter;
  }

  private view(rt: Runtime): ControlledSession {
    const r = rt.rec;
    return {
      id: r.id, provider: r.provider, nativeId: r.nativeId, cwd: r.cwd, title: r.title, model: r.model,
      parentId: r.parentId, agentId: r.agentId ?? null,
      workspaceId: r.workspaceId, handoffSourceSessionId: r.handoffSourceSessionId, handoffPending: !!rt.handoff,
      ...(rt.selfHandoffTargetSessionId && { selfHandoffTargetSessionId: rt.selfHandoffTargetSessionId }),
      resolvedModel: r.model === rt.confirmed.model ? rt.resolvedModel : null, effort: r.effort,
      permissionMode: r.permissionMode, status: (rt.status === 'idle' || rt.status === 'starting') && rt.controls.some(c => 'text' in c)
        ? 'running' : rt.status, live: rt.live,
      orchestration: rt.orchestration === 'checking' && this.opts.mcpAvailable?.() === false
        ? 'local-server-unavailable' : rt.orchestration,
      models: rt.models.map(m => ({ ...m })), efforts: [...rt.efforts], pending: rt.pending.map(copyPending),
      capabilities: copyCapabilities(rt.capabilities), tokens: rt.tokens, contextWindow: rt.contextWindow,
      costUsd: rt.costUsd, createdAt: r.createdAt, endedAt: r.endedAt,
    };
  }

  private runtimeData(rt: Runtime): SessionRuntimeData {
    return {
      models: rt.models, resolvedModel: rt.resolvedModel, resolvedForModel: rt.confirmed.model,
      ...(rt.effortsDiscovered && { efforts: rt.efforts }),
      tokens: rt.tokens, contextWindow: rt.contextWindow, costUsd: rt.costUsd,
      ...(rt.rec.runtime?.external && { external: true }),
      ...(rt.rec.runtime?.reopenPending && { reopenPending: true }),
      ...(rt.rec.runtime?.reopenEndedAt !== undefined && { reopenEndedAt: rt.rec.runtime.reopenEndedAt }),
      ...(rt.rec.runtime?.selfHandoff && { selfHandoff: true }),
    };
  }

  private saveRuntime(rt: Runtime) {
    const runtime = this.runtimeData(rt);
    this.safe('session metadata', () => {
      this.opts.repo.update(rt.rec.id, { runtime });
      rt.rec.runtime = runtime;
    });
  }

  private confirmModel(rt: Runtime, model: string | null) {
    if (rt.confirmed.model === model) return;
    rt.confirmed.model = model;
    rt.resolvedModel = null;
    this.saveRuntime(rt);
  }

  private publish(rt: Runtime) {
    // Carries the latest usage: a scheduled usage publish is no longer needed.
    if (rt.usageTimer) clearTimeout(rt.usageTimer);
    rt.usageTimer = null;
    try { this.opts.publish(this.view(rt)); } catch (error) { this.log(`publish listener threw: ${message(error)}`); }
  }

  private append(rt: Runtime, body: ItemBody, notify = true) {
    const item = { ...body, seq: rt.lastSeq + 1, ts: this.now() } as ChatItem;
    this.opts.repo.appendItem(rt.rec.id, item);
    rt.lastSeq = item.seq;
    if (!notify) return;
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
    // A normal result drops the provider's requests. An app approval can outlive that turn.
    const pending = rt.pending.filter(p => p.kind !== 'spawn');
    rt.pending = rt.pending.filter(p => p.kind === 'spawn');
    for (const p of pending) {
      this.append(rt, { kind: 'approval', approvalId: p.id, tool: p.tool, summary: p.summary, decision: 'cancelled' });
    }
  }

  /** Detaches the current process (its later events are ignored) and closes it. Status is the caller's. */
  private detach(rt: Runtime, retiring?: SetRetirement) {
    this.finishCapture(rt);
    rt.resuming = false;
    rt.resumeForPrompt = false;
    rt.gen++;
    const proc = rt.proc;
    rt.proc = null;
    rt.live = false;
    rt.turns = 0;
    delete rt.agentReply;
    rt.inFlight = { model: 0, permissionMode: 0, effort: 0 };
    this.retireMcpLease(rt);
    // Close first: a failing database write below must never leak the child process.
    if (proc) this.trackClose(rt, proc, retiring);
    this.cancelStaleMcpSpawns(rt);
    if (!retiring) this.drainControls(rt, this.closed || rt.status === 'ended' ? 'ended' : 'spawn-failed');
    this.dropOutbox(rt);
    try { this.cancelPending(rt); } catch (error) { this.log(`cancel approvals failed: ${message(error)}`); }
    if (rt.deltaText !== '' || rt.deltaTimer !== null) this.resetDelta(rt, 'always');
  }

  private startProcess(rt: Runtime, generation: number, adapter: ProviderAdapter, options: StartOptions,
    onEvent: (event: AdapterEvent) => void): ProviderSession {
    if (this.opts.nativeSubagents?.() === false) options = { ...options, disableNativeSubagents: true };
    if (rt.rec.parentId !== null || rt.rec.agentId != null) return adapter.start(options, onEvent);
    let lease: McpLease | undefined;
    try { lease = this.opts.issueMcpLease?.(rt.rec.id, generation); } catch { /* Controlled sessions still work without MCP. */ }
    if (this.closed || rt.gen !== generation || rt.rec.endedAt !== null || this.disabledProviders.has(rt.rec.provider)) {
      void lease?.revoke().catch(() => {});
      throw new Error('Session startup cancelled');
    }
    if (lease && !lease.signal.aborted) {
      rt.mcpLease = lease;
      rt.orchestration = 'checking';
      lease.signal.addEventListener('abort', () => {
        if (rt.mcpLease !== lease) return;
        delete rt.mcpLease;
        rt.orchestration = 'local-server-unavailable';
        if (this.sessions.get(rt.rec.id) !== rt) return;
        this.revokeRoleSpawns(rt.rec.id, generation);
        if (!this.closed) this.publish(rt);
      }, { once: true });
      options = { ...options, mcp: createSessionMcp(lease), sessionInstructions: ORCHESTRATION_INSTRUCTIONS };
    } else {
      rt.orchestration = 'local-server-unavailable';
    }
    if (!options.mcp) return adapter.start(options, onEvent);
    try {
      return adapter.start(options, onEvent);
    } catch (error) {
      throw new Error(sessionMcpRedactor(options.mcp).text(message(error)));
    }
  }

  private retireMcpLease(rt: Runtime, availability: OrchestrationAvailability = 'checking'): void {
    const lease = rt.mcpLease;
    if (!lease) return;
    delete rt.mcpLease;
    rt.orchestration = availability;
    this.safe('revoke MCP lease', () => { void lease.revoke().catch(() => {}); });
  }

  /** Attaches a started process unless it already exited (or was detached) inside start(). */
  private adopt(rt: Runtime, gen: number, proc: ProviderSession): boolean {
    if (rt.gen === gen && !this.closed) {
      rt.proc = proc;
      delete rt.closeFailed;
      this.confirmModel(rt, rt.rec.model);
      rt.confirmed = { model: rt.rec.model, permissionMode: rt.rec.permissionMode, effort: rt.rec.effort };
      rt.confirmedSeq = { ...rt.setSeq };
      rt.inFlight = { model: 0, permissionMode: 0, effort: 0 };
      rt.abortExpected = null;
      return true;
    }
    this.trackClose(rt, proc, undefined, gen);
    return false;
  }

  private trackClose(rt: Runtime, proc: ProviderSession, retiring?: SetRetirement, processGeneration = rt.gen - 1) {
    const generation = rt.gen;
    const closeFailed = (error: unknown) => {
      if (rt.gen === generation && rt.cleanExitGeneration !== processGeneration) rt.closeFailed = true;
      this.log(`close failed: ${message(error)}`);
    };
    const close = () => {
      try { return proc.close().catch(closeFailed); }
      catch (error) { closeFailed(error); }
    };
    // Closing the transport would reject healthy sibling RPCs. Let them finish first, unless the
    // session is ended or the manager shuts down. In either case the child is closed exactly once.
    const wait = retiring?.wait;
    const closing = wait ? new Promise<void>(resolve => {
      const finish = (forced: boolean) => {
        if (rt.finishClose !== cancel) return;
        rt.finishClose = null;
        try {
          if (forced) retiring.cancel();
        } finally {
          resolve(close());
        }
      };
      const cancel = () => finish(true);
      rt.finishClose = cancel;
      void wait.then(() => finish(false), () => finish(false));
    }) : close();
    if (!closing) return; // a synchronous close failure leaves nothing to wait for
    const tracked: Promise<void> = closing.then(() => {
      this.closings.delete(tracked);
      if (rt.closing === tracked) rt.closing = null;
    });
    rt.closing = tracked;
    this.closings.add(tracked);
  }

  /**
   * Prompts that never reached a process are still recorded (marked undelivered, so they never count as a
   * conversation to `--resume`), so the user sees what was not delivered.
   */
  private dropOutbox(rt: Runtime) {
    const dropped = rt.outbox;
    rt.outbox = [];
    for (const text of dropped) this.undelivered(rt, text);
  }

  private undelivered(rt: Runtime, text: string) {
    this.safe('user item', () => this.append(rt, { kind: 'user', ...capped(text), undelivered: true }));
  }

  private sendFailed(rt: Runtime, { error, detail }: CtlFailure) {
    this.settleStoppedAgent(rt, error === 'cli-not-found' ? 'cli-not-found' : 'turn-failed');
    this.safe('notice', () => this.append(rt, {
      kind: 'notice', code: 'sendFailed', ...(error && { error }), ...(detail && { detail: clip(detail, NOTICE_CAP) }),
    }));
  }

  /** Searches history newest first. Dropped prompts can span multiple pages. */
  private latestItem(id: string, matches: (item: ChatItem) => boolean): ChatItem | undefined {
    let before: number | null = null;
    for (;;) {
      const page = this.opts.repo.page(id, before, CHAT_PAGE);
      const found = page.items.findLast(matches);
      if (found || !page.hasMore || !page.items.length) return found;
      before = page.items[0].seq;
    }
  }

  /** Whether the CLI has a conversation to `--resume` (it saves one only after a user message). */
  private conversationStarted(rt: Runtime): boolean {
    if (rt.rec.runtime?.external) return true;
    if (rt.conversation !== null) return rt.conversation;
    // A Claude id differing from ours came from a fork: a conversation exists.
    if (rt.rec.parentId === null && rt.capabilities.chooseSessionId && rt.rec.nativeId !== rt.rec.id) return (rt.conversation = true);
    try {
      return (rt.conversation = !!this.latestItem(rt.rec.id, i => i.kind === 'user' && !i.undelivered));
    } catch (error) {
      this.log(`history lookup failed: ${message(error)}`);
      return true; // a resume of a missing session fails visibly; a fresh start would lose the conversation
    }
  }

  private hasChildConversation(rt: Runtime): boolean {
    const { nativeId, provider } = rt.rec;
    return nativeId !== '' && (provider !== 'claude' || CLAUDE_NATIVE_ID.test(nativeId)) && this.conversationStarted(rt);
  }

  /**
   * Starts the adapter after the previous process exited: `--resume` once the CLI has a conversation,
   * otherwise a fresh start: with the same id (chooseSessionId), else with none (the new id is adopted at init).
   */
  private resume(rt: Runtime, forPrompt = false): CtlError | null {
    if (rt.status === 'ended') return 'ended';
    if (rt.selfHandoffInFlight) return 'busy';
    if (this.closed) return 'spawn-failed';
    const run = this.currentAgent(rt.rec);
    const recovery = this.childRecoveryError(rt.rec);
    if (recovery) {
      this.agentState(rt, 'failed', this.agentStartFailure(recovery.error, run));
      return recovery.error;
    }
    const cwd = this.workingDirectory(rt.rec);
    if (!cwd || !isDirectory(cwd)) {
      this.agentState(rt, 'failed', this.agentStartFailure('invalid-cwd', run));
      return 'invalid-cwd';
    }
    const adapter = this.adapter(rt.rec.provider);
    if (!adapter) {
      this.agentState(rt, 'failed', this.agentStartFailure('cli-not-found', run, this.disabledProviders.has(rt.rec.provider)));
      return 'cli-not-found';
    }
    const roleOptions = run && this.childOptions(run, adapter);
    if (run && !roleOptions) {
      this.agentState(rt, 'failed', 'unsupported-role-policy');
      return 'unsupported';
    }
    if (!rt.effortsDiscovered) rt.efforts = [...adapter.efforts];
    rt.capabilities = copyCapabilities(adapter.capabilities);
    rt.live = true;
    rt.status = 'starting';
    if (run && run.state !== 'completed') this.agentState(rt, 'starting');
    rt.initSeen = false;
    rt.resumeForPrompt = forPrompt;
    rt.outbox = [];
    rt.turns = 0;
    const gen = ++rt.gen;
    this.cancelStaleMcpSpawns(rt);
    const begin = (): CtlError | null => {
      if (rt.gen !== gen || this.closed) return null;
      const r = rt.rec;
      const choose = rt.capabilities.chooseSessionId;
      const resume = (choose || r.nativeId !== '') && this.conversationStarted(rt);
      const sessionId = choose || resume ? r.nativeId : null;
      rt.resuming = resume;
      let proc: ProviderSession;
      try {
        if (sessionId === null) {
          // A prompt can reach this process before init. A crash must never resume the abandoned thread.
          if (r.nativeId !== '') this.opts.repo.update(r.id, { nativeId: '' });
          r.nativeId = '';
          rt.conversation = false;
        }
        // start() can synchronously emit requests and cancellations for the new process.
        rt.cancelled.clear();
        proc = this.startProcess(rt, gen, adapter,
          { cwd: r.cwd, model: r.model, effort: r.effort, permissionMode: r.permissionMode, sessionId, resume, ...roleOptions },
          e => this.onEvent(rt, gen, e),
        );
      } catch (error) {
        if (rt.selfHandoffInFlight) return null;
        if (rt.gen === gen) this.failStart(rt, message(error));
        return 'spawn-failed';
      }
      // Exited inside start(): the exit handler already recorded it.
      if (!this.adopt(rt, gen, proc)) return rt.selfHandoffInFlight ? null : 'spawn-failed';
      if (resume) this.safe('resumed notice', () => this.append(rt, { kind: 'notice', code: 'resumed' }));
      const queued = rt.outbox;
      rt.outbox = [];
      for (const [k, text] of queued.entries()) {
        let detail: string | undefined;
        try {
          if (rt.gen === gen && rt.proc === proc && this.write(rt, proc, text)) continue;
        } catch (error) {
          detail = message(error);
        }
        for (const dropped of queued.slice(k)) {
          if (!this.keepSelfHandoffPrompt(rt, dropped)) this.undelivered(rt, dropped);
        }
        if (rt.gen === gen) {
          this.detach(rt);
          rt.status = 'error';
          this.sendFailed(rt, { error: 'spawn-failed', detail });
          return 'spawn-failed';
        }
        break;
      }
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

  private handleResumeFailure(rt: Runtime, event: Extract<AdapterEvent, { type: 'notice' }>) {
    if (event.cause === 'resume' && rt.resuming && rt.resumeForPrompt && !rt.handoff && !rt.selfHandoffInFlight &&
        !rt.rec.runtime?.selfHandoff && rt.status !== 'ended' && !this.closed) {
      const claim: Handoff = {
        source: rt, sourceId: rt.rec.id, requestId: SELF_HANDOFF_REQUEST_ID, cwd: rt.rec.cwd, provider: rt.rec.provider,
        fallback: '', summary: null, diff: undefined, abort: new AbortController(),
        droppedPrompts: [...rt.outbox, ...rt.controls.flatMap(command => 'text' in command ? [command.text] : [])],
      };
      rt.selfHandoffInFlight = true;
      rt.handoff = claim;
      // A synchronous failure inside start/send still has to unwind and record the triggering prompt.
      this.trackHandoffDiff(claim);
    }
    rt.status = 'error';
    this.agentState(rt, rt.selfHandoffInFlight ? 'running' : 'failed', rt.selfHandoffInFlight ? null : 'spawn-failed');
    try {
      this.detach(rt);
      this.safe('notice', () => this.append(rt, { kind: 'notice', code: 'resumeFailed', detail: clip(event.detail, NOTICE_CAP) }));
    } finally {
      this.publish(rt);
    }
  }

  private keepSelfHandoffPrompt(rt: Runtime, text: string): boolean {
    const dropped = rt.handoff?.droppedPrompts;
    if (!dropped) return false;
    dropped.push(text);
    this.undelivered(rt, text);
    this.recordPromptActivity(rt, text);
    return true;
  }

  private validateSelfHandoff(claim: Handoff): Extract<CreateResult, { ok: false }> | null {
    if (!this.opts.repo.handoffItems) return { ok: false, error: 'unsupported' };
    const cwd = claim.source && this.workingDirectory(claim.source.rec);
    if (!cwd || !existingWorkspacePath(cwd)) return { ok: false, error: 'invalid-cwd' };
    if (!this.adapter(claim.provider)) return { ok: false, error: 'cli-not-found', detail: claim.provider };
    return null;
  }

  private selfHandoffSummary(claim: Handoff, dropped: string[], diff: string | null): string {
    function* handoffItems(items: Iterable<ChatItem>) {
      for (let index = dropped.length - 1; index >= 0; index--) {
        yield { kind: 'user', text: dropped[index], seq: 0, ts: 0 } as const;
      }
      yield* items;
    }
    const history = this.opts.repo.handoffItems!(claim.sourceId);
    return buildHandoffFallback(handoffItems(history), handoffSummaryBudget(diff));
  }

  private failStart(rt: Runtime, detail: string) {
    rt.resuming = false;
    rt.gen++;
    this.retireMcpLease(rt, 'local-server-unavailable');
    rt.proc = null;
    rt.live = false;
    rt.turns = 0;
    rt.status = 'error';
    this.cancelStaleMcpSpawns(rt);
    this.agentState(rt, 'failed', 'spawn-failed');
    this.safe('drop outbox', () => this.dropOutbox(rt));
    this.safe('cancel approvals', () => this.cancelPending(rt));
    this.resetDelta(rt, 'ifAny');
    this.safe('notice', () => this.append(rt, { kind: 'notice', code: 'spawnFailed', detail: noticeDetail(null, detail) }));
  }

  private onEvent(rt: Runtime, gen: number, e: AdapterEvent) {
    if (e.type === 'exit' && e.code === 0 && (gen === rt.gen || (gen + 1 === rt.gen && !rt.live))) {
      rt.cleanExitGeneration = gen;
      delete rt.closeFailed;
    }
    if (gen !== rt.gen || rt.status === 'ended' || this.closed) return;
    if (rt.agentWriteEvents) {
      rt.agentWriteEvents.push(e);
      return;
    }
    const handoffTurn = rt.handoffTurn;
    if (handoffTurn) {
      if (handoffTurn.events) {
        handoffTurn.events.push(e);
        return;
      }
      if (e.type === 'turn.start') {
        handoffTurn.text ??= '';
        return;
      }
      if (e.type === 'approval.request') {
        this.cancelCaptureApproval(rt, handoffTurn, e.ask);
        return;
      }
      if (e.type === 'exit') this.finishCapture(rt);
      if (e.type === 'assistant' && handoffTurn.text !== null) {
        const text = capHandoffText(e.text.trim());
        if (text) handoffTurn.text = capHandoffText(handoffTurn.text ? `${handoffTurn.text}\n\n${text}` : text);
      }
      if (e.type === 'turn.end') {
        this.finishCapture(rt, e.ok && !e.interrupted ? handoffTurn.text ?? undefined : undefined);
      }
    }
    try {
      this.handle(rt, gen, e, !!handoffTurn);
    } catch (error) {
      this.log(`event ${e.type} failed: ${message(error)}`);
    }
  }

  private cancelCaptureApproval(rt: Runtime, turn: HandoffTurn, ask: ApprovalAsk) {
    rt.cancelled.add(ask.id);
    if (rt.cancelled.size > MAX_CANCELLED) rt.cancelled.delete(rt.cancelled.values().next().value as string);
    void this.stopCapture(rt, turn);
    // Some adapters clear approvals on interrupt. Deny any request the provider still holds.
    if (rt.handoffTurn === turn) this.safe('deny capture approval', () => { rt.proc?.respond(ask.id, { decision: 'deny' }); });
  }

  private handle(rt: Runtime, gen: number, e: AdapterEvent, capture: boolean) {
    switch (e.type) {
      case 'init': {
        const firstInit = !rt.initSeen;
        rt.initSeen = true;
        // The supported provider startup paths were verified to accept per-session MCP.
        if (rt.mcpLease && !rt.mcpLease.signal.aborted) rt.orchestration = 'available';
        if (!e.resumePending) rt.resuming = false;
        if (e.model !== null) rt.resolvedModel = e.model;
        if (e.models.length > 0) {
          rt.models = e.models.map(({ value, label }) => ({ value, label }));
          this.safe('remember models', () => this.opts.catalog?.remember(rt.rec.provider, e.models));
        }
        if (rt.status === 'starting' && !rt.startingChild) {
          rt.status = 'idle';
          if (this.currentAgent(rt.rec)?.state === 'starting') this.agentState(rt, 'idle');
        }
        try {
          if (e.efforts) {
            rt.efforts = [...e.efforts];
            rt.effortsDiscovered = true;
          }
          const patch: SessionPatch = {};
          if (e.appliedModel !== undefined) {
            rt.resolvedModel = rt.confirmed.model = e.appliedModel;
            if (!firstInit) rt.confirmedSeq.model = rt.setSeq.model;
            if (!rt.inFlight.model && rt.rec.model !== e.appliedModel) patch.model = e.appliedModel;
          }
          if (e.effort !== undefined) {
            rt.confirmed.effort = e.effort;
            if (!firstInit) rt.confirmedSeq.effort = rt.setSeq.effort;
            if (!rt.inFlight.effort && rt.rec.effort !== e.effort) patch.effort = e.effort;
          } else if (e.efforts) {
            if (rt.rec.effort !== null && !rt.efforts.includes(rt.rec.effort)) {
              patch.effort = rt.confirmed.effort = null;
              rt.confirmedSeq.effort = ++rt.setSeq.effort;
            } else if (rt.confirmed.effort !== null && !rt.efforts.includes(rt.confirmed.effort)) {
              rt.confirmed.effort = null;
            }
          }
          if (Object.keys(patch).length) {
            this.opts.repo.update(rt.rec.id, patch);
            Object.assign(rt.rec, patch);
          }
          if (e.nativeId === '') {
            this.log('init without a native id');
          } else if (e.nativeId !== rt.rec.nativeId) {
            const fork = rt.rec.nativeId !== '';
            this.opts.repo.update(rt.rec.id, { nativeId: e.nativeId });
            rt.rec.nativeId = e.nativeId;
            if (fork) {
              rt.conversation = true;
              this.append(rt, { kind: 'notice', code: 'forked' });
            }
          }
        } finally {
          this.saveRuntime(rt);
          this.publish(rt);
        }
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
        const handoffCapture = rt.handoffTurn?.text != null;
        this.activity(rt);
        if (this.closed || rt.gen !== gen) return;
        if (rt.rec.agentId && !capture) {
          const parent = rt.rec.parentId === null ? undefined : this.sessions.get(rt.rec.parentId);
          rt.agentReply = redactAgentText(e.text, AGENT_RESULT_CAP, parent?.mcpLease);
        }
        if (rt.deltaTimer) clearTimeout(rt.deltaTimer);
        rt.deltaTimer = null;
        rt.deltaText = '';
        this.append(rt, { kind: 'assistant', ...capped(e.text), ...(handoffCapture && { handoffCapture: true }) });
        if (!this.closed && rt.gen === gen) this.emitDelta(rt, '');
        return;
      }
      case 'tool.call': {
        this.activity(rt);
        const editedFiles = editedCallPaths(rt.rec.provider, e.name, e.input);
        this.append(rt, {
          kind: 'tool', toolUseId: e.toolUseId, name: e.name, summary: approvalSummary(e.name, e.input),
          ...(editedFiles.length > 0 && { editedFiles }),
        });
        return;
      }
      case 'tool.result': {
        this.activity(rt);
        const editedFiles = e.ok ? boundedEditedFiles(e.editedFiles ?? []) : [];
        this.append(rt, {
          kind: 'toolResult', toolUseId: e.toolUseId, ok: e.ok, ...capped(e.text),
          ...(editedFiles.length > 0 && { editedFiles }),
        });
        return;
      }
      case 'approval.request': {
        if (e.ask.id.startsWith(SPAWN_APPROVAL_PREFIX) || rt.pending.some(p => p.id === e.ask.id)) return;
        rt.cancelled.delete(e.ask.id);
        rt.pending.push(this.pendingFrom(rt, e.ask));
        rt.status = 'waiting';
        this.agentState(rt, 'waiting');
        this.publish(rt);
        return;
      }
      case 'turn.end': {
        // One `result` per prompt: queued prompts keep the session running.
        const counted = rt.turns > 0;
        rt.turns = Math.max(0, rt.turns - 1);
        if (e.ok) rt.resuming = false;
        rt.endedCount++;
        if (e.interrupted) rt.abortedCount++;
        rt.status = rt.turns > 0 ? 'running' : 'idle';
        if (counted && !capture) {
          if (rt.turns || rt.outbox.length || rt.controls.some(command => 'text' in command)) this.agentState(rt, 'running');
          else if (e.interrupted) this.agentState(rt, 'failed', 'interrupted');
          else if (!e.ok) this.agentState(rt, 'failed', 'turn-failed');
          else this.agentState(rt, 'completed', null, rt.agentReply ?? null);
          delete rt.agentReply;
        }
        const cost = finiteOrNull(e.costUsd);
        if (cost !== null && cost !== rt.costUsd) {
          rt.costUsd = cost;
          this.saveRuntime(rt);
        }
        try {
          // The adapter dropped its pending approvals on `result`; they can no longer be answered.
          this.safe('cancel approvals', () => this.cancelPending(rt));
          this.resetDelta(rt, 'ifAny');
          this.append(rt, { kind: 'turn', ok: e.ok, interrupted: e.interrupted, durationMs: e.durationMs, costUsd: e.costUsd });
          this.touch(rt);
        } finally {
          this.publish(rt);
        }
        return;
      }
      case 'turn.start':
        return;
      case 'exit': {
        const inTurn = rt.status === 'running' || rt.status === 'waiting';
        const spawnFailed = !rt.initSeen && e.code === null;
        const incompleteStart = !rt.initSeen || (!!rt.rec.agentId && (rt.startingChild || rt.rec.nativeId === ''));
        if (incompleteStart) this.settleStoppedAgent(rt, 'spawn-failed');
        else if (inTurn || e.code !== 0 || rt.outbox.length || rt.controls.some(command => 'text' in command)) {
          this.settleStoppedAgent(rt, 'turn-failed');
        }
        rt.resuming = false;
        rt.gen++;
        this.retireMcpLease(rt, incompleteStart ? 'local-server-unavailable' : 'checking');
        rt.proc = null;
        rt.live = false;
        rt.turns = 0;
        rt.inFlight = { model: 0, permissionMode: 0, effort: 0 };
        // An intentional close detaches the process first. Codex and agy account for their
        // remaining prompts before an unexpected exit, so the turn count may already be zero.
        rt.status = rt.rec.provider !== 'claude' || inTurn || e.code !== 0 ? 'error' : 'idle';
        this.cancelStaleMcpSpawns(rt);
        try {
          this.drainControls(rt, 'spawn-failed');
          this.safe('drop outbox', () => this.dropOutbox(rt));
          this.safe('cancel approvals', () => this.cancelPending(rt));
          this.resetDelta(rt, 'ifAny');
          this.safe('notice', () => this.append(rt, {
            kind: 'notice', code: spawnFailed ? 'spawnFailed' : 'exited',
            detail: noticeDetail(e.code, e.stderrTail),
          }));
          this.touch(rt);
        } finally {
          this.publish(rt);
        }
        return;
      }
      case 'approval.cancelled': {
        const p = rt.pending.find(x => x.id === e.id);
        if (!p || p.kind === 'spawn') return;
        rt.pending = rt.pending.filter(x => x !== p);
        rt.cancelled.add(p.id);
        if (rt.cancelled.size > MAX_CANCELLED) rt.cancelled.delete(rt.cancelled.values().next().value as string);
        if (!rt.pending.some(approval => approval.kind !== 'spawn') && rt.status === 'waiting') {
          rt.status = 'running';
          this.agentState(rt, 'running');
        }
        try {
          this.safe('approval item', () => this.append(rt, {
            kind: 'approval', approvalId: p.id, tool: p.tool, summary: p.summary, decision: 'cancelled',
          }));
        } finally {
          this.publish(rt);
        }
        return;
      }
      case 'usage': {
        const tokens = finiteOrNull(e.totalTokens);
        const contextWindow = finiteOrNull(e.contextWindow);
        if (rt.tokens !== tokens || rt.contextWindow !== contextWindow) {
          rt.tokens = tokens;
          rt.contextWindow = contextWindow;
          this.saveRuntime(rt);
        }
        if (rt.usageTimer) return;
        rt.usageTimer = setTimeout(() => {
          if (rt.gen !== gen || this.closed) return;
          rt.usageTimer = null;
          this.publish(rt);
        }, DELTA_MS);
        return;
      }
      case 'notice': {
        if (e.code === 'resumeFailed') this.handleResumeFailure(rt, e);
        else {
          if (rt.rec.provider === 'agy' && isAgyMcpUnavailableNotice(e)) {
            this.retireMcpLease(rt, e.orchestration);
            this.cancelStaleMcpSpawns(rt);
            this.publish(rt);
          }
          this.safe('notice', () => this.append(rt, { kind: 'notice', code: e.code, detail: clip(e.detail, NOTICE_CAP) }));
        }
        return;
      }
      case 'mode': {
        // Codex reports the active turn's snapshot. The record holds the configuration for the next turn.
        if (rt.rec.provider === 'codex' || (rt.rec.agentId && e.permissionMode !== rt.rec.permissionMode)) return;
        rt.modeReports++;
        rt.confirmed.permissionMode = e.permissionMode;
        // A change of ours in flight reconciles once answered (wire order: a later report wins over it).
        this.reconcile(rt, 'permissionMode');
        return;
      }
    }
  }

  /** Claude can start a queued prompt after the previous result. */
  private activity(rt: Runtime) {
    if (rt.rec.provider !== 'claude' || rt.status !== 'idle') return;
    rt.status = 'running';
    rt.turns = Math.max(rt.turns, 1);
    if (!rt.handoffTurn) this.agentState(rt, 'running');
    this.publish(rt);
  }

  private pendingFrom(rt: Runtime, ask: ApprovalAsk): PendingApproval {
    const reason = rt.rec.provider === 'codex' && ask.tool === 'edit' ? str(obj(ask.input).reason) : null;
    return {
      id: ask.id, sessionId: rt.rec.id, tool: ask.tool, kind: ask.kind,
      summary: approvalSummary(ask.tool, ask.input), detail: approvalDetail(ask.tool, ask.input),
      canAllowSession: ask.canAllowSession && rt.capabilities.allowSession, createdAt: this.now(),
      ...(ask.questions ? { questions: copyQuestions(ask.questions) } : {}),
      ...(reason ? { reason: clip(reason) } : {}),
    };
  }
}
