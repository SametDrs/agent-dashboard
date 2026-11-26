import { useState } from 'react';
import { Mascot } from '../mascots';
import { dashboardSocketUrl } from '../ws';
import { isLive } from './AgentCard';
import { activateOnKey, contextColor, formatContext, formatStart, groupSessions, providerName } from './SessionGrid';
import type { SessionEntry } from './SessionGrid';

interface SidebarProps {
  active: SessionEntry[];
  ended: SessionEntry[];
  selected: string | null;
  connected: boolean;
  latencyMs: number | null;
  onPick: (id: string | null) => void;
}

function SidebarSession({ entry, selected, onPick }: Pick<SidebarProps, 'selected' | 'onPick'> & { entry: SessionEntry }) {
  const { session, agents } = entry;
  const { id, provider, model, project, startedAt, contextPct, active } = session;
  const running = agents.filter(isLive).length;
  const warning = agents.some(agent => agent.status === 'stuck' || agent.status === 'err');
  const pick = () => onPick(id);
  return (
    <div className={`sess${active ? '' : ' ended'}${selected === id ? ' on' : ''}`} data-s={id} role="button" tabIndex={0}
      aria-current={selected === id ? 'page' : undefined} onClick={pick} onKeyDown={event => activateOnKey(event, pick)}>
      <Mascot provider={provider} />
      <div style={{ minWidth: 0 }}>
        <div className="t">{project || '—'}{warning && <> <span style={{ color: 'var(--warn)' }}>•</span></>}</div>
        <div className="s">{providerName[provider]} · {model ?? '—'} · {formatStart(startedAt)}</div>
        {active && <div className="ctx" aria-label={formatContext(contextPct)}>
          <div style={{ width: `${contextPct ?? 0}%`, background: contextColor(contextPct) }} />
        </div>}
      </div>
      <span className={running ? 'badge hot' : 'badge'}>{running ? `${running}/` : ''}{agents.length}</span>
    </div>
  );
}

export function Sidebar({ active, ended, selected, connected, latencyMs, onPick }: SidebarProps) {
  const [collapsed, setCollapsed] = useState(() => new Set<string>());
  const activeAgents = active.flatMap(entry => entry.agents);
  const pickAll = () => onPick(null);
  const socketOrigin = new URL(dashboardSocketUrl()).origin;

  function toggle(key: string) {
    setCollapsed(current => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  return (
    <aside className="side">
      <div className="brand">
        <b>Agent Dashboard</b>
        <span className="live-pill" style={connected ? undefined : { color: 'var(--dim)' }}>
          <i style={connected ? undefined : { background: 'var(--dim)', animation: 'none' }} />
          <span id="lat">{latencyMs ?? '—'}</span>{latencyMs === null ? '' : 'ms'}
        </span>
      </div>
      <div className="sec">
        <div className={`sess all${selected === null ? ' on' : ''}`} data-s="all" role="button" tabIndex={0}
          aria-current={selected === null ? 'page' : undefined} onClick={pickAll} onKeyDown={event => activateOnKey(event, pickAll)}>
          <div className="mascot">∑</div>
          <div><div className="t">Tüm oturumlar</div><div className="s" id="allsub">{active.length} aktif · {activeAgents.length} ajan</div></div>
          <span className="badge hot" id="allhot">{activeAgents.filter(isLive).length}</span>
        </div>
      </div>
      <div className="sec" id="active">
        <h4>Aktif oturumlar <span id="actn">{active.length}</span></h4>
        {Array.from(groupSessions(active), ([key, { workspace, entries }]) => (
          <div className={collapsed.has(key) ? 'wsg col' : 'wsg'} key={key}>
            <div className="wsh" data-ws={workspace} role="button" tabIndex={0} aria-expanded={!collapsed.has(key)}
              onClick={() => toggle(key)} onKeyDown={event => activateOnKey(event, () => toggle(key))}>
              <span className="car">▾</span>📁 {workspace}<em>{entries.length}</em>
            </div>
            <div className="wsl">
              {entries.map(entry => <SidebarSession key={entry.session.id} entry={entry} selected={selected} onPick={onPick} />)}
            </div>
          </div>
        ))}
      </div>
      <div className="sec" id="ended">
        <h4>Bugün kapanan <span id="endn">{ended.length}</span></h4>
        {ended.map(entry => <SidebarSession key={entry.session.id} entry={entry} selected={selected} onPick={onPick} />)}
      </div>
      <div className="side-foot">
        <button type="button" className="side-btn" disabled>▣ Mini mod <kbd>M</kbd></button>
        <button type="button" className="side-btn" disabled>⚙ Ayarlar <kbd>,</kbd></button>
        <div className="ws">{socketOrigin} · {connected ? 'bağlı' : 'bağlantı yok'}</div>
      </div>
    </aside>
  );
}
