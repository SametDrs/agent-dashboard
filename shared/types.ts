export type Provider = 'claude' | 'codex' | 'agy';
export type SignInState = 'signed-in' | 'signed-out' | 'unknown';
export interface CliStatus {
  provider: Provider;
  installed: boolean;
  version: string | null;
  minVersion: string;
  versionOk: boolean | null;
  signIn: SignInState;
  signInReason?: 'no-status-command' | 'timeout' | 'failed' | 'not-installed';
  installCommand: string | null;
  canSignIn: boolean;
  docsUrl: string;
}
export interface ModelOption { value: string; label: string; efforts?: string[]; isDefault?: boolean }
export type ModelSource = 'live' | 'cache' | 'static' | 'none';
export type AgentStatus = 'run' | 'done' | 'err' | 'stuck';
export interface Tokens { input: number; output: number; cache: number }
export interface DiffStat { files: number; added: number; removed: number }
export interface Agent {
  id: string;                 // `${provider}:${nativeId}`
  provider: Provider; model: string | null; task: string; now: string;
  status: AgentStatus; longToolCall: boolean;
  tokens: Tokens | null; steps: number;
  startedAt: number; lastEventAt: number; endedAt: number | null;
  sessionId: string | null;   // parent Session.id, null = unmatched
  link: 'exact' | 'heuristic' | 'none';
  cwd: string | null; diff: DiffStat;
}
export type ExternalLiveness = 'live' | 'uncertain' | 'stopped';
export interface Session {
  id: string;                 // `${provider}:${nativeId}`
  provider: Provider; model: string | null;
  project: string; workspace: string; cwd: string;
  startedAt: number; active: boolean; endedAt: number | null;
  contextPct: number | null; tokens: Tokens | null; agentIds: string[];
  liveness?: ExternalLiveness;
  agentRunId?: string;
}
export interface LimitWindow { usedPct: number; resetsAt: number | null }
export interface Limits {
  claude: { fiveHour: LimitWindow | null; weekly: LimitWindow | null; updatedAt: number | null };
  codex:  { fiveHour: LimitWindow | null; weekly: LimitWindow | null; updatedAt: number | null };
  agy:    { geminiFiveHour: LimitWindow | null; geminiWeekly: LimitWindow | null;
            argonWeekly: LimitWindow | null; updatedAt: number | null; error: string | null };
}
export interface ConvLine { seq: number; kind: 'sys'|'user'|'ai'|'tool'|'out'; text: string; ts: number }
export interface FileDiff { path: string; added: number; removed: number; unified: string }
export interface WorktreePreview { revision: string; files: FileDiff[]; unassigned: string[]; truncated: boolean; submodulePaths?: string[] }
export type WorktreeAction = 'merge' | 'discard';
export type WorktreeError = 'worktree-unavailable' | 'worktree-stale' | 'worktree-conflict' | 'worktree-partial' | 'worktree-cleanup-failed';
export interface DailyTokens { day: string; claude: number; codex: number; agy: number } // day = 'YYYY-MM-DD' local
export type SpawnApprovalMode = 'always' | 'threshold' | 'never';
export type SpawnApprovalReason = 'always' | 'threshold' | 'capacity';
export type SpawnError = 'invalid-input' | 'unknown-role' | 'provider-disabled' | 'cli-not-found'
  | 'unsupported-role-policy' | 'worktree-unavailable' | 'unknown-session' | 'depth-limit'
  | 'invalid-cwd' | 'ended' | 'busy' | 'spawn-failed';
export type WorkingFolderMode = 'shared' | 'worktree';
export interface RoleInput {
  name: string; provider: Provider; model: string | null; effort: string | null;
  instructions: string; allowedTools: string[] | null; permissionMode: PermissionMode;
  workingFolder: WorkingFolderMode; appearanceId: string | null;
}
export interface Role extends RoleInput { id: string }
export interface RoleView extends Role {
  inactiveReason: 'provider-disabled' | 'cli-not-found' | 'unsupported-role-policy' | null;
}

export type AgentState = 'pending-approval' | 'starting' | 'running' | 'waiting' | 'idle'
  | 'completed' | 'failed' | 'cancelled' | 'ended';
export type AgentFailure = 'approval-denied' | 'approval-expired' | 'cancelled' | 'interrupted'
  | 'provider-disabled' | 'cli-not-found' | 'unsupported-role-policy' | 'spawn-failed'
  | 'worktree-unavailable' | 'turn-failed';
export interface AgentStatusResult {
  id: string; state: AgentState; result: string | null; error: AgentFailure | null;
}
export type AgentToolError = SpawnError | 'unknown-agent' | 'agent-not-ready' | 'cancelled' | 'internal';
export type OrchestrationAvailability = 'available' | 'checking' | 'unsupported-cli' | 'local-server-unavailable' | 'child-session';
export interface AgentRunView extends AgentStatusResult {
  parentId: string; sessionId: string | null; workspaceId: string;
  roleId: string; role: string; provider: Provider; taskPreview: string;
  updatedAt: number;
  worktree?: 'review' | 'cleanup-merge' | 'cleanup-discard' | 'merged' | 'discarded' | 'partial';
}

/** Theme preference: 'system' follows the OS (prefers-color-scheme). */
export type ThemePref = 'system' | 'dark' | 'light';

export interface ServerSettings {
  stuckMinutes: number; limitPct: number; agyIntervalMin: number; agyOnlyWhenRunning: boolean;
  sidebarFolders: string[];     // empty = use open workspace folders, if any
  language: 'en' | 'tr'; statuslineBridge: boolean;
  theme: ThemePref;              // missing or invalid stored value reads as 'system'
  claudePath: string;            // '' = search PATH; else an absolute path to the claude binary
  codexPath: string;             // same rule for the codex binary
  agyPath: string;               // same rule for the agy binary
  enabledProviders: Record<Provider, boolean>;
  spawnApprovalMode: SpawnApprovalMode;
  concurrentAgentLimit: number;
  nativeSubagents: boolean;
  onboardingDone: boolean;
  terminalShell: string;         // '' = auto-detect; else an absolute path to an existing shell (.exe on Windows)
  notifications: Record<NotifyKind, boolean>; // per-kind OS notification toggles; missing flags read as true
}
export type EventKind = 'done' | 'err' | 'stuck' | 'limit';
/** OS notification kinds (shown only while the window is in the background). */
export type NotifyKind = 'approval' | 'agentDone' | 'agentError' | 'stuck';
export type LimitKey = 'claude.fiveHour' | 'claude.weekly' | 'codex.fiveHour' | 'codex.weekly'
  | 'agy.geminiFiveHour' | 'agy.geminiWeekly' | 'agy.argonWeekly';
/** Language-neutral toast text. Core JSON-encodes it into the event `msg`; the renderer translates it. */
export type EventText =
  | { k: 'agent'; provider: Provider; task: string; status: 'done' | 'err' | 'stuck' }
  | { k: 'limit'; window: LimitKey; pct: number };
/** Stable value of `Limits.agy.error` when the /usage output lacks the Gemini windows. */
export const AGY_INCOMPLETE = 'agy:incomplete';
export type TemplateId = 'mixed' | 'office' | 'simple';
export interface LayoutDoc { v: 1; dock: Record<string, unknown> }
export interface LayoutView { id: string; name: string; updatedAt: number }
export type CurrentLayout = { template: TemplateId } | { layoutId?: string; doc: LayoutDoc };
export type LayoutCtlError = 'layout-name-invalid' | 'layout-name-taken' | 'layout-too-large' | 'layout-limit' | 'layout-not-found';
export type LayoutStorageError = 'layout-corrupt' | 'layout-storage-failed';
export interface CurrentLayoutState { currentLayout: CurrentLayout | null; currentLayoutCorrupt: boolean }
export type OfficeDeskUse = 'spare' | `main:${Provider}` | `role:${string}`;
export interface OfficeFurniture { id: string; kind: string; x: number; y: number; rot: 0 | 90 | 180 | 270; use?: OfficeDeskUse }
/** One floor's saved layout. Core validates the structure only; the renderer owns what the kinds and paints mean. */
export interface OfficeLayout {
  v: 1; cols: number; rows: number;
  tiles: string;     // 'f' (floor) | 'w' (wall) per tile, row-major
  palette: string[];
  paint: number[];   // palette index per tile
  furniture: OfficeFurniture[];
  appearances: Record<string, string>; // 'main:<provider>' | 'role:<roleId>' -> character key
}
export type OfficeCtlError = 'office-layout-too-large' | 'office-layout-corrupt' | 'office-storage-failed';

export type ServerMsg =
  | { type: 'snapshot'; sessions: Session[]; agents: Agent[]; limits: Limits; daily: DailyTokens[]; settings: ServerSettings;
      controlled: ControlledSession[]; providers: ProviderInfo[]; workspaces: Workspace[]; roles?: RoleView[]; agentRuns: AgentRunView[];
      layouts: LayoutView[]; terminals: TerminalView[] } & CurrentLayoutState
  | { type: 'session'; session: Session } | { type: 'sessionRemoved'; id: string }
  | { type: 'agent'; agent: Agent } | { type: 'limits'; limits: Limits }
  | { type: 'event'; kind: EventKind; msg: string /* JSON of EventText */; agentId: string | null }
  // reset: replace the held lines (subscribe, transcript replaced, lines changed in place);
  // older: prepend a page requested with 'older'; neither: append lines after the last seq.
  | { type: 'conv'; targetId: string; lines: ConvLine[]; older: boolean; reset: boolean; hasMore: boolean; requestId?: number }
  | { type: 'diff'; targetId: string; files: FileDiff[] }
  | { type: 'daily'; daily: DailyTokens[] } | { type: 'settings'; settings: ServerSettings }
  // Provider availability, re-sent after a settings change (phase 3).
  | { type: 'providers'; providers: ProviderInfo[] }
  | { type: 'workspaces'; workspaces: Workspace[] }
  | { type: 'roles'; roles: RoleView[] }
  | { type: 'layouts'; layouts: LayoutView[] }
  // Broadcast after a committed office layout save (layout) or reset (null).
  | { type: 'officeLayout'; workspaceId: string; layout: OfficeLayout | null }
  | { type: 'agentRun'; agent: AgentRunView }
  // Controlled sessions (phase 2). `ctl` carries the full current state of one session.
  | { type: 'ctl'; session: ControlledSession }
  // Chat timeline: reset = replace (chatSubscribe), older = prepend (chatOlder), neither = append.
  | { type: 'chat'; sessionId: string; items: ChatItem[]; reset: boolean; older: boolean; hasMore: boolean; requestId?: number }
  // Accumulated partial text of the current assistant message; '' clears it. Never persisted.
  | { type: 'chatDelta'; sessionId: string; text: string }
  // Terminals (phase 9). `terminals` is broadcast on open, exit and close; data goes to attached clients only.
  | { type: 'terminals'; terminals: TerminalView[] }
  | { type: 'termReplay'; terminalId: string; data: string; truncated: boolean }
  | { type: 'termData'; terminalId: string; data: string }
  | { type: 'termExit'; terminalId: string; exitCode: number | null }
  | HandoffDoneMsg
  | LayoutReplyMsg<LayoutStorageError>
  | OfficeReplyMsg
  | ExternalSessionReplyMsg
  | WorktreeReplyMsg
  | TerminalReplyMsg;

export interface CtlReplyMsg<ErrorCode extends string = CtlError> {
  type: 'ctlReply'; requestId: number; sessionId?: string; detail?: string;
  ok: boolean; error?: ErrorCode;
  workspaceId?: string; workspaces?: Workspace[]; recentFolders?: Workspace[]; history?: WorkspaceHistoryEntry[];
  models?: ModelOption[]; modelSource?: ModelSource; modelsAt?: number | null;
  roleId?: string; roles?: RoleView[]; agentId?: string;
  layoutId?: string; layout?: LayoutDoc; officeLayout?: OfficeLayout | null;
  preview?: WorktreePreview; conflictPaths?: string[];
  terminalId?: string;
  setup?: CliStatus[];
  /** Spawn refusals outside the generic control error vocabulary carry their precise code here. */
  spawnError?: SpawnError;
}
export type WorktreeReplyMsg = CtlReplyMsg<CtlError | WorktreeError>;
export type LayoutReplyMsg<StorageError extends LayoutStorageError = never> = CtlReplyMsg<LayoutCtlError | StorageError | 'invalid-input'>;
export type OfficeReplyMsg = CtlReplyMsg<OfficeCtlError | 'unknown-workspace' | 'invalid-input'>;
export type ExternalSessionCtlError ='session-owned-by-run';
export type ExternalSessionReplyMsg = CtlReplyMsg<CtlError | ExternalSessionCtlError>;
export type RoleCtlError = 'unknown-role' | 'role-name-taken';
export type TerminalKind = 'shell' | 'install' | 'login';
/** What to open. The renderer never sends a command, an executable or a path: core maps these to a launch. */
export type TermOpen = { kind: 'shell'; workspaceId: string } | { kind: 'install' | 'login'; provider: Provider };
export interface TerminalView {
  id: string; kind: TerminalKind; provider: Provider | null; workspaceId: string | null; cwd: string; title: string;
  cols: number; rows: number; exited: boolean; exitCode: number | null; createdAt: number;
}
export type TerminalCtlError = 'terminal-unavailable' | 'terminal-limit' | 'unknown-terminal' | 'shell-not-found' | 'setup-unavailable'
  | 'spawn-failed';
export type TerminalReplyMsg = CtlReplyMsg<TerminalCtlError | 'unknown-workspace' | 'invalid-cwd' | 'invalid-input' | 'cli-not-found'>;
/** Server-initiated recovery has no client request ID (client IDs are non-negative). */
export const SELF_HANDOFF_REQUEST_ID = -1;

export interface HandoffDoneMsg {
  type: 'handoffDone'; requestId: number; sourceSessionId: string; targetSessionId: string | null; error: CtlError | null; detail?: string;
}
export type ClientMsg =
  | { type: 'subscribe'; targetId: string } | { type: 'unsubscribe'; targetId: string }
  | { type: 'older'; targetId: string; beforeSeq: number; requestId?: number }
  | { type: 'settings'; settings: ServerSettings } | { type: 'refreshAgy' } | { type: 'refreshProviders' }
  | { type: 'refreshWorktreeAvailability'; workspaceId: string }
  | { type: 'ctlModelList'; requestId: number; provider: Provider; refresh?: boolean }
  | { type: 'ctlWorkspaceList' | 'ctlWorkspaceRecent'; requestId: number }
  | { type: 'ctlWorkspaceAdd'; requestId: number; path: string }
  | { type: 'ctlWorkspaceRename'; requestId: number; workspaceId: string; name: string }
  | { type: 'ctlWorkspaceArchive'; requestId: number; workspaceId: string }
  | { type: 'ctlWorkspaceHistory'; requestId: number; workspaceId: string; query: string }
  | { type: 'ctlHistoryResume'; requestId: number; workspaceId: string; sessionId: string }
  | { type: 'ctlRoleList'; requestId: number }
  | { type: 'ctlRoleSave'; requestId: number; id: string | null; role: RoleInput }
  | { type: 'ctlRoleDelete'; requestId: number; id: string }
  | { type: 'ctlRoleSpawn'; sessionId: string; role: string; task: string; requestId: number }
  | { type: 'ctlLayoutGet'; requestId: number; id: string }
  | { type: 'ctlLayoutSave'; requestId: number; id: string | null; name: string; doc: LayoutDoc }
  | { type: 'ctlLayoutRename'; requestId: number; id: string; name: string }
  | { type: 'ctlLayoutDelete'; requestId: number; id: string }
  | { type: 'ctlLayoutSetCurrent'; requestId: number; current: CurrentLayout }
  | { type: 'ctlOfficeGet'; requestId: number; workspaceId: string }
  | { type: 'ctlOfficeSave'; requestId: number; workspaceId: string; layout: OfficeLayout }
  | { type: 'ctlOfficeReset'; requestId: number; workspaceId: string }
  | { type: 'ctlAgentWorktreePreview'; requestId: number; agentId: string }
  | { type: 'ctlAgentWorktreeResolve'; requestId: number; agentId: string; revision?: string; action: WorktreeAction }
  // Controlled sessions. An optional requestId on the session commands asks for a `ctlReply`.
  | { type: 'ctlCreate'; requestId: number; provider: Provider; cwd: string; model: string | null; effort: string | null; permissionMode: PermissionMode }
  | { type: 'ctlHandoff'; requestId: number; sessionId: string; provider: Provider }
  | { type: 'ctlExternalResume'; requestId: number; targetId: string; confirm?: boolean }
  | { type: 'ctlExternalHandoff'; requestId: number; targetId: string; provider: Provider }
  | { type: 'ctlSend'; sessionId: string; text: string; requestId?: number; confirm?: boolean }
  | { type: 'ctlApprove'; sessionId: string; approvalId: string; answer: ApprovalAnswer; requestId?: number }
  | { type: 'ctlInterrupt' | 'ctlEnd'; sessionId: string; requestId?: number }
  | { type: 'ctlRestart'; sessionId: string; requestId?: number; confirm?: boolean }
  | { type: 'ctlSet'; sessionId: string; model?: string; effort?: string; permissionMode?: PermissionMode; requestId?: number }
  | { type: 'chatSubscribe' | 'chatUnsubscribe'; sessionId: string }
  | { type: 'chatOlder'; sessionId: string; beforeSeq: number; requestId?: number }
  // Terminals: open/close are ctl requests; input, resize, attach and detach are fire-and-forget.
  | { type: 'ctlSetupDetect'; requestId: number }
  | { type: 'ctlTermOpen'; requestId: number; open: TermOpen; cols: number; rows: number }
  | { type: 'ctlTermClose'; requestId?: number; terminalId: string }
  | { type: 'termInput'; terminalId: string; data: string }
  | { type: 'termResize'; terminalId: string; cols: number; rows: number }
  | { type: 'termAttach' | 'termDetach'; terminalId: string };

export type PermissionMode = 'ask' | 'acceptEdits' | 'plan' | 'bypass';
export type ApprovalAnswer =
  | { decision: 'allow' | 'allowSession' | 'deny'; message?: string }
  | { decision: 'answer'; answers: Record<string, string> }; // AskUserQuestion
/** starting → idle on init; running after send; waiting while approvals are pending; error after a crash; ended after end. */
export type CtlStatus = 'starting' | 'idle' | 'running' | 'waiting' | 'error' | 'ended';
/**
 * A question the CLI asks the user, normalized per provider. The answer is `answers[id] = chosen label`
 * (or the typed text when `allowOther`). Claude: id = the question text.
 */
export interface Question {
  id: string; header: string | null; question: string;
  options: { label: string; description: string | null }[]; multiSelect: boolean; allowOther: boolean;
  secret?: boolean;
}
/** What a provider can apply; anything else is rejected with `unsupported`, never ignored. */
export interface ProviderCapabilities {
  /** Permission modes this provider can apply. */
  permissionModes: readonly PermissionMode[];
  /** A change is applied to the running process; false = the process is closed and resumed lazily. */
  liveModel: boolean; liveEffort: boolean; livePermissionMode: boolean;
  /** false when an "always" answer would persist outside the session. */
  allowSession: boolean;
  /** The app picks the native session id (Claude `--session-id`); false = the CLI reports it at init. */
  chooseSessionId: boolean;
}
/** `available` = the binary resolves now. Older snapshots omit `enabled` and imply true. */
export interface ProviderInfo { provider: Provider; enabled?: boolean; available: boolean; efforts: string[]; capabilities: ProviderCapabilities }
export interface PendingApproval {
  id: string; sessionId: string; tool: string; kind: 'tool' | 'plan' | 'question' | 'spawn';
  summary: string; detail: string /* JSON, plan text or unified diff, ≤ 16 000 chars */; canAllowSession: boolean; createdAt: number;
  /** The provider's reason for requesting an edit approval. */
  reason?: string;
  /** Normalized questions (kind 'question'); the UI renders these, not the provider input. */
  questions?: Question[];
  spawn?: {
    agentId: string; role: string; provider: Provider; model: string | null; effort: string | null;
    taskPreview: string; reason: SpawnApprovalReason[]; bypass: boolean;
  };
}
export interface Workspace {
  id: string; path: string; name: string; createdAt: number; lastUsedAt: number; archived: boolean;
  worktreeAvailable?: boolean;
}
export interface WorkspaceHistoryEntry {
  sessionId: string; provider: Provider; title: string; firstUserText: string | null;
  endedAt: number; canResume: boolean;
  parentId?: string | null; agentId?: string | null;
  resumeUnavailableReason?: 'worktree-resolved';
  source?: 'controlled' | 'external'; targetId?: string; liveness?: ExternalLiveness;
}
export interface ControlledSession {
  id: string; provider: Provider; nativeId: string; cwd: string; title: string;
  workspaceId: string | null;
  /** Current core versions always send both links, including null for roots. */
  parentId?: string | null; agentId?: string | null;
  handoffSourceSessionId: string | null;
  handoffPending: boolean;
  /** The replacement that retired this source in the current core session. */
  selfHandoffTargetSessionId?: string;
  model: string | null;
  /** Model the CLI reported at init (display only); null until known or after a model change. */
  resolvedModel: string | null;
  effort: string | null; permissionMode: PermissionMode; status: CtlStatus;
  /** A provider process is attached. false = resumed lazily (`--resume`) on the next send or restart. */
  live: boolean;
  orchestration?: OrchestrationAvailability;
  models: { value: string; label: string }[]; efforts: string[]; pending: PendingApproval[];
  capabilities: ProviderCapabilities;
  /** Context usage the CLI last reported (phase 3 `usage`); null until known. */
  tokens: number | null; contextWindow: number | null;
  costUsd: number | null; createdAt: number; endedAt: number | null;
}
/** `cli-not-found`: the provider's binary cannot be resolved (`detail` = provider). `unsupported`: outside the provider's capabilities. */
export type CtlError = 'cli-not-found' | 'invalid-cwd' | 'invalid-input' | 'unknown-session' | 'unknown-workspace'
  | 'ended' | 'spawn-failed' | 'busy' | 'unsupported' | 'confirm-required' | RoleCtlError;
export const MAX_SIDEBAR_FOLDERS = 50;
export const MAX_SIDEBAR_FOLDER_LENGTH = 1024;

const uncDirectoryRoot = /^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)(?:[\\/]|$)/;

export function normalizeDirectory(directory: string | null): string {
  const input = directory ?? '';
  const unc = input.match(uncDirectoryRoot);
  const path = !unc && input.startsWith('/') ? input : input.replaceAll('\\', '/');
  const root = unc ? '//' + unc[1] + '/' + unc[2] + '/' : path.match(/^(?:[a-z]:\/|\/)/i)?.[0] ?? '';
  const parts: string[] = [];
  for (const part of path.slice(unc?.[0].length ?? root.length).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..' && parts.length && parts.at(-1) !== '..') parts.pop();
    else if (part !== '..' || !root) parts.push(part);
  }
  const normalized = root + parts.join('/');
  return /^(?:[a-z]:|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized;
}

export function sidebarFolderKey(path: string): string | null {
  // Two leading separators can introduce a UNC path. Three or more forward slashes are POSIX.
  const absolute = /^(?:[a-z]:[\\/]|\/(?:\/{2}|[^\\/]|$))/i;
  if (path.length > MAX_SIDEBAR_FOLDER_LENGTH || path.includes('\0')
    || (!absolute.test(path) && !uncDirectoryRoot.test(path))) return null;
  return normalizeDirectory(path);
}

export function migrateProjectsRoot(value: unknown): string[] {
  const path = typeof value === 'string' ? value.trim() : '';
  return sidebarFolderKey(path) === null ? [] : [path];
}

export const DEFAULT_SETTINGS: ServerSettings = {
  stuckMinutes: 5, limitPct: 80, agyIntervalMin: 2, agyOnlyWhenRunning: true,
  sidebarFolders: [], language: 'en', theme: 'system', statuslineBridge: false, claudePath: '', codexPath: '', agyPath: '',
  enabledProviders: { claude: true, codex: true, agy: true },
  spawnApprovalMode: 'never', concurrentAgentLimit: 5, nativeSubagents: true, terminalShell: '', onboardingDone: false,
  notifications: { approval: true, agentDone: true, agentError: true, stuck: true },
};

/** Persisted chat timeline entry of a controlled session. seq is assigned by the caller (previous max + 1). */
export type ChatItem = { seq: number; ts: number } & (
  /** undelivered: the prompt never reached the CLI (dropped before its process started or after it died). */
  | { kind: 'user'; text: string; truncated?: true; undelivered?: true; handoffCapture?: true }
  /** Legacy provider warnings are stored as assistant items with a warning marker. */
  | { kind: 'assistant'; text: string; truncated?: true; notice?: 'warning'; handoffCapture?: true }
  | { kind: 'tool'; toolUseId: string; name: string; summary: string; editedFiles?: string[] }
  | { kind: 'toolResult'; toolUseId: string; ok: boolean; text: string; truncated?: true; editedFiles?: string[] }
  | { kind: 'approval'; approvalId: string; tool: string; summary: string; decision: 'allow' | 'allowSession' | 'deny' | 'answer' | 'cancelled' }
  | { kind: 'turn'; ok: boolean; interrupted: boolean; durationMs: number | null; costUsd: number | null }
  | { kind: 'notice'; code: 'exited' | 'resumed' | 'forked' | 'spawnFailed' | 'resumeFailed' | 'selfHandoff' | 'versionMismatch' | 'warning'; detail?: string }
  | { kind: 'notice'; code: 'sendFailed'; error?: CtlError; detail?: string }
);
