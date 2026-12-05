import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { APP_NAME } from '@shared/appInfo';
import { Mascot } from '../mascots';
import { isLive } from './AgentCard';
import { LimitCards, type LimitCardsProps } from './LimitCards';
import { useT } from '../i18n';
import { NARROW_QUERY, useMediaQuery } from '../theme/useMediaQuery';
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
  /** Pending approvals across sessions; the rail shows the count at the narrow breakpoint. */
  pendingCount?: number;
  onPending?: () => void;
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

/** In the top bar next to the Layout button, wide windows only (the rail shows the count at the narrow breakpoint); below modal layers. */
export function PendingBadge({ count, onOpen }: { count: number; onOpen: () => void }) {
  const t = useT();
  if (count <= 0) return null;
  return <button type="button" className="pendbadge" aria-label={t('sidebar.pending', { n: count })} onClick={onOpen}>⚠ {count}</button>;
}

function railState(entry: SessionEntry): 'run' | 'warn' | 'idle' {
  if (entry.agents.some(agent => agent.status === 'stuck' || agent.status === 'err')) return 'warn';
  return entry.agents.some(isLive) ? 'run' : 'idle';
}

/** Full sidebar above 900 px; at the narrow breakpoint a 56 px rail whose "Sessions" toggle opens the sidebar as an overlay. */
export function Sidebar(props: SidebarProps) {
  const t = useT();
  const narrow = useMediaQuery(NARROW_QUERY);
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const rail = useRef<HTMLElement>(null);
  const restoreFocus = useRef(false);
  const { active, selected, connected, onPick, onSettings, pendingCount = 0, onPending } = props;
  const expanded = narrow && open;

  // A wide window drops the overlay state, so narrowing again does not reopen it.
  useEffect(() => { if (!narrow) setOpen(false); }, [narrow]);

  // The rail is inert behind the overlay; focus returns to the toggle only after inert is gone.
  useLayoutEffect(() => {
    rail.current?.toggleAttribute('inert', expanded);
    if (!expanded && restoreFocus.current) toggle.current?.focus();
    restoreFocus.current = false;
  }, [expanded]);

  function closeOverlay() {
    restoreFocus.current = true;
    setOpen(false);
  }

  useEffect(() => {
    if (!expanded) return;
    const focusables = () => Array.from(overlay.current?.querySelectorAll<HTMLElement>('[tabindex="0"],button:not(:disabled)') ?? []);
    focusables()[0]?.focus();
    const close = closeOverlay;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); close(); return; }
      if (event.key !== 'Tab') return;
      const items = focusables();
      if (!items.length) return;
      const [first, last] = [items[0], items[items.length - 1]];
      const inside = overlay.current?.contains(document.activeElement);
      if (!inside || (event.shiftKey ? document.activeElement === first : document.activeElement === last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    };
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (overlay.current?.contains(target) || toggle.current?.contains(target))) return;
      close();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointer);
    };
  }, [expanded]);

  if (!narrow) return <SidebarPanel {...props} />;
  const pick = (id: string | null) => { closeOverlay(); onPick(id); };
  return <>
    <aside className="side-rail" ref={rail} aria-label={t('sidebar.rail')}>
      <b className="rail-brand" role="img" aria-label={APP_NAME} title={APP_NAME}>
        {APP_NAME.split('-').map(word => word[0]).join('').toUpperCase()}
        <i className={connected ? 'rail-dot run' : 'rail-dot'} aria-hidden="true" />
      </b>
      <button type="button" ref={toggle} className="rail-btn" aria-expanded={expanded} aria-controls={expanded ? 'sidebar-overlay' : undefined}
        aria-label={t('sidebar.sessions')} title={t('sidebar.sessions')} onClick={() => setOpen(value => !value)}>☰</button>
      {pendingCount > 0 && <button type="button" className="rail-pend" aria-label={t('sidebar.pending', { n: pendingCount })}
        onClick={onPending}>⚠ {pendingCount}</button>}
      <div className="rail-sessions">
        {active.map(entry => {
          const { id, provider, project } = entry.session;
          return <button type="button" key={id} className={selected === id ? 'rail-sess on' : 'rail-sess'}
            aria-current={selected === id ? 'page' : undefined} aria-label={`${project || '—'} · ${providerName[provider]}`}
            title={project || '—'} onClick={() => onPick(id)}>
            <Mascot provider={provider} size={28} />
            <i className={`rail-dot ${railState(entry)}`} aria-hidden="true" />
          </button>;
        })}
      </div>
      <button type="button" className="rail-btn rail-settings" aria-label={t('sidebar.settings')} title={t('sidebar.settings')}
        onClick={onSettings}>⚙</button>
    </aside>
    {expanded && <div className="side-overlay" id="sidebar-overlay" ref={overlay} role="dialog" aria-modal="true" aria-label={t('sidebar.sessions')}>
      <SidebarPanel {...props} onPick={pick} onSettings={() => { setOpen(false); onSettings(); }} />
    </div>}
  </>;
}

function SidebarPanel({ active, filter, hidden, selected, connected, limits, onPick, onSettings, showingChat }: SidebarProps) {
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
