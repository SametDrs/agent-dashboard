import { useState } from 'react';
import type { AgentStatus } from '@shared/types';
import { AgentCard, isLive } from './AgentCard';
import { countStatuses, projectName, type SessionEntry } from './SessionGrid';
import type { TerminalTab } from './Terminal';

const tabs = [
  ['run', 'Çalışan'],
  ['stuck', 'Takılan'],
  ['done', 'Biten'],
  ['err', 'Hatalı'],
  ['all', 'Tümü'],
] as const;

export function AgentGrid({ entry, now, today, onOpen }: {
  entry: SessionEntry;
  now: number;
  today: number | null;
  onOpen: (id: string, tab: TerminalTab) => void;
}) {
  const [tab, setTab] = useState<AgentStatus | 'all'>('all');
  const { session, agents, virtual } = entry;
  const statuses = countStatuses(agents);
  const counts = { ...statuses, run: statuses.run + statuses.stuck, all: agents.length };
  const filtered = agents.filter(agent => tab === 'all' || (tab === 'run' ? isLive(agent) : agent.status === tab));

  return (
    <>
      <div className="toolbar" id="toolbar">
        <div className="tabs" id="tabs">
          {tabs.map(([key, label]) => (
            <button key={key} type="button" className={tab === key ? 'on' : ''} aria-pressed={tab === key} onClick={() => setTab(key)}>
              {label}<em>{counts[key]}</em>
            </button>
          ))}
        </div>
        <div className="meta2">bugün: <span id="today">{today === null ? '—' : (today / 1000).toFixed(1)}</span>{today === null ? ' token' : 'k token'}</div>
      </div>
      <section className="grid" id="grid">
        {filtered.length ? filtered.map(agent => (
          <AgentCard key={agent.id} agent={agent} now={now} project={virtual ? projectName(agent.cwd) : session.project || '—'}
            onOpen={tab => onOpen(agent.id, tab)} />
        )) : <div className="empty">Bu filtrede ajan yok.</div>}
      </section>
    </>
  );
}
