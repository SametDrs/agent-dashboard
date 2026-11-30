import { Fragment } from 'react';
import type { KeyboardEvent } from 'react';
import type { Agent, AgentStatus, Session } from '@shared/types';
import { Mascot } from '../mascots';
import { formatTokens } from './AgentCard';

export interface SessionEntry {
  session: Session;
  agents: Agent[];
  virtual?: boolean;
}

export const providerName = { claude: 'Claude', codex: 'Codex', agy: 'agy' };
const time = new Intl.DateTimeFormat('tr-TR', { hour: '2-digit', minute: '2-digit' });

export function formatStart(startedAt: number) {
  return startedAt > 0 ? time.format(startedAt) : '—';
}

export function formatContext(value: number | null) {
  return value === null ? '—' : `${value}%`;
}

export function contextColor(value: number | null) {
  if (value === null) return undefined;
  return value >= 80 ? 'var(--err)' : value >= 60 ? 'var(--warn)' : 'var(--run)';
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
const statusCounts: [AgentStatus, string, string][] = [
  ['run', 'var(--run)', 'çalışıyor'],
  ['stuck', 'var(--warn)', 'takıldı'],
  ['done', 'var(--done)', 'bitti'],
  ['err', 'var(--err)', 'hata'],
];

function SessionCard({ entry, onPick }: { entry: SessionEntry; onPick: (id: string) => void }) {
  const { session, agents } = entry;
  const { id, provider, model, project, contextPct, startedAt, tokens } = session;
  const count = countStatuses(agents);
  const state = stateOrder.find(status => count[status]) ?? 'done';
  const pick = () => onPick(id);
  return (
    <div className={`card ${provider} ${state}`} role="button" tabIndex={0} onClick={pick} onKeyDown={event => activateOnKey(event, pick)}>
      <div className="head">
        <Mascot provider={provider} />
        <div>
          <div className="prov">{providerName[provider]} · {model ?? '—'}</div>
          <div className="task">{project || '—'}</div>
        </div>
        <span className={count.run ? 'badge hot' : 'badge'}>{agents.length} ajan</span>
      </div>
      <div className="scount">
        {statusCounts.map(([status, color, label]) => count[status] > 0 && (
          <span key={status}><i style={{ background: color }} />{count[status]} {label}</span>
        ))}
        {!agents.length && <span>alt ajan yok</span>}
      </div>
      <div className="sctx"><div style={{ width: `${contextPct ?? 0}%`, background: contextColor(contextPct) }} /></div>
      <div className="foot">
        <span>bağlam {formatContext(contextPct)} · başlangıç {formatStart(startedAt)}</span>
        <span>{formatTokens(tokens?.input ?? null)} giriş</span>
      </div>
    </div>
  );
}

export function SessionGrid({ entries, onPick }: { entries: SessionEntry[]; onPick: (id: string) => void }) {
  return (
    <section className="grid" id="grid">
      {Array.from(groupSessions(entries), ([key, { workspace, entries }]) => (
        <Fragment key={key}>
          <div className="gh">📁 {workspace}</div>
          {entries.map(entry => <SessionCard key={entry.session.id} entry={entry} onPick={onPick} />)}
        </Fragment>
      ))}
    </section>
  );
}
