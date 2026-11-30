export type Provider = 'claude' | 'codex' | 'agy';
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
export interface Session {
  id: string;                 // `${provider}:${nativeId}`
  provider: Provider; model: string | null;
  project: string; workspace: string; cwd: string;
  startedAt: number; active: boolean; endedAt: number | null;
  contextPct: number | null; tokens: Tokens | null; agentIds: string[];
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
export interface DailyTokens { day: string; claude: number; codex: number; agy: number } // day = 'YYYY-MM-DD' local
export interface ServerSettings {
  stuckMinutes: number; limitPct: number; agyIntervalMin: number; agyOnlyWhenRunning: boolean;
  projectsRoot: string;          // '' = no filter
  language: 'en' | 'tr'; statuslineBridge: boolean;
}
export type EventKind = 'done' | 'err' | 'stuck' | 'limit';
export type LimitKey = 'claude.fiveHour' | 'claude.weekly' | 'codex.fiveHour' | 'codex.weekly'
  | 'agy.geminiFiveHour' | 'agy.geminiWeekly' | 'agy.argonWeekly';
/** Language-neutral toast text. Core JSON-encodes it into the event `msg`; the renderer translates it. */
export type EventText =
  | { k: 'agent'; provider: Provider; task: string; status: 'done' | 'err' | 'stuck' }
  | { k: 'limit'; window: LimitKey; pct: number };
/** Stable value of `Limits.agy.error` when the /usage output lacks the Gemini windows. */
export const AGY_INCOMPLETE = 'agy:incomplete';
export type ServerMsg =
  | { type: 'snapshot'; sessions: Session[]; agents: Agent[]; limits: Limits; daily: DailyTokens[]; settings: ServerSettings }
  | { type: 'session'; session: Session } | { type: 'sessionRemoved'; id: string }
  | { type: 'agent'; agent: Agent } | { type: 'limits'; limits: Limits }
  | { type: 'event'; kind: EventKind; msg: string /* JSON of EventText */; agentId: string | null }
  // reset: replace the held lines (subscribe, transcript replaced, lines changed in place);
  // older: prepend a page requested with 'older'; neither: append lines after the last seq.
  | { type: 'conv'; targetId: string; lines: ConvLine[]; older: boolean; reset: boolean; hasMore: boolean; requestId?: number }
  | { type: 'diff'; targetId: string; files: FileDiff[] }
  | { type: 'daily'; daily: DailyTokens[] } | { type: 'settings'; settings: ServerSettings };
export type ClientMsg =
  | { type: 'subscribe'; targetId: string } | { type: 'unsubscribe'; targetId: string }
  | { type: 'older'; targetId: string; beforeSeq: number; requestId?: number }
  | { type: 'settings'; settings: ServerSettings } | { type: 'refreshAgy' };
export const DEFAULT_SETTINGS: ServerSettings = {
  stuckMinutes: 5, limitPct: 80, agyIntervalMin: 2, agyOnlyWhenRunning: true,
  projectsRoot: '', language: 'en', statuslineBridge: false,
};

/** Persisted chat timeline entry of a controlled session. seq is assigned by the caller (previous max + 1). */
export type ChatItem = { seq: number; ts: number } & (
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string; truncated?: true }
  | { kind: 'tool'; toolUseId: string; name: string; summary: string }
  | { kind: 'toolResult'; toolUseId: string; ok: boolean; text: string; truncated?: true }
  | { kind: 'approval'; approvalId: string; tool: string; summary: string; decision: 'allow' | 'allowSession' | 'deny' | 'answer' | 'cancelled' }
  | { kind: 'turn'; ok: boolean; interrupted: boolean; durationMs: number | null; costUsd: number | null }
  | { kind: 'notice'; code: 'exited' | 'resumed' | 'forked' | 'spawnFailed'; detail?: string }
);
