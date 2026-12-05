import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { Agent, AgentRunView, ControlledSession, ServerSettings, Workspace } from '@shared/types';
import { request } from '../coreStore';
import type { CtlRequest } from '../coreStore';
import { useT } from '../i18n';
import { Mascot } from '../mascots';
import { replyErrorText, requestErrorText } from './ctlError';
import { projectName, providerName } from './SessionGrid';

interface WorkspaceBarProps {
  workspaces: Workspace[];
  sessions: ControlledSession[];
  agentRuns?: AgentRunView[];
  nativeChildren?: Agent[];
  enabledProviders?: ServerSettings['enabledProviders'];
  connected: boolean;
  workspaceId: string | null;
  sessionId: string | null;
  sessionPanelMounted: boolean;
  onWorkspace: (workspaceId: string) => void;
  onSession: (sessionId: string) => void;
  onNew: () => void;
  onHistory: () => void;
}

type WorkspaceCommand = { type: 'ctlWorkspaceRecent' } |
  Extract<CtlRequest, { type: 'ctlWorkspaceAdd' | 'ctlWorkspaceRename' | 'ctlWorkspaceArchive' }>;
type WorkspaceEditor = { type: 'recent'; folders: Workspace[] } | { type: 'rename'; workspaceId: string; name: string };

function navigateTabs(event: KeyboardEvent<HTMLDivElement>) {
  const { key } = event;
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return;
  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="tab"]'));
  const index = tabs.findIndex(tab => tab === event.target);
  if (index < 0) return;
  const step = key === 'ArrowLeft' ? -1 : 1;
  const next = key === 'Home' ? 0 : key === 'End' ? tabs.length - 1 : (index + step + tabs.length) % tabs.length;
  event.preventDefault();
  tabs[next].click();
  tabs[next].focus();
}

export function WorkspaceBar({ workspaces, sessions, agentRuns = [], nativeChildren = [], enabledProviders, connected, workspaceId, sessionId, sessionPanelMounted,
  onWorkspace, onSession, onNew, onHistory }: WorkspaceBarProps): React.JSX.Element {
  const t = useT();
  const [editor, setEditor] = useState<WorkspaceEditor | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const activeRun = useRef<symbol | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<'first' | 'last' | null>(null);
  const folders = workspaces.filter(item => !item.archived);
  const workspace = folders.find(item => item.id === workspaceId);
  const tabs = workspace ? sessions.filter(item => item.workspaceId === workspace.id && !item.parentId) : [];
  const pendingCounts = new Map<string, number>();
  const pendingByRoot = new Map<string, number>();
  const childStatus = new Map<string, { running: number; pending: boolean; stuck: boolean }>();
  function updateChildren(rootId: string, running: boolean, pending: boolean, stuck = false) {
    const previous = childStatus.get(rootId) ?? { running: 0, pending: false, stuck: false };
    childStatus.set(rootId, { running: previous.running + Number(running), pending: previous.pending || pending, stuck: previous.stuck || stuck });
  }
  for (const item of sessions) {
    const rootId = item.parentId ?? item.id;
    pendingByRoot.set(rootId, (pendingByRoot.get(rootId) ?? 0) + item.pending.length);
    if (item.parentId) updateChildren(rootId, item.status === 'running', item.pending.length > 0);
    else if (item.pending.some(approval => approval.kind === 'spawn')) updateChildren(rootId, false, true);
    if (item.workspaceId === null) continue;
    pendingCounts.set(item.workspaceId, (pendingCounts.get(item.workspaceId) ?? 0) + item.pending.length);
  }
  for (const run of agentRuns) {
    if (enabledProviders?.[run.provider] === false) continue;
    const hasSession = sessions.some(item => item.parentId === run.parentId &&
      (item.id === run.sessionId || item.agentId === run.id));
    updateChildren(run.parentId, !hasSession && run.state === 'running', run.state === 'pending-approval');
  }
  for (const item of tabs) {
    if (!item.nativeId) continue;
    for (const child of nativeChildren) {
      if (child.sessionId === `${item.provider}:${item.nativeId}`) {
        const stuck = child.status === 'stuck';
        updateChildren(item.id, child.status === 'run' || stuck, false, stuck);
      }
    }
  }
  const disabled = !connected || busy;
  const recent = editor?.type === 'recent' ? editor.folders : null;
  const rename = editor?.type === 'rename' && editor.workspaceId === workspaceId ? editor : null;
  const name = rename?.name.trim() ?? '';

  useEffect(() => {
    if (!menuOpen) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (menu.current?.contains(target) || menuButton.current?.contains(target))) return;
      setMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    return () => document.removeEventListener('pointerdown', onPointer);
  }, [menuOpen]);

  // A disabled bar has no usable menu items; close the menu and keep focus on its button.
  useEffect(() => {
    if (!disabled || !menuOpen) return;
    const focused = menu.current?.contains(document.activeElement);
    setMenuOpen(false);
    if (focused) menuButton.current?.focus();
  }, [disabled, menuOpen]);

  function menuItems() {
    return Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
  }

  function openMenu(focus: 'first' | 'last') {
    pendingFocus.current = focus;
    setMenuOpen(true);
  }

  useLayoutEffect(() => {
    const focus = pendingFocus.current;
    pendingFocus.current = null;
    if (!menuOpen || !focus) return;
    const items = menuItems();
    items[focus === 'first' ? 0 : items.length - 1]?.focus();
  }, [menuOpen]);

  function closeMenu() {
    setMenuOpen(false);
    menuButton.current?.focus();
  }

  /** Runs a menu action after closing the menu; focus returns to the menu button first. */
  function menuAction(action: () => void) {
    return () => {
      closeMenu();
      action();
    };
  }

  function menuKey(event: KeyboardEvent<HTMLDivElement>) {
    const items = menuItems();
    const index = items.findIndex(item => item === event.target);
    const { key } = event;
    if (key === 'Escape') { event.preventDefault(); closeMenu(); return; }
    if (key === 'Tab') { setMenuOpen(false); return; }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key) || items.length === 0) return;
    event.preventDefault();
    const next = key === 'Home' ? 0 : key === 'End' ? items.length - 1
      : (index + (key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
    items[next].focus();
  }

  useLayoutEffect(() => {
    setEditor(null);
    setError('');
    setBusy(false);
    return () => { activeRun.current = null; };
  }, [workspaceId]);

  function selectWorkspace(id: string) {
    setEditor(null);
    setError('');
    onWorkspace(id);
  }

  async function run(action: WorkspaceCommand | 'pick') {
    if (disabled || activeRun.current !== null) return;
    const runId = Symbol();
    activeRun.current = runId;
    setBusy(true);
    setError('');
    try {
      let command = action;
      if (command === 'pick') {
        const path = await window.core?.pickFolder().catch(() => {
          if (activeRun.current === runId) setError(t('workspace.pickerFailed'));
          return null;
        });
        if (!path || activeRun.current !== runId) return;
        command = { type: 'ctlWorkspaceAdd', path };
      }
      const reply = await request(command);
      if (activeRun.current !== runId) return;
      if (!reply.ok) {
        setError(command.type === 'ctlWorkspaceArchive' && reply.error === 'busy'
          ? t('workspace.archiveBusy') : replyErrorText(reply, t));
      } else if (command.type === 'ctlWorkspaceRecent') {
        setEditor({ type: 'recent', folders: reply.recentFolders ?? [] });
      } else {
        setEditor(null);
        if (command.type === 'ctlWorkspaceAdd' && reply.workspaceId) onWorkspace(reply.workspaceId);
      }
    } catch (failure) {
      if (activeRun.current === runId) setError(requestErrorText(failure, t));
    } finally {
      if (activeRun.current === runId) {
        activeRun.current = null;
        setBusy(false);
      }
    }
  }

  const pendingLabel = (count: number) => count ? ` · ${t('sidebar.pending', { n: count })}` : '';

  return (
    <div className="workspace-bar">
      <div className="workspace-row">
        <div className="workspace-tabs" role="tablist" aria-label={t('workspace.tabs')} onKeyDown={navigateTabs}>
          {folders.map(folder => {
            const count = pendingCounts.get(folder.id) ?? 0;
            const selected = folder.id === workspaceId;
            return <button type="button" role="tab" className="workspace-tab" key={folder.id} id={`workspace-tab-${folder.id}`}
              aria-selected={selected} aria-controls="workspace-panel" tabIndex={selected ? 0 : -1}
              aria-label={`${folder.name}${pendingLabel(count)}`} title={folder.path} onClick={() => selectWorkspace(folder.id)}>
              <span className="workspace-tab-title">{folder.name}</span>
              {count > 0 && <span className="workspace-count" aria-hidden="true">{count}</span>}
            </button>;
          })}
        </div>
        <div className="workspace-actions">
          {/* While busy these stay focusable (aria-disabled), so focus does not fall to the body during an async action. */}
          <button type="button" className="btn" disabled={!connected || !window.core?.pickFolder} aria-disabled={busy || undefined}
            onClick={() => void run('pick')}>{t('workspace.add')}</button>
          <button type="button" className="btn" ref={menuButton} disabled={!connected} aria-disabled={busy || undefined} aria-haspopup="menu" aria-expanded={menuOpen}
            aria-controls="workspace-menu" onClick={() => { if (menuOpen) setMenuOpen(false); else if (!disabled) openMenu('first'); }}
            onKeyDown={event => {
              if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
              if (disabled) return;
              event.preventDefault();
              openMenu(event.key === 'ArrowDown' ? 'first' : 'last');
            }}>{t('workspace.menu')} <span aria-hidden="true">▾</span></button>
          <div className="workspace-menu" id="workspace-menu" role="menu" aria-label={t('workspace.menu')} ref={menu}
            hidden={!menuOpen} onKeyDown={menuKey} onBlur={event => {
              const next = event.relatedTarget;
              if (next instanceof Node && !menu.current?.contains(next) && !menuButton.current?.contains(next)) setMenuOpen(false);
            }}>
            <button type="button" role="menuitem" className="workspace-menu-item" tabIndex={-1} disabled={disabled}
              onClick={menuAction(() => recent ? setEditor(null) : void run({ type: 'ctlWorkspaceRecent' }))}>{t('workspace.recent')}</button>
            {workspace && <>
              <button type="button" role="menuitem" className="workspace-menu-item" tabIndex={-1} disabled={disabled}
                onClick={menuAction(onHistory)}>{t('history.open')}</button>
              <button type="button" role="menuitem" className="workspace-menu-item" tabIndex={-1} disabled={disabled}
                onClick={menuAction(() => {
                  setError('');
                  setEditor(rename ? null : { type: 'rename', workspaceId: workspace.id, name: workspace.name });
                })}>
                {t('workspace.rename')}
              </button>
              <button type="button" role="menuitem" className="workspace-menu-item" tabIndex={-1} disabled={disabled}
                onClick={menuAction(() => void run({ type: 'ctlWorkspaceArchive', workspaceId: workspace.id }))}>{t('workspace.archive')}</button>
            </>}
          </div>
        </div>
      </div>
      {recent && <div className="workspace-editor workspace-recent" role="group" aria-label={t('workspace.recent')}>
        {recent.length === 0 ? <p>{t('workspace.recentEmpty')}</p> : recent.map(folder =>
          <button type="button" className="btn workspace-recent-item" key={folder.id} disabled={disabled}
            onClick={() => void run({ type: 'ctlWorkspaceAdd', path: folder.path })}>
            <span>{folder.name}</span><small>{folder.path}</small>
          </button>,
        )}
      </div>}
      {rename && <form className="workspace-editor workspace-rename" aria-label={t('workspace.rename')} onSubmit={event => {
        event.preventDefault();
        if (name) void run({ type: 'ctlWorkspaceRename', workspaceId: rename.workspaceId, name });
      }}>
        <label htmlFor="workspace-name">{t('workspace.name')}</label>
        <input id="workspace-name" className="num" autoFocus value={rename.name} maxLength={120}
          onChange={event => setEditor({ ...rename, name: event.currentTarget.value })} />
        <button type="button" className="btn" disabled={busy} onClick={() => { setEditor(null); setError(''); }}>{t('new.cancel')}</button>
        <button type="submit" className="btn primary" disabled={disabled || !name}>{t('workspace.save')}</button>
      </form>}
      {error && <div className="cerr" role="alert">{error}</div>}
      <div className="workspace-row" id="workspace-panel" role={workspace ? 'tabpanel' : undefined}
        aria-labelledby={workspace ? `workspace-tab-${workspace.id}` : undefined}>
        <div className="workspace-tabs" role="tablist" aria-label={t('workspace.sessions')} onKeyDown={navigateTabs}>
          {tabs.map((item, index) => {
            const title = item.title || projectName(item.cwd);
            const status = t(`chat.status.${item.status}`);
            const selected = item.id === sessionId;
            const pending = pendingByRoot.get(item.id) ?? 0;
            const children = childStatus.get(item.id);
            const childLabel = children && [t('workspace.runningChildren', { n: children.running }),
              children.stuck ? t('workspace.childStuck') : '',
              children.pending ? t('workspace.childPending') : ''].filter(Boolean).join(' · ');
            return <button type="button" role="tab" className="workspace-tab" key={item.id} id={`workspace-session-${item.id}`}
              aria-selected={selected} aria-controls={selected && sessionPanelMounted ? 'workspace-session-panel' : undefined}
              tabIndex={selected || (sessionId === null && index === 0) ? 0 : -1}
              aria-label={`${title} · ${providerName[item.provider]} · ${status}${childLabel ? ` · ${childLabel}` : ''}${pendingLabel(pending)}`}
              title={title} onClick={() => onSession(item.id)}>
              <Mascot provider={item.provider} size={24} />
              <span className="workspace-tab-title">{title}<small>{status}</small></span>
              {children && <span className="workspace-child-chip" aria-hidden="true" title={childLabel}>
                <span className="workspace-child-count">{children.running}</span>
                {children.pending && <span className="workspace-child-pending">⚠</span>}
                {children.stuck && <span className="workspace-child-stuck">⏱</span>}
              </span>}
              {pending > 0 && <span className="workspace-count" aria-hidden="true">{pending}</span>}
            </button>;
          })}
        </div>
        <button type="button" className="btn primary" disabled={!connected} onClick={onNew}>{t('new.title')}</button>
      </div>
    </div>
  );
}
