import { useState } from 'react';
import { APP_NAME } from '@shared/appInfo';
import type { ControlledSession } from '@shared/types';
import { Mascot } from '../mascots';
import { isLive } from './AgentCard';
import { useT } from '../i18n';
import { activateOnKey, contextColor, formatContext, formatStart, groupSessions, projectName, providerName } from './SessionGrid';
import type { SessionEntry } from './SessionGrid';

interface SidebarProps {
  active: SessionEntry[];
  selected: string | null;
  connected: boolean;
  onPick: (id: string | null) => void;
  onSettings: () => void;
  controlled?: ControlledSession[];
  selectedChat?: string | null;
  onPickChat?: (id: string) => void;
  onNew?: () => void;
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
        <div className="t">{project || '—'}{warning && <> <span style={{ color: 'var(--warn)' }}>•</span></>}</div>
        <div className="s">{providerName[provider]} · {model ?? '—'} · {formatStart(startedAt, t('locale'))}</div>
        <div className="ctx" aria-label={formatContext(contextPct)}>
          <div style={{ width: `${contextPct ?? 0}%`, background: contextColor(contextPct) }} />
        </div>
      </div>
      <span className={running ? 'badge hot' : 'badge'}>{running ? `${running}/` : ''}{agents.length}</span>
    </div>
  );
}

function ControlledItem({ session, selected, onPick }: { session: ControlledSession; selected: boolean; onPick: (id: string) => void }) {
  const t = useT();
  const pick = () => onPick(session.id);
  const status = t(`chat.status.${session.status}`);
  return (
    <div className={`sess ctl ${session.provider}${selected ? ' on' : ''}`} data-c={session.id} role="button" tabIndex={0}
      aria-current={selected ? 'page' : undefined} onClick={pick} onKeyDown={event => activateOnKey(event, pick)}>
      <Mascot provider={session.provider} />
      <div style={{ minWidth: 0 }}>
        <div className="t">{session.title || projectName(session.cwd)}</div>
        <div className="s">{providerName[session.provider]} · {projectName(session.cwd)}</div>
      </div>
      <span className={`cdot ${session.status}`} role="img" aria-label={status} title={status} />
    </div>
  );
}

/** Fixed above the modal backdrop (see .pendbadge), so it stays visible in Settings and every other view. */
export function PendingBadge({ count, onOpen }: { count: number; onOpen: () => void }) {
  const t = useT();
  if (count <= 0) return null;
  return <button type="button" className="pendbadge" aria-label={t('sidebar.pending', { n: count })} onClick={onOpen}>⚠ {count}</button>;
}

export function Sidebar({ active, selected, connected, onPick, onSettings, controlled = [], selectedChat = null, onPickChat, onNew }: SidebarProps) {
  const t = useT();
  const [collapsed, setCollapsed] = useState(() => new Set<string>());
  const activeAgents = active.flatMap(entry => entry.agents);
  const pickAll = () => onPick(null);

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
        <span className="live-pill" role="img" aria-label={connected ? t('sidebar.connected') : t('sidebar.disconnected')} style={connected ? undefined : { color: 'var(--dim)' }}>
          <i style={connected ? undefined : { background: 'var(--dim)', animation: 'none' }} />
        </span>
      </div>
      <div className="sec">
        <div className={`sess all${selected === null && selectedChat === null ? ' on' : ''}`} data-s="all" role="button" tabIndex={0}
          aria-current={selected === null && selectedChat === null ? 'page' : undefined} onClick={pickAll} onKeyDown={event => activateOnKey(event, pickAll)}>
          <div className="mascot">∑</div>
          <div><div className="t">{t('sidebar.all')}</div><div className="s" id="allsub">{t('sidebar.summary', { sessions: active.length, agents: activeAgents.length })}</div></div>
          <span className="badge hot" id="allhot">{activeAgents.filter(isLive).length}</span>
        </div>
      </div>
      <div className="sec">
        {onNew && <button type="button" className="side-btn newbtn" disabled={!connected} onClick={onNew}>+ {t('sidebar.new')}</button>}
        {controlled.length > 0 && onPickChat && (
          <div className="ctl-list" id="controlled">
            <h5>{t('sidebar.controlled')}</h5>
            {controlled.map(session => <ControlledItem key={session.id} session={session} selected={selectedChat === session.id} onPick={onPickChat} />)}
          </div>
        )}
      </div>
      <div className="sec" id="active">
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
      <div className="side-foot">
        <button type="button" className="side-btn" onClick={onSettings}>⚙ {t('sidebar.settings')} <kbd>,</kbd></button>
        <div className="ws">{t(connected ? 'sidebar.connected' : 'sidebar.disconnected')}</div>
      </div>
    </aside>
  );
}
