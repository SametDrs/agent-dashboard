import { Fragment } from 'react';
import type { KeyboardEvent } from 'react';
import type { Agent, AgentStatus, ControlledSession, Session } from '@shared/types';
import { Mascot } from '../mascots';
import { formatTokens } from './AgentCard';
import { useT } from '../i18n';
import { EmptyState } from './ui/State';

export interface SessionEntry {
  session: Session;
  agents: Agent[];
  virtual?: boolean;
}

export const providerName = { claude: 'Claude', codex: 'Codex', agy: 'agy' };
export function formatStart(startedAt: number, locale = 'en-US') {
  return startedAt > 0 ? new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(startedAt) : '—';
}

export function formatContext(value: number | null) {
  return value === null ? '—' : `${value}%`;
}

export function contextColor(value: number | null) {
  if (value === null) return undefined;
  return value >= 80 ? 'var(--color-danger)' : value >= 60 ? 'var(--color-warning)' : 'var(--color-success)';
}

export function projectName(cwd: string | null) {
  return cwd?.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || '—';
}

export function workspaceKey(workspace: string) {
  return /^[a-z]:|^\/\/|\\/i.test(workspace) ? workspace.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase() : workspace;
}

export function groupSessions(entries: SessionEntry[]) {
  const groups = new Map<string, { workspace: string; entries: SessionEntry[] }>();
  for (const entry of entries) {
    const workspace = entry.session.workspace || '—';
    const key = workspaceKey(workspace);
    const group = groups.get(key);
    if (group) group.entries.push(entry);
    else groups.set(key, { workspace, entries: [entry] });
  }
  return groups;
}

export function activateOnKey(event: KeyboardEvent, activate: () => void) {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    activate();
  }
}

export function countStatuses(agents: Agent[]): Record<AgentStatus, number> {
  const counts = { run: 0, stuck: 0, done: 0, err: 0 };
  for (const agent of agents) counts[agent.status]++;
  return counts;
}

const stateOrder = ['err', 'stuck', 'run', 'done'] as const;
const statusCounts: [AgentStatus, string, 'status.run' | 'status.stuckShort' | 'status.done' | 'status.err'][] = [
  ['run', 'var(--color-success)', 'status.run'],
  ['stuck', 'var(--color-warning)', 'status.stuckShort'],
  ['done', 'var(--color-info)', 'status.done'],
  ['err', 'var(--color-danger)', 'status.err'],
];

/** reader session id -> controlled session id, for sessions this app started. */
export type ControlledLinks = ReadonlyMap<string, string>;

/** Maps the provider and native id of each open controlled session to its app id. */
export function controlledLinks(controlled: readonly ControlledSession[]): ControlledLinks {
  return new Map(
    controlled
      .filter(item => item.endedAt === null && item.nativeId !== '')
      .map(item => [`${item.provider}:${item.nativeId}`, item.id] as const),
  );
}

function SessionCard({ entry, onPick, controlledId, onPickChat }: {
  entry: SessionEntry; onPick: (id: string) => void; controlledId?: string; onPickChat?: (id: string) => void;
}) {
  const t = useT();
  const { session, agents } = entry;
  const { id, provider, model, project, contextPct, startedAt, tokens } = session;
  const count = countStatuses(agents);
  const state = stateOrder.find(status => count[status]) ?? 'done';
  const pick = () => (controlledId && onPickChat ? onPickChat(controlledId) : onPick(id));
  return (
    <div className={`card ${provider} ${state}`} role="button" tabIndex={0} onClick={pick} onKeyDown={event => activateOnKey(event, pick)}>
      <div className="head">
        <Mascot provider={provider} />
        <div>
          <div className="prov">{providerName[provider]} · <span className="mono">{model ?? '—'}</span></div>
          <div className="task">{project || '—'}{controlledId && <> <span className="badge ctlbadge">{t('session.controlled')}</span></>}</div>
        </div>
        <span className={count.run ? 'badge hot' : 'badge'}>{t('session.agents', { n: agents.length })}</span>
      </div>
      <div className="scount">
        {statusCounts.map(([status, color, label]) => count[status] > 0 && (
          <span key={status}><i style={{ background: color }} />{count[status]} {t(label)}</span>
        ))}
        {!agents.length && <span>{t('session.none')}</span>}
      </div>
      <div className="sctx"><div style={{ width: `${contextPct ?? 0}%`, background: contextColor(contextPct) }} /></div>
      <div className="foot">
        <span>{t('session.footer', { context: formatContext(contextPct), start: formatStart(startedAt, t('locale')) })}</span>
        <span>{t('session.input', { tokens: formatTokens(tokens?.input ?? null) })}</span>
      </div>
    </div>
  );
}

export function SessionGrid({ entries, onPick, controlled, onPickChat }: {
  entries: SessionEntry[]; onPick: (id: string) => void; controlled?: ControlledLinks; onPickChat?: (id: string) => void;
}) {
  const t = useT();
  return (
    <section className="grid" id="grid">
      {!entries.length && <EmptyState live title={t('sessions.empty')} />}
      {Array.from(groupSessions(entries), ([key, { workspace, entries }]) => (
        <Fragment key={key}>
          <div className="gh">📁 <span className="mono">{workspace}</span></div>
          {entries.map(entry => <SessionCard key={entry.session.id} entry={entry} onPick={onPick}
            controlledId={controlled?.get(entry.session.id)} onPickChat={onPickChat} />)}
        </Fragment>
      ))}
    </section>
  );
}
