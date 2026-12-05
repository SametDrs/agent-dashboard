import { useState } from 'react';
import { APP_NAME } from '@shared/appInfo';
import { Mascot } from '../mascots';
import { isLive } from './AgentCard';
import { LimitCards, type LimitCardsProps } from './LimitCards';
import { useT } from '../i18n';
import { activateOnKey, contextColor, formatContext, formatStart, groupSessions, providerName } from './SessionGrid';
import type { SessionEntry } from './SessionGrid';

export type SidebarFilterSource = 'settings' | 'workspaces' | 'none';

interface SidebarProps {
  /** Active reader entries filtered against the open controlled sessions. */
  active: SessionEntry[];
  filter: { source: SidebarFilterSource; folders: string[] };
  hidden: number;
  selected: string | null;
  connected: boolean;
  limits: LimitCardsProps;
  onPick: (id: string | null) => void;
  onSettings: () => void;
  showingChat: boolean;
}

function SidebarSession({ entry, selected, onPick }: Pick<SidebarProps, 'selected' | 'onPick'> & { entry: SessionEntry }) {
  const t = useT();
  const { session, agents } = entry;
  const { id, provider, model, project, startedAt, contextPct } = session;
  const running = agents.filter(isLive).length;
  const warning = agents.some(agent => agent.status === 'stuck' || agent.status === 'err');
  const pick = () => onPick(id);
  return (
    <div className={`sess${selected === id ? ' on' : ''}`} data-s={id} role="button" tabIndex={0}
      aria-current={selected === id ? 'page' : undefined} onClick={pick} onKeyDown={event => activateOnKey(event, pick)}>
      <Mascot provider={provider} />
      <div style={{ minWidth: 0 }}>
        <div className="t">{project || '—'}{warning && <> <span style={{ color: 'var(--color-warning)' }}>•</span></>}</div>
        <div className="s">{providerName[provider]} · <span className="mono">{model ?? '—'}</span> · {formatStart(startedAt, t('locale'))}</div>
        <div className="ctx" aria-label={formatContext(contextPct)}>
          <div style={{ width: `${contextPct ?? 0}%`, background: contextColor(contextPct) }} />
        </div>
      </div>
      <span className={running ? 'badge hot' : 'badge'}>{running ? `${running}/` : ''}{agents.length}</span>
    </div>
  );
}

/** Fixed above the modal backdrop (see .pendbadge), so it stays visible in Settings and every other view. */
export function PendingBadge({ count, onOpen }: { count: number; onOpen: () => void }) {
  const t = useT();
  if (count <= 0) return null;
  return <button type="button" className="pendbadge" aria-label={t('sidebar.pending', { n: count })} onClick={onOpen}>⚠ {count}</button>;
}

export function Sidebar({ active, filter, hidden, selected, connected, limits, onPick, onSettings, showingChat }: SidebarProps) {
  const t = useT();
  const [collapsed, setCollapsed] = useState(() => new Set<string>());
  const activeAgents = active.flatMap(entry => entry.agents);
  const pickAll = () => onPick(null);
  const allSelected = selected === null && !showingChat;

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
        <b>{APP_NAME}</b>
        <span className="live-pill" role="img" aria-label={connected ? t('sidebar.connected') : t('sidebar.disconnected')} style={connected ? undefined : { color: 'var(--color-text-subtle)' }}>
          <i style={connected ? undefined : { background: 'var(--color-text-subtle)', animation: 'none' }} />
        </span>
      </div>
      <div className="sec">
        <div className={`sess all${allSelected ? ' on' : ''}`} data-s="all" role="button" tabIndex={0}
          aria-current={allSelected ? 'page' : undefined} onClick={pickAll} onKeyDown={event => activateOnKey(event, pickAll)}>
          <div className="mascot">∑</div>
          <div><div className="t">{t('sidebar.all')}</div><div className="s" id="allsub">{t('sidebar.summary', { sessions: active.length, agents: activeAgents.length })}</div></div>
          <span className="badge hot" id="allhot">{activeAgents.filter(isLive).length}</span>
        </div>
        <button type="button" className="side-btn" onClick={onSettings}>
          {t(`sidebar.filter.${filter.source}`, { n: filter.folders.length })}
          {hidden > 0 && <> · {t('sidebar.hidden', { n: hidden })}</>}
        </button>
      </div>
      <div className="sec" id="active">
        {Array.from(groupSessions(active), ([key, { workspace, entries }]) => (
          <div className={collapsed.has(key) ? 'wsg col' : 'wsg'} key={key}>
            <div className="wsh" data-ws={workspace} role="button" tabIndex={0} aria-expanded={!collapsed.has(key)}
              onClick={() => toggle(key)} onKeyDown={event => activateOnKey(event, () => toggle(key))}>
              <span className="car">▾</span>📁 <span className="mono">{workspace}</span><em>{entries.length}</em>
            </div>
            <div className="wsl">
              {entries.map(entry => <SidebarSession key={entry.session.id} entry={entry} selected={selected} onPick={onPick} />)}
            </div>
          </div>
        ))}
      </div>
      <LimitCards {...limits} variant="compact" />
      <div className="side-foot">
        <button type="button" className="side-btn" onClick={onSettings}>⚙ {t('sidebar.settings')} <kbd>,</kbd></button>
        <div className="ws">{t(connected ? 'sidebar.connected' : 'sidebar.disconnected')}</div>
      </div>
    </aside>
  );
}
