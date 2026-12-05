import type { AgentState, EventKind, NotifyKind, Provider } from '@shared/types';
import type { TrayState } from '@shared/notifyIpc';
import { APP_DISPLAY_NAME } from '@shared/appInfo';
import type { MessageKey, T } from './i18n';

export interface NotifyInput {
  pending: { id: string; sessionId: string; summary: string }[];
  runs: { id: string; state: AgentState; role: string; provider: Provider; sessionId?: string | null }[];
}
export type NotifyTarget = { type: 'approval'; sessionId: string; approvalId: string } | { type: 'agentRun'; id: string } | { type: 'agent'; id: string };
type Text = { key: MessageKey; vars?: Record<string, string | number> };
export interface NotifyIntent { id: string; kind: NotifyKind; title: Text; body: Text; target: NotifyTarget }

const providerName: Record<Provider, string> = { claude: 'Claude', codex: 'Codex', agy: 'agy' };
const eventKinds: Partial<Record<EventKind, NotifyKind>> = { done: 'agentDone', err: 'agentError', stuck: 'stuck' };
const titles: Record<NotifyKind, MessageKey> = {
  approval: 'notify.approval.title', agentDone: 'notify.agentDone.title', agentError: 'notify.agentError.title', stuck: 'notify.stuck.title',
};
/** Event ids must stay unique across calls, or main drops them as repeats. */
let eventSeq = 0;

/** Notification ids travel over IPC with a strict charset and length cap. */
function safeId(id: string): string {
  return id.replace(/[^A-Za-z0-9:_.-]/g, '_').slice(0, 128);
}

/** A bounded, charset-safe id part; long values keep a hash so distinct ids stay distinct and suffixes survive. */
function idPart(value: string): string {
  const clean = value.replace(/[^A-Za-z0-9:_.-]/g, '_');
  if (clean.length <= 40) return clean;
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619) >>> 0;
  return `${clean.slice(0, 24)}_${hash.toString(36)}`;
}

function eventBody(msg: string): Text {
  try {
    const e = JSON.parse(msg) as Record<string, unknown> | null;
    if (e && typeof e === 'object' && e['k'] === 'agent' && typeof e['task'] === 'string' && typeof e['provider'] === 'string'
      && Object.hasOwn(providerName, e['provider']) && (e['status'] === 'done' || e['status'] === 'err' || e['status'] === 'stuck')) {
      return { key: `event.agent.${e['status']}`, vars: { provider: providerName[e['provider'] as Provider], task: e['task'] } };
    }
  } catch { /* plain text */ }
  return { key: 'notify.raw', vars: { text: msg } };
}

/**
 * Which OS notifications a store update or event should raise. `prev === null` (the first snapshot after a
 * load or reconnect) raises nothing, so a reload never replays old approvals. Main decides whether to show them.
 */
export function planNotifications(
  prev: NotifyInput | null, next: NotifyInput, events: { kind: EventKind; msg: string; agentId: string | null }[],
  prefs: Record<NotifyKind, boolean>,
): NotifyIntent[] {
  if (!prev) return [];
  const intents: NotifyIntent[] = [];
  const add = (intent: NotifyIntent) => { if (prefs[intent.kind] !== false) intents.push(intent); };
  const known = new Set(prev.pending.map(item => item.id));
  for (const item of next.pending) {
    if (known.has(item.id)) continue;
    add({ id: safeId(`approval:${idPart(item.id)}`), kind: 'approval', title: { key: titles.approval },
      body: { key: 'notify.approval.body', vars: { summary: item.summary } },
      target: { type: 'approval', sessionId: item.sessionId, approvalId: item.id } });
  }
  const before = new Map(prev.runs.map(run => [run.id, run.state]));
  for (const run of next.runs) {
    if (run.state !== 'completed' && run.state !== 'failed') continue;
    if (before.get(run.id) === run.state) continue;
    const kind: NotifyKind = run.state === 'completed' ? 'agentDone' : 'agentError';
    add({ id: safeId(`run:${idPart(run.id)}:${run.state}`), kind, title: { key: titles[kind] },
      body: { key: 'notify.run.body', vars: { role: run.role, provider: providerName[run.provider] } },
      target: { type: 'agentRun', id: run.id } });
  }
  for (const event of events) {
    const kind = eventKinds[event.kind];
    if (!kind) continue; // limit warnings stay in-app
    // A controlled subagent already notifies through its run state change.
    if (event.agentId && event.kind !== 'stuck' && next.runs.some(run => run.id === event.agentId || run.sessionId === event.agentId)) continue;
    const n = ++eventSeq;
    add({ id: safeId(`event:${idPart(event.agentId ?? 'none')}:${event.kind}:${n}`), kind, title: { key: titles[kind] },
      body: eventBody(event.msg), target: { type: 'agent', id: event.agentId ?? '' } });
  }
  return intents;
}

export function trayState(pendingCount: number, t: T): TrayState {
  const pending = Math.max(0, Math.min(9999, Math.trunc(pendingCount)));
  return {
    pending,
    tooltip: (pending ? t('tray.tooltipPending', { app: APP_DISPLAY_NAME, n: pending }) : t('tray.tooltip', { app: APP_DISPLAY_NAME })).slice(0, 120),
    showLabel: t('tray.show').slice(0, 40), quitLabel: t('tray.quit').slice(0, 40),
  };
}
