import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_SETTINGS, normalizeDirectory, SELF_HANDOFF_REQUEST_ID } from '@shared/types';
import type { Agent, ControlledSession, LayoutDoc, ServerSettings, Session, TemplateId, Workspace, WorkspaceHistoryEntry } from '@shared/types';
import { formatDuration, isLive } from './components/AgentCard';
import { LayoutMenu, layoutErrorKey } from './components/LayoutMenu';
import { controlledLinks, projectName, workspaceKey } from './components/SessionGrid';
import type { SessionEntry } from './components/SessionGrid';
import { parseComposerCommand } from './components/Composer';
import { ComposerStateContext, useComposerState, useExternalActions, type ExternalActions, type ExternalSource } from './components/composerState';
import { ApprovalStateContext, useApprovalStore } from './components/approvalState';
import { NewSession } from './components/NewSession';
import { RoleLauncher } from './components/RoleLauncher';
import { WorkspaceWorktreeContext } from './components/RoleSettings';
import { Settings } from './components/Settings';
import { PendingBadge, Sidebar, type SidebarFilterSource } from './components/Sidebar';
import { ExternalResumeConfirm, Terminal, type TerminalTarget } from './components/Terminal';
import { UsageModal } from './components/UsageModal';
import { WorkspaceBar } from './components/WorkspaceBar';
import { WorkspaceHistory } from './components/WorkspaceHistory';
import { canReviewWorktree, WorktreeReview } from './components/WorktreeReview';
import { DockContext, type ApprovalReveal, type Dialog, type DockView } from './layout/DockContext';
import { SetupWizard } from './components/setup/SetupWizard';
import { DockHost, type DockHandle } from './layout/DockHost';
import { createLayoutPersister } from './layout/persist';
import { layoutOrigin, sameLayout, withLayoutOrigin } from './layout/persistable';
import type { PanelId } from './layout/panels';
import { loadSoundSettings, playApprovalSound, playEventSound, saveSoundSettings, unlockAudio, type SoundSettings } from './sound';
import { loadOfficePrefs, saveOfficePrefs, type OfficePrefs } from './office/prefs';
import { closeTerminal, loadOfficeLayout, onEvent, onHandoffDone, openTerminal, requestLayout, resetOfficeLayout, saveOfficeLayout, send, useCore } from './coreStore';
import { LanguageContext, useT } from './i18n';
import { useAppliedTheme } from './theme/applyTheme';
import { NARROW_QUERY, useMediaQuery } from './theme/useMediaQuery';
import type { MessageKey, T } from './i18n';
import { eventMessage } from './i18n/eventText';
import { planNotifications, trayState, type NotifyInput, type NotifyIntent, type NotifyTarget } from './notify';
import { NOTIFY_BODY_MAX, NOTIFY_TITLE_MAX } from '@shared/notifyIpc';

function parentDirectory(cwd: string) {
  const root = cwd.match(/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/]?|[\\/])/i)?.[0] ?? '';
  const rest = cwd.slice(root.length).replace(/[\\/]+$/, '');
  const separator = Math.max(rest.lastIndexOf('\\'), rest.lastIndexOf('/'));
  return separator < 0 ? root : root + rest.slice(0, separator);
}

function sidebarFilter(settings: ServerSettings | null, workspaces: Workspace[]): { source: SidebarFilterSource; folders: string[] } {
  if (settings?.sidebarFolders?.length) return { source: 'settings', folders: settings.sidebarFolders };
  const folders = workspaces.filter(folder => !folder.archived).map(folder => folder.path);
  return { source: folders.length ? 'workspaces' : 'none', folders };
}

function sessionEntries(sessions: Session[], agents: Agent[], folders: string[], unmatchedLabel: string) {
  const roots = folders.map(folder => {
    const path = normalizeDirectory(folder);
    return { path, prefix: path.endsWith('/') ? path : path + '/' };
  });
  const isInsideFolders = (directory: string | null) => {
    if (!roots.length) return true;
    const path = normalizeDirectory(directory);
    return roots.some(root => path === root.path
      || (path.startsWith(root.prefix) && (root.path !== '/' || !path.startsWith('//'))));
  };
  const entries = new Map<string, SessionEntry>();
  const workspaces = new Map<string, string>();
  const worktreeSessions = new Set<string>();
  for (const session of sessions) {
    if (session.agentRunId) {
      worktreeSessions.add(session.id);
      continue;
    }
    if (session.cwd && session.workspace) {
      workspaces.set(workspaceKey(parentDirectory(session.cwd)), session.workspace);
    }
    if (isInsideFolders(session.cwd?.trim() ? session.cwd : session.workspace)) entries.set(session.id, { session, agents: [] });
  }

  const unmatched = new Map<string, SessionEntry>();
  for (const agent of agents) {
    if (worktreeSessions.has(agent.id)) continue;
    if (agent.sessionId !== null) {
      entries.get(agent.sessionId)?.agents.push(agent);
      continue;
    }
    if (!isInsideFolders(agent.cwd)) continue;
    const directory = parentDirectory(agent.cwd ?? '');
    const key = workspaceKey(directory);
    const workspace = workspaces.get(key) ?? (directory || '—');
    const id = `unmatched:${workspaceKey(workspace)}`;
    let entry = unmatched.get(id);
    if (!entry) {
      entry = {
        session: {
          id, provider: agent.provider, model: null, project: unmatchedLabel, workspace, cwd: directory,
          startedAt: agent.startedAt, active: true, endedAt: null, contextPct: null, tokens: null, agentIds: [],
        },
        agents: [],
        virtual: true,
      };
      unmatched.set(id, entry);
    }
    entry.agents.push(agent);
    entry.session.agentIds.push(agent.id);
    entry.session.startedAt = Math.min(entry.session.startedAt, agent.startedAt);
  }
  return [...entries.values(), ...unmatched.values()];
}

function localDay(timestamp: number) {
  const date = new Date(timestamp);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}
 
interface WorkspaceSelection {
  workspaceId: string | null;
  sessionIds: Record<string, string>;
}

type RequestedTab = { type: 'workspace'; id: string } | {
  type: 'session'; id: string; requestEpoch?: number; resume?: { previousSession: ControlledSession | undefined };
};

const selectionKey = 'ad-workspace-selection';
const resumePublicationWaitMs = 2000;

function loadSelection(): WorkspaceSelection {
  try {
    const saved = JSON.parse(window.localStorage.getItem(selectionKey) ?? 'null') as Partial<WorkspaceSelection> | null;
    const ids = saved?.sessionIds;
    return {
      workspaceId: typeof saved?.workspaceId === 'string' ? saved.workspaceId : null,
      sessionIds: ids && typeof ids === 'object' && !Array.isArray(ids)
        ? Object.fromEntries(Object.entries(ids).filter(([, id]) => typeof id === 'string')) : {},
    };
  } catch {
    return { workspaceId: null, sessionIds: {} };
  }
}

function validateSelection(selection: WorkspaceSelection, workspaces: Workspace[], open: ControlledSession[]): WorkspaceSelection {
  const workspaceId = workspaces.find(item => item.id === selection.workspaceId)?.id ?? workspaces[0]?.id ?? null;
  const sessionIds = Object.fromEntries(Object.entries(selection.sessionIds).filter(([id, sessionId]) =>
    workspaces.some(item => item.id === id) && open.some(item => item.id === sessionId && item.workspaceId === id),
  ));
  if (workspaceId !== null && !Object.hasOwn(sessionIds, workspaceId)) {
    const first = open.find(item => item.workspaceId === workspaceId);
    if (first) sessionIds[workspaceId] = first.id;
  }
  return workspaceId === selection.workspaceId && Object.keys(sessionIds).length === Object.keys(selection.sessionIds).length &&
    Object.entries(sessionIds).every(([id, sessionId]) => sessionId === selection.sessionIds[id])
    ? selection : { workspaceId, sessionIds };
}

function terminalTarget(dialog: Dialog | null, agents: Agent[], sessions: Session[], now: number, t: T): (TerminalTarget & { endedAt: number | null }) | null {
  if (dialog?.type === 'agent') {
    const agent = agents.find(item => item.id === dialog.id);
    if (!agent) return null;
    const session = sessions.find(item => item.id === agent.sessionId);
    return { ...agent, duration: formatDuration(agent, now), project: session?.project || projectName(agent.cwd) };
  }
  if (dialog?.type === 'session') {
    const session = sessions.find(item => item.id === dialog.id);
    if (!session) return null;
    return { ...session, task: t('app.mainSession'), duration: '—', project: session.project || '—' };
  }
  return null;
}

function readerSource(session: Session): ExternalSource {
  return { id: session.id, provider: session.provider, liveness: session.liveness ?? 'uncertain', cwd: session.cwd };
}

function historySource(id: string, entry: WorkspaceHistoryEntry, reader: Session | undefined): ExternalSource {
  return {
    id, provider: entry.provider, canResume: entry.canResume, cwd: reader?.cwd,
    liveness: reader?.liveness ?? entry.liveness ?? 'uncertain',
  };
}

function AppBody() {
  const t = useT();
  const tRef = useRef(t);
  tRef.current = t;
  const { agents, sessions, limits, daily, settings, connected, snapshotEpoch, controlled, providers: providerInfo, workspaces,
    roles: storedRoles, agentRuns, layouts, currentLayout, currentLayoutCorrupt, officeLayouts, terminals } = useCore();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [childId, setChildId] = useState<string | null>(null);
  const [showReader, setShowReader] = useState(false);
  const [selection, setSelection] = useState(loadSelection);
  const [requestedTab, setRequestedTab] = useState<RequestedTab | null>(null);
  const [now, setNow] = useState(Date.now);
  const [requestedDialog, setDialog] = useState<Dialog | null>(null);
  const firstRun = connected && snapshotEpoch > 0 && settings?.onboardingDone === false;
  const dialog = firstRun ? null : requestedDialog;
  const [approvalToShow, setApprovalToShow] = useState<DockView['approvalToShow']>(null);
  const requestedApproval = useRef<DockView['approvalToShow']>(null);
  const pendingApprovalExists = useRef<(approval: NonNullable<DockView['approvalToShow']>) => boolean>(() => false);
  const [chatPanelMounted, setChatPanelMounted] = useState(false);
  const approvalStore = useApprovalStore(controlled);
  const approvalShown = useCallback((reveal: NonNullable<DockView['approvalToShow']>) => {
    if (requestedApproval.current === reveal) requestedApproval.current = null;
    setApprovalToShow(current => current === reveal ? null : current);
  }, []);
  const dock = useRef<DockHandle>();
  const firstDockDoc = useRef<LayoutDoc>();
  const lastDockDoc = useRef<LayoutDoc>();
  const layoutReady = useRef(false);
  const layoutGeneration = useRef(0);
  const layoutRevision = useRef(0);
  const saveRevision = useRef<number>();
  const template = useRef<TemplateId>('mixed');
  const savedLayouts = useRef(layouts);
  savedLayouts.current = layouts;
  const [restored, setRestored] = useState(false);
  const [loadedLayoutId, setLoadedLayoutId] = useState<string>();
  const [closedPanels, setClosedPanels] = useState<PanelId[]>([]);
  const [historyEntries, setHistoryEntries] = useState<WorkspaceHistoryEntry[]>();
  const background = useRef<HTMLDivElement>(null);
  const historyBackground = useRef<HTMLDivElement>(null);
  const [sound, setSound] = useState(loadSoundSettings);
  const [officePrefs, setOfficePrefs] = useState(loadOfficePrefs);
  const soundRef = useRef(sound);
  const [toast, setToast] = useState('');
  const toastTimer = useRef<ReturnType<typeof setTimeout>>();
  const showToast = useCallback((text: string) => {
    setToast(text);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(''), 2500);
  }, []);
  const [layoutPersister] = useState(() => createLayoutPersister(async current => {
    const reply = await requestLayout({ type: 'ctlLayoutSetCurrent', current });
    return reply?.error === 'layout-too-large' ? reply.error : reply?.ok === true;
  }, 500, () => showToast(tRef.current('layout.error.layout-too-large'))));

  const syncClosedPanels = useCallback((handle: DockHandle) => {
    const closed = handle.closedPanels();
    setClosedPanels(previous => previous.length === closed.length && previous.every((id, index) => id === closed[index])
      ? previous : closed);
  }, []);

  const rememberDock = useCallback((handle: DockHandle) => {
    lastDockDoc.current = withLayoutOrigin(handle.toDoc(), template.current);
    syncClosedPanels(handle);
  }, [syncClosedPanels]);

  const onDockReady = useCallback((handle: DockHandle) => {
    dock.current = handle;
    rememberDock(handle);
    firstDockDoc.current = lastDockDoc.current;
  }, [rememberDock]);

  const onLayoutChange = useCallback((doc: LayoutDoc) => {
    if (dock.current) syncClosedPanels(dock.current);
    const current = withLayoutOrigin(doc, template.current);
    const prior = lastDockDoc.current;
    if (!layoutReady.current) return;
    lastDockDoc.current = current;
    if (prior && sameLayout(prior, current)) return;
    layoutRevision.current++;
    // Uncommitted changes restore from their own document, independently of the saved copy.
    layoutPersister.schedule({ doc: current });
  }, [layoutPersister, syncClosedPanels]);

  const onDockResize = useCallback((doc: LayoutDoc) => {
    if (layoutReady.current) lastDockDoc.current = withLayoutOrigin(doc, template.current);
  }, []);

  const flushLayout = useCallback(() => {
    // Dockview can deliver its layout event in a microtask after the current UI action.
    if (layoutReady.current && dock.current) onLayoutChange(dock.current.toDoc());
    return layoutPersister.flush();
  }, [layoutPersister, onLayoutChange]);

  useLayoutEffect(() => {
    const handle = dock.current;
    if (!connected || !snapshotEpoch || layoutReady.current || !handle) return;
    let active = true;

    const finish = () => {
      rememberDock(handle);
      layoutReady.current = true;
      const reveal = requestedApproval.current;
      if (reveal && pendingApprovalExists.current(reveal)) {
        handle.reveal('chat', false);
        onLayoutChange(handle.toDoc());
      } else if (reveal) {
        approvalShown(reveal);
      }
      setRestored(true);
    };

    const broken = () => {
      template.current = 'mixed';
      handle.applyTemplate('mixed');
      showToast(tRef.current('layout.restoreFailed'));
      finish();
    };

    const load = (doc: LayoutDoc, id?: string, embeddedOrigin?: TemplateId) => {
      if (!handle.load(doc)) {
        broken();
        return false;
      }
      template.current = layoutOrigin(doc) ?? embeddedOrigin ?? 'mixed';
      setLoadedLayoutId(id);
      finish();
      return true;
    };

    if (currentLayoutCorrupt) {
      broken();
    } else if (!currentLayout || 'template' in currentLayout) {
      template.current = currentLayout?.template ?? 'mixed';
      if (currentLayout || (firstDockDoc.current && !sameLayout(handle.toDoc(), firstDockDoc.current))) {
        handle.applyTemplate(template.current);
      }
      finish();
    } else if (currentLayout.layoutId) {
      const id = currentLayout.layoutId;
      const loadEmbedded = () => {
        if (load(currentLayout.doc)) layoutPersister.schedule({ doc: lastDockDoc.current! });
      };
      if (!savedLayouts.current.some(layout => layout.id === id)) loadEmbedded();
      else void requestLayout({ type: 'ctlLayoutGet', id }).then(reply => {
        if (!active) return;
        if (reply.error === 'layout-not-found' || !savedLayouts.current.some(layout => layout.id === id)) loadEmbedded();
        else if (reply.error === 'layout-corrupt') broken();
        else if (reply.ok && reply.layout) load(reply.layout, id, layoutOrigin(currentLayout.doc));
        else broken();
      }, error => {
        if (active && !(error instanceof Error && error.message === 'disconnected')) broken();
      });
    } else {
      load(currentLayout.doc);
    }
    return () => { active = false; };
  }, [connected, currentLayout, currentLayoutCorrupt, snapshotEpoch, approvalShown, layoutPersister, onLayoutChange, rememberDock, showToast]);

  useLayoutEffect(() => {
    layoutGeneration.current++;
  }, [connected, snapshotEpoch]);

  useLayoutEffect(() => {
    const flushHidden = () => { if (document.visibilityState === 'hidden') void flushLayout(); };
    const stopQuit = window.core?.onBeforeQuit?.(() => {
      void flushLayout();
      return layoutPersister.flushBeforeQuit();
    });
    window.addEventListener('beforeunload', flushLayout);
    window.addEventListener('pagehide', flushLayout, { capture: true });
    document.addEventListener('visibilitychange', flushHidden);
    return () => {
      stopQuit?.();
      window.removeEventListener('beforeunload', flushLayout);
      window.removeEventListener('pagehide', flushLayout, { capture: true });
      document.removeEventListener('visibilitychange', flushHidden);
      layoutGeneration.current++;
      layoutReady.current = false;
      void layoutPersister.flush();
    };
  }, [flushLayout, layoutPersister]);

  function chooseTemplate(id: TemplateId) {
    const handle = dock.current;
    if (!handle) return;
    void flushLayout();
    if (layoutReady.current) {
      layoutGeneration.current++;
      layoutRevision.current++;
    }
    handle.applyTemplate(id);
    template.current = id;
    rememberDock(handle);
    setLoadedLayoutId(undefined);
    if (layoutReady.current) layoutPersister.schedule({ template: id });
  }

  async function loadSavedLayout(id: string): Promise<MessageKey | null> {
    const handle = dock.current;
    if (!handle) return 'layout.loadFailed';
    const generation = ++layoutGeneration.current;
    void flushLayout();
    const reply = await requestLayout({ type: 'ctlLayoutGet', id });
    if (generation !== layoutGeneration.current) return null;
    if (!reply.ok && reply.error !== 'layout-corrupt') return layoutErrorKey(reply.error);
    if (reply.error === 'layout-corrupt') {
      chooseTemplate('mixed');
      showToast(tRef.current('layout.restoreFailed'));
      return 'layout.restoreFailed';
    }
    if (!reply.layout) return 'layout.loadFailed';
    void flushLayout();
    if (!handle.load(reply.layout)) {
      chooseTemplate('mixed');
      showToast(tRef.current('layout.restoreFailed'));
      return 'layout.restoreFailed';
    }
    layoutRevision.current++;
    template.current = layoutOrigin(reply.layout) ?? 'mixed';
    rememberDock(handle);
    const layoutId = savedLayouts.current.some(layout => layout.id === id) ? id : undefined;
    setLoadedLayoutId(layoutId);
    layoutPersister.schedule({ ...(layoutId && { layoutId }), doc: lastDockDoc.current! });
    return null;
  }

  function getDocForSave() {
    const doc = dock.current?.toDoc();
    if (!doc) return;
    onLayoutChange(doc);
    saveRevision.current = layoutRevision.current;
    return withLayoutOrigin(doc, template.current);
  }

  function savedCurrentLayout(id: string, savedDoc: LayoutDoc) {
    const handle = dock.current;
    if (!handle) return;
    onLayoutChange(handle.toDoc());
    const doc = lastDockDoc.current!;
    setLoadedLayoutId(id);
    const matchesSave = saveRevision.current === layoutRevision.current || sameLayout(doc, savedDoc);
    layoutPersister.schedule(matchesSave ? { layoutId: id, doc } : { doc });
  }

  const deletedLayout = useCallback((id: string) => {
    if (loadedLayoutId !== id || !dock.current) return;
    rememberDock(dock.current);
    setLoadedLayoutId(undefined);
    layoutPersister.schedule({ doc: lastDockDoc.current! });
  }, [loadedLayoutId, layoutPersister, rememberDock]);

  useLayoutEffect(() => {
    if (connected && loadedLayoutId && !layouts.some(layout => layout.id === loadedLayoutId)) deletedLayout(loadedLayoutId);
    layoutPersister.setConnection(connected && snapshotEpoch ? snapshotEpoch : null);
  }, [connected, snapshotEpoch, layouts, loadedLayoutId, deletedLayout, layoutPersister]);
  const filter = useMemo(() => sidebarFilter(settings, workspaces), [settings, workspaces]);
  const enabledProviders = settings?.enabledProviders ?? DEFAULT_SETTINGS.enabledProviders;
  const providers = useMemo(() => providerInfo.filter(info => info.enabled !== false && enabledProviders[info.provider] !== false),
    [providerInfo, enabledProviders]);
  const roles = useMemo(() => storedRoles.map(role => enabledProviders[role.provider] === false
    ? { ...role, inactiveReason: 'provider-disabled' as const } : role), [storedRoles, enabledProviders]);
  const links = useMemo(() => controlledLinks(controlled), [controlled]);
  const visibleAgents = useMemo(() => agents.filter(agent => enabledProviders[agent.provider] !== false), [agents, enabledProviders]);
  const nativeChildren = useMemo(() => visibleAgents.filter(agent => !links.has(agent.id) && agent.sessionId && links.has(agent.sessionId)),
    [visibleAgents, links]);
  const { active, hidden } = useMemo(() => {
    const nativeIds = new Set(nativeChildren.map(agent => agent.id));
    const readerSessions = sessions.filter(item => enabledProviders[item.provider] !== false);
    const unmatchedLabel = t('app.unmatched');
    const activeReaders = (folders: string[]) => sessionEntries(readerSessions, visibleAgents, folders, unmatchedLabel)
      .filter(({ session }) => session.active && !links.has(session.id) && !nativeIds.has(session.id));
    const active = activeReaders(filter.folders);
    const hidden = filter.folders.length ? activeReaders([]).length - active.length : 0;
    return { active, hidden };
  }, [sessions, visibleAgents, enabledProviders, links, nativeChildren, filter, t]);
  const sessionsById = useMemo(() => new Map(sessions.map(session => [session.id, session])), [sessions]);
  const worktreeReaders = useMemo(() => sessions.filter(session => session.agentRunId && enabledProviders[session.provider] !== false),
    [sessions, enabledProviders]);
  const day = localDay(now);
  const selected = active.find(entry => entry.session.id === selectedId);
  const usage = daily.find(row => row.day === day);
  const today = usage ? usage.claude + usage.codex + usage.agy : null;
  const claudeActive = sessions.some(session => session.provider === 'claude' && session.active);
  const codexActive = sessions.some(session => session.provider === 'codex' && session.active) ||
    agents.some(agent => agent.provider === 'codex' && isLive(agent));
  const threshold = settings?.limitPct ?? DEFAULT_SETTINGS.limitPct;
  const openSessions = useMemo(() => controlled.filter(item => item.endedAt === null), [controlled]);
  const visibleSessions = useMemo(() => openSessions.filter(item => enabledProviders[item.provider] !== false), [openSessions, enabledProviders]);
  const rootSessions = useMemo(() => visibleSessions.filter(item => !item.parentId), [visibleSessions]);
  const officeRoles = useMemo(() => roles.filter(role => enabledProviders[role.provider] !== false), [roles, enabledProviders]);
  const office = useMemo<DockView['office']>(() => {
    // Native agents belong to any controlled session on a floor, including role sessions.
    const parentIds = new Set(visibleSessions.map(session => session.id));
    const native = nativeChildren.flatMap(agent => {
      const parentSessionId = agent.sessionId && links.get(agent.sessionId);
      return parentSessionId && parentIds.has(parentSessionId) ? [{ agent, parentSessionId }] : [];
    });
    return {
      sessions: visibleSessions, native,
      runs: agentRuns.filter(run => enabledProviders[run.provider] !== false),
      roles: officeRoles, layouts: officeLayouts, loadOfficeLayout, saveOfficeLayout, resetOfficeLayout,
    };
  }, [nativeChildren, links, visibleSessions, agentRuns, officeRoles, enabledProviders, officeLayouts]);
  const activeWorkspaces = useMemo(() => workspaces.filter(item => !item.archived), [workspaces]);
  const historyWorkspace = dialog?.type === 'history' ? activeWorkspaces.find(item => item.id === dialog.workspaceId) : undefined;
  const requestedSession = requestedTab?.type === 'session' ? controlled.find(item => item.id === requestedTab.id) : undefined;
  const requestedOpenSession = requestedSession?.endedAt === null && enabledProviders[requestedSession.provider] !== false ? requestedSession : undefined;
  const requestedRoot = requestedOpenSession?.parentId
    ? rootSessions.find(item => item.id === requestedOpenSession.parentId && item.workspaceId === requestedOpenSession.workspaceId)
    : requestedOpenSession;
  const resume = requestedTab?.type === 'session' ? requestedTab.resume : undefined;
  const endedAgain = resume && requestedSession?.endedAt != null && requestedSession !== resume.previousSession;
  // A reply can precede its open session. A new snapshot or a newer ended record settles the wait.
  const awaitingOpenSession = requestedTab?.type === 'session' && requestedTab.requestEpoch === snapshotEpoch && !requestedOpenSession && !endedAgain;
  const requestedWorkspaceId = requestedTab?.type === 'workspace' ? requestedTab.id : requestedRoot?.workspaceId;
  const requestedWorkspace = activeWorkspaces.find(item => item.id === requestedWorkspaceId);
  const resolvedSelection = useMemo(() => validateSelection(requestedWorkspace ? {
    workspaceId: requestedWorkspace.id,
    sessionIds: requestedRoot ? { ...selection.sessionIds, [requestedWorkspace.id]: requestedRoot.id } : selection.sessionIds,
  } : selection, activeWorkspaces, rootSessions), [requestedWorkspace, requestedRoot, selection, activeWorkspaces, rootSessions]);
  const { workspaceId, sessionIds } = resolvedSelection;
  const workspace = activeWorkspaces.find(item => item.id === workspaceId);
  const sessionId = workspaceId === null ? null : sessionIds[workspaceId] ?? null;
  const selectedChild = sessionId && childId ? visibleSessions.find(item => item.id === childId && item.parentId === sessionId) : undefined;
  const chatId = requestedOpenSession?.id ?? (showReader && !requestedWorkspace ? null : selectedChild?.id ?? sessionId);
  const activeSessionId = chatId && (!requestedOpenSession || requestedWorkspace) ? sessionId : null;
  const chatSession = visibleSessions.find(item => item.id === chatId);
  const chatRoot = chatSession?.parentId ? rootSessions.find(item => item.id === chatSession.parentId) : chatSession;
  const diffSession = (dialog?.type === 'childDiff' || dialog?.type === 'session') && dialog.tab === 'diff'
    ? visibleSessions.find(item => item.id === dialog.id && item.nativeId &&
      (dialog.type === 'session' || rootSessions.some(root => root.id === item.parentId))) : undefined;
  const readerTarget = terminalTarget(dialog, visibleAgents, sessions, now, t);
  const target = diffSession ? {
    id: `${diffSession.provider}:${diffSession.nativeId}`, provider: diffSession.provider,
    model: diffSession.resolvedModel ?? diffSession.model, task: diffSession.title,
    tokens: null, duration: '—', project: projectName(diffSession.cwd),
  } : readerTarget && enabledProviders[readerTarget.provider] !== false ? readerTarget : null;
  const launcherParent = dialog?.type === 'role' && chatSession?.id === dialog.sessionId ? chatRoot : undefined;
  const worktreeRun = dialog?.type === 'worktree' ? agentRuns.find(run => run.id === dialog.id) : undefined;
  const worktreeResolved = worktreeRun?.worktree === 'merged' || worktreeRun?.worktree === 'discarded';
  const worktreeBusy = useRef(false);
  const orphanedRuns = agentRuns.filter(run => (canReviewWorktree(run) || worktreeReaders.some(reader => reader.agentRunId === run.id)) &&
    !rootSessions.some(root => root.id === run.parentId) &&
    (workspaceId === null || run.workspaceId === workspaceId || !activeWorkspaces.some(item => item.id === run.workspaceId)));
  const staleDialog = dialog?.type === 'role' ? !launcherParent : dialog?.type === 'worktree' ? !worktreeRun || worktreeResolved
    : dialog && 'tab' in dialog && (
    !target || (dialog.closeOnEnd && readerTarget?.endedAt != null) ||
    // A native agent's parent can be a root or a role session.
    (dialog.parentId !== undefined && !visibleSessions.some(item => item.id === dialog.parentId))
  );
  // Explicit navigation invalidates the current chat before React commits the next view.
  const visibleChat = useRef({ id: chatId });
  const endedChat = useRef<{ sourceId: string; targetId: string } | null>(null);
  function pickReader(id: string | null) {
    clearRequestedApproval();
    dock.current?.reveal('chat');
    if (!showReader || id !== selectedId) external.leave();
    endedChat.current = null;
    visibleChat.current = { id: null };
    setRequestedTab(null);
    setChildId(null);
    setShowReader(true);
    setSelectedId(id);
  }
  function pickWorkspace(id: string, { revealChat = true }: { revealChat?: boolean } = {}) {
    clearRequestedApproval();
    if (revealChat) dock.current?.reveal('chat');
    if (connected && id === workspaceId) send({ type: 'refreshWorktreeAvailability', workspaceId: id });
    external.leave();
    endedChat.current = null;
    if (id !== workspaceId) visibleChat.current = { id: null };
    setChildId(null);
    setRequestedTab({ type: 'workspace', id });
  }
  function pickSession(id: string) {
    dock.current?.reveal('chat');
    selectSession(id);
  }
  function selectSession(id: string) {
    clearRequestedApproval();
    external.leave();
    endedChat.current = null;
    if (id !== chatId) visibleChat.current = { id: null };
    setChildId(null);
    setRequestedTab({ type: 'session', id });
  }
  // Pending approvals of visible controlled sessions, oldest first.
  const pendingAll = useMemo(
    () => visibleSessions.flatMap(item => item.pending.map(approval => ({ ...approval, sessionId: item.id }))).sort((a, b) => a.createdAt - b.createdAt),
    [visibleSessions],
  );
  const pendingCount = pendingAll.length;
  // At the narrow breakpoint the sidebar rail shows the only pending badge.
  const narrow = useMediaQuery(NARROW_QUERY);
  pendingApprovalExists.current = reveal => pendingAll.some(item => item.id === reveal.id && item.sessionId === reveal.sessionId);
  function clearRequestedApproval() {
    requestedApproval.current = null;
    setApprovalToShow(null);
  }
  function changeDialog(next: Dialog | null) {
    if (dialog?.type === 'worktree' && worktreeBusy.current) return;
    if (next) clearRequestedApproval();
    external.leave();
    if (next?.type === 'agent' || next?.type === 'session') {
      const { id, type } = next;
      const source = (type === 'agent' ? visibleAgents : sessions).find(item => item.id === id);
      next = { ...next, closeOnEnd: source?.endedAt === null };
    }
    setDialog(next);
  }
  const closeDialog = () => changeDialog(null);
  const openSettings = () => changeDialog({ type: 'settings' });
  function openPendingApproval() {
    const oldest = pendingAll[0];
    if (oldest) openApproval({ id: oldest.id, sessionId: oldest.sessionId });
  }
  function openApproval(reveal: ApprovalReveal) {
    dock.current?.reveal('chat');
    selectSession(reveal.sessionId);
    requestedApproval.current = reveal;
    setApprovalToShow(reveal);
    closeDialog();
  }

  function selectSessionFromDialog(id: string, resumed = false) {
    clearRequestedApproval();
    dock.current?.reveal('chat');
    endedChat.current = null;
    // The history action retains the controlled state from when Resume was clicked.
    const resume = resumed ? { previousSession: controlled.find(item => item.id === id) } : undefined;
    if (id !== chatId) visibleChat.current = { id: null };
    setRequestedTab({ type: 'session', id, requestEpoch: snapshotEpoch, resume });
    closeDialog();
  }

  useEffect(() => {
    if (connected && workspaceId) send({ type: 'refreshWorktreeAvailability', workspaceId });
  }, [connected, workspaceId]);

  useLayoutEffect(() => { endedChat.current = null; }, [snapshotEpoch, connected]);
  useLayoutEffect(() => {
    const id = awaitingOpenSession ? null : chatId;
    const previous = visibleChat.current.id;
    if (previous !== id) {
      // The source can disappear from the tab bar before its hand-off completion reaches React.
      const source = connected && controlled.find(item => item.id === previous && item.endedAt !== null);
      endedChat.current = source && source.selfHandoffTargetSessionId
        ? { sourceId: source.id, targetId: source.selfHandoffTargetSessionId } : null;
      visibleChat.current = { id };
    }
    const ended = endedChat.current;
    if (ended && !controlled.some(item => item.id === ended.sourceId && item.selfHandoffTargetSessionId === ended.targetId)) {
      endedChat.current = null;
    }
  }, [chatId, awaitingOpenSession, requestedTab, showReader, controlled, connected]);

  useEffect(() => {
    if (!connected) return;
    return onHandoffDone(({ requestId, sourceSessionId, targetSessionId, error }) => {
      if (requestId !== SELF_HANDOFF_REQUEST_ID) return;
      const ended = endedChat.current;
      const followedSource = ended?.sourceId === sourceSessionId && ended.targetId === targetSessionId;
      if (ended?.sourceId === sourceSessionId && (error || followedSource)) endedChat.current = null;
      if (error || !targetSessionId || (!followedSource && visibleChat.current.id !== sourceSessionId)) return;
      visibleChat.current = { id: null };
      setRequestedTab({ type: 'session', id: targetSessionId });
    });
  }, [connected]);

  const composerState = useComposerState({
    connected, snapshotEpoch, controlled,
    captureNavigation(sourceId) {
      const origin = visibleChat.current;
      // Returning to the same source does not restore an earlier attempt's navigation.
      return targetId => { if (origin.id === sourceId && visibleChat.current === origin) pickSession(targetId); };
    },
  });

  function openRole(name?: string, task?: string) {
    if (!chatSession || chatSession.parentId || chatSession.agentId) return;
    const draft = composerState.sessions.get(chatSession.id)?.draft;
    const command = draft && parseComposerCommand(draft);
    changeDialog({ type: 'role', sessionId: chatSession.id, name, task,
      draft: command && command.type === 'role' && command.name === name && command.task === task ? draft : undefined });
  }

  const historyOpen = historyWorkspace !== undefined;
  const roleOpen = dialog?.type === 'role' && !!launcherParent;
  // The active list can lose this row while an action from the selected reader is still running.
  const readerSession = selectedId === null ? undefined : sessionsById.get(selectedId);
  const terminalSession = dialog?.type === 'session' ? sessionsById.get(dialog.id) : undefined;
  const externalCandidate = terminalSession ?? (!dialog && !chatId ? readerSession : undefined);
  const visibleExternal = externalCandidate && !externalCandidate.agentRunId &&
    enabledProviders[externalCandidate.provider] !== false ? externalCandidate : undefined;
  const externalSources = new Map<string, ExternalSource>();
  if (visibleExternal) externalSources.set(visibleExternal.id, readerSource(visibleExternal));
  if (historyOpen) {
    for (const entry of historyEntries ?? []) {
      const id = entry.targetId;
      if (entry.source === 'external' && id && !sessionsById.get(id)?.agentRunId && enabledProviders[entry.provider] !== false) {
        externalSources.set(id, historySource(id, entry, sessionsById.get(id)));
      }
    }
  }
  const externalView = useMemo(() => ({}), [dialog, selectedId, showReader, requestedTab, historyEntries, visibleExternal?.id]);
  const external = useExternalActions(composerState, {
    view: externalView, snapshotEpoch, providers, links, visibleSources: externalSources, openSettings,
    select(id, resumed) {
      setSelectedId(null);
      selectSessionFromDialog(id, resumed);
    },
  });
  const { resumeConfirmation, cancelResume, dismissResume, confirmResume } = composerState;
  const confirmingReopen = !!resumeConfirmation && resumeConfirmation.command.sessionId === chatId && connected && !dialog;
  const confirmingResume = confirmingReopen || external.confirming;
  const cancelConfirmation = confirmingReopen ? cancelResume : external.cancel;
  const confirmResumeAction = confirmingReopen ? confirmResume : external.confirm;
  useLayoutEffect(() => {
    if (resumeConfirmation && !confirmingReopen) dismissResume();
  }, [resumeConfirmation, confirmingReopen, dismissResume]);
  const leaveExternalView = external.leave;
  const updateHistoryEntries = useCallback((entries: WorkspaceHistoryEntry[] | undefined) => {
    leaveExternalView();
    setHistoryEntries(entries);
  }, [leaveExternalView]);
  function readerActions(session: Session | undefined): ExternalActions | undefined {
    if (session && !session.agentRunId && enabledProviders[session.provider] !== false && !links.has(session.id)) {
      return { ...external.actionsFor(readerSource(session), providers), providers };
    }
  }

  // Settings, new session and usage render outside .app like the other modals, so .app is inert behind every one of them.
  const setupOpen = firstRun || dialog?.type === 'setup';
  const openSetup = () => {
    if (dialog?.type === 'settings' || dialog?.type === 'new') changeDialog({ type: 'setup', origin: dialog });
  };
  const closeSetup = () => changeDialog(dialog?.type === 'setup' ? dialog.origin : null);
  const appModalOpen = setupOpen || dialog?.type === 'settings' || dialog?.type === 'new' || dialog?.type === 'usage';
  useLayoutEffect(() => {
    const app = background.current;
    const history = historyBackground.current;
    for (const [element, hidden] of [[app, historyOpen || roleOpen || !!worktreeRun || confirmingResume || appModalOpen], [history, confirmingResume]] as const) {
      element?.toggleAttribute('inert', hidden);
      if (hidden) element?.setAttribute('aria-hidden', 'true');
      else element?.removeAttribute('aria-hidden');
    }
  }, [historyOpen, roleOpen, worktreeRun, confirmingResume, appModalOpen]);

  useEffect(() => {
    if (dialog?.type === 'history' && !historyOpen) setDialog(null);
  }, [dialog, historyOpen]);

  useEffect(() => {
    if (!staleDialog) return;
    setDialog(current => current === dialog ? null : current);
    if (!worktreeResolved) showToast(tRef.current('ctl.error.ended'));
  }, [dialog, staleDialog, worktreeResolved, showToast]);

  useEffect(() => {
    if (!resume || !awaitingOpenSession) return;
    const timer = setTimeout(() => {
      setRequestedTab(current => current === requestedTab ? null : current);
    }, resumePublicationWaitMs);
    return () => clearTimeout(timer);
  }, [resume, awaitingOpenSession, requestedTab]);

  useEffect(() => {
    if (!connected) return; // The store marks the connection ready when its snapshot arrives.
    setSelection(resolvedSelection);
    if (requestedWorkspace) {
      setRequestedTab(null);
      setChildId(requestedOpenSession?.parentId ? requestedOpenSession.id : null);
      setShowReader(false);
      setSelectedId(null);
    } else if (requestedTab && !requestedOpenSession && !awaitingOpenSession) {
      setRequestedTab(null);
    }
    try { window.localStorage.setItem(selectionKey, JSON.stringify(resolvedSelection)); } catch { /* storage may be unavailable */ }
  }, [connected, requestedTab, requestedWorkspace, requestedOpenSession, awaitingOpenSession, resolvedSelection]);

  // Title prefix "(N) " while approvals wait; the base title is whatever the page had on mount.
  useEffect(() => {
    const base = document.title;
    document.title = pendingCount > 0 ? `(${pendingCount}) ${base}` : base;
    return () => { document.title = base; };
  }, [pendingCount]);

  // Approval sound: once per batch of ids this renderer has not seen. The ids already pending in the first
  // snapshot after page load are only remembered (a reload must not replay the sound).
  const seenApprovals = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!connected) return;
    const ids = pendingAll.map(approval => approval.id);
    if (!seenApprovals.current) { seenApprovals.current = new Set(ids); return; }
    const fresh = ids.filter(id => !seenApprovals.current!.has(id));
    fresh.forEach(id => seenApprovals.current!.add(id));
    if (fresh.length) playApprovalSound(soundRef.current);
  }, [pendingAll, connected]);

  // OS notifications: core state is diffed against the previous update of the same snapshot; the first
  // update after a load or reconnect only seeds it. Main shows them only while the window is in the background.
  const notifyPrev = useRef<{ epoch: number; input: NotifyInput } | null>(null);
  const notifyTargets = useRef(new Map<string, NotifyTarget>());
  const notifyPrefs = useRef(DEFAULT_SETTINGS.notifications);
  notifyPrefs.current = settings?.notifications ?? DEFAULT_SETTINGS.notifications;
  const emitNotifications = useCallback((intents: NotifyIntent[]) => {
    const notify = window.core?.notify;
    if (!notify) return;
    const clean = (text: string, max: number) => text.replace(/ /g, '').slice(0, max);
    for (const intent of intents) {
      const title = clean(tRef.current(intent.title.key, intent.title.vars), NOTIFY_TITLE_MAX);
      if (!title) continue;
      const targets = notifyTargets.current;
      targets.delete(intent.id);
      targets.set(intent.id, intent.target);
      if (targets.size > 100) targets.delete(targets.keys().next().value!);
      try {
        notify({ id: intent.id, kind: intent.kind, title, body: clean(tRef.current(intent.body.key, intent.body.vars), NOTIFY_BODY_MAX) });
      } catch (error) { console.error('notification failed:', error); }
    }
  }, []);
  useEffect(() => {
    if (!connected) { notifyPrev.current = null; return; }
    const input: NotifyInput = {
      pending: pendingAll.map(({ id, sessionId, summary }) => ({ id, sessionId, summary })),
      runs: agentRuns.map(({ id, state, role, provider }) => ({ id, state, role, provider })),
    };
    const prev = notifyPrev.current?.epoch === snapshotEpoch ? notifyPrev.current.input : null;
    notifyPrev.current = { epoch: snapshotEpoch, input };
    emitNotifications(planNotifications(prev, input, [], notifyPrefs.current));
  }, [pendingAll, agentRuns, connected, snapshotEpoch, emitNotifications]);
  const onNotifyTarget = useRef<(target: NotifyTarget) => void>(() => {});
  onNotifyTarget.current = target => {
    if (target.type === 'approval') { openApproval({ id: target.approvalId, sessionId: target.sessionId }); return; }
    if (target.type === 'agent') { if (target.id) changeDialog({ type: 'agent', id: target.id, tab: 'conv' }); return; }
    const run = agentRuns.find(item => item.id === target.id);
    const sessionId = run?.sessionId ?? run?.parentId;
    if (sessionId && controlled.some(item => item.id === sessionId)) selectSessionFromDialog(sessionId);
  };
  useEffect(() => window.core?.onNotificationClick?.(id => {
    const target = notifyTargets.current.get(id);
    if (target) onNotifyTarget.current(target);
  }), []);
  useEffect(() => {
    try { window.core?.setTray?.(trayState(pendingCount, t)); } catch (error) { console.error('tray update failed:', error); }
  }, [pendingCount, t]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const stop = onEvent(({ kind, msg, agentId }, current) => {
      showToast(eventMessage(msg, tRef.current));
      const seen = notifyPrev.current?.input;
      if (seen) emitNotifications(planNotifications(seen, seen, [{ kind, msg, agentId: agentId ?? null }], notifyPrefs.current));
      playEventSound(kind, soundRef.current, current.agents.some(isLive));
    });
    function onGesture(event: Event) {
      if (event.isTrusted) unlockAudio();
    }
    document.addEventListener('click', onGesture, true);
    document.addEventListener('keydown', onGesture, true);
    return () => {
      stop();
      clearTimeout(toastTimer.current);
      document.removeEventListener('click', onGesture, true);
      document.removeEventListener('keydown', onGesture, true);
    };
  }, [showToast, emitNotifications]);

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.isComposing || event.defaultPrevented || setupOpen) return;
      if (confirmingResume) {
        if (event.key === 'Escape') {
          event.preventDefault();
          cancelConfirmation();
        }
        return;
      }
      if (event.key === 'Escape' && dialog) {
        event.preventDefault();
        closeDialog();
        return;
      }
      if (dialog || event.repeat ||
          event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
      const target = event.target;
      if (target instanceof HTMLElement &&
          (target.isContentEditable || target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]'))) return;
      if (event.key === ',') {
        event.preventDefault();
        openSettings();
      }
    }
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, [dialog, confirmingResume, cancelConfirmation, setupOpen]);

  function updateSound(next: SoundSettings) {
    soundRef.current = next;
    setSound(next);
    saveSoundSettings(next);
  }

  function updateOfficePrefs(next: OfficePrefs) {
    setOfficePrefs(next);
    saveOfficePrefs(next);
  }

  const limitCards = { limits, now, threshold, agyIntervalMin: settings?.agyIntervalMin ?? DEFAULT_SETTINGS.agyIntervalMin,
    connected, claudeActive, codexActive, enabledProviders: settings ? enabledProviders : null };
  const dockView: DockView = {
    terminal: { list: terminals, open: openTerminal, close: closeTerminal, activeWorkspaceId: workspaceId },
    chatId, activeSessionId, chatSession, chatRoot, approvalToShow: restored || !snapshotEpoch ? approvalToShow : null,
    approvalShown, openApproval, setChatPanelMounted, selected, active, links, today, workspaces,
    office, officeFloorId: workspaceId, pickFloor: id => pickWorkspace(id, { revealChat: false }),
    officeElevator: officePrefs.elevator,
    visibleSessions, nativeChildren, worktreeReaders, agentRuns, orphanedRuns, limitCards, daily, snapshotEpoch,
    readerActions: readerActions(dialog || selected?.virtual ? undefined : selected?.session),
    terminalTargetId: !staleDialog && dialog && 'tab' in dialog ? target?.id : undefined,
    changeDialog, pickSession, pickReader, openRole,
  };

  return <>
    <div className="app" ref={background}>
      <Sidebar active={active} filter={filter} hidden={hidden} selected={chatId ? null : selected?.session.id ?? null} connected={connected} limits={limitCards}
        onPick={pickReader} onSettings={openSettings} showingChat={chatId !== null}
        pendingCount={pendingCount} onPending={openPendingApproval} />
      <main tabIndex={-1}>
        <div className="dashboard-header">
          <div className="dashboard-top">
            <WorkspaceBar workspaces={workspaces} sessions={visibleSessions} connected={connected}
              agentRuns={agentRuns} nativeChildren={nativeChildren} enabledProviders={enabledProviders}
              workspaceId={workspaceId} sessionId={activeSessionId} sessionPanelMounted={chatPanelMounted} onWorkspace={pickWorkspace}
              onSession={pickSession} onNew={() => changeDialog({ type: 'new', initialCwd: workspace?.path ?? '' })}
              onHistory={() => { if (workspace) changeDialog({ type: 'history', workspaceId: workspace.id }); }} />
          </div>
          <div className="dashboard-tools">
            {!narrow && <PendingBadge count={pendingCount} onOpen={openPendingApproval} />}
            <LayoutMenu layouts={layouts} loadedLayout={layouts.find(layout => layout.id === loadedLayoutId)}
            ready={restored} connected={connected} closedPanels={closedPanels}
            getDoc={getDocForSave}
            onTemplate={chooseTemplate} onReset={() => chooseTemplate(template.current)} onLoad={loadSavedLayout}
            onReveal={id => dock.current?.reveal(id)} onSaved={savedCurrentLayout} onDeleted={deletedLayout} />
          </div>
        </div>
        <ComposerStateContext.Provider value={composerState}>
          <ApprovalStateContext.Provider value={approvalStore}>
            <DockContext.Provider value={dockView}>
              <DockHost initial={null} onChange={onLayoutChange} onResize={onDockResize}
                onReady={onDockReady} onReset={() => chooseTemplate('mixed')} />
            </DockContext.Provider>
          </ApprovalStateContext.Provider>
        </ComposerStateContext.Provider>
      </main>
      {!staleDialog && target && dialog && 'tab' in dialog && <Terminal target={target} connected={connected} initialTab={dialog.tab}
        onClose={closeDialog} externalActions={readerActions(terminalSession)} />}
      <div className={toast ? 'toast on' : 'toast'} id="toast" role="status">{toast}</div>
    </div>
    {setupOpen && settings && <SetupWizard settings={settings} onClose={firstRun ? undefined : closeSetup}
      onFinish={({ enabledProviders }) => {
        send({ type: 'settings', settings: { ...settings, enabledProviders, onboardingDone: true } });
        closeSetup();
      }} />}
    {!setupOpen && dialog?.type === 'settings' && <WorkspaceWorktreeContext.Provider value={workspace?.worktreeAvailable}>
      <Settings settings={settings} connected={connected} sound={sound} onSoundChange={updateSound}
        office={officePrefs} onOfficeChange={updateOfficePrefs}
        roles={roles} onClose={closeDialog} onSetup={openSetup} onUsage={() => changeDialog({ type: 'usage' })} />
    </WorkspaceWorktreeContext.Provider>}
    {dialog?.type === 'new' && <NewSession connected={connected} providers={providerInfo} enabledProviders={enabledProviders} initialCwd={dialog.initialCwd}
      onClose={closeDialog} onSettings={openSettings} onSetup={openSetup} onCreated={selectSessionFromDialog} />}
    {dialog?.type === 'usage' && <UsageModal daily={daily} now={now} onClose={closeDialog} onBack={openSettings} />}
    {dialog?.type === 'role' && launcherParent && <RoleLauncher sessionId={dialog.sessionId} roles={roles} name={dialog.name} initialTask={dialog.task}
      disabled={!connected || launcherParent.handoffPending}
      onClose={closeDialog} onSpawned={() => {
        if (dialog.draft !== undefined) composerState.setDraft(dialog.sessionId, current => current === dialog.draft ? '' : current);
        setDialog(current => current === dialog ? null : current);
      }} />}
    {worktreeRun && !worktreeResolved && <WorktreeReview key={worktreeRun.id} run={worktreeRun} connected={connected}
      onBusyChange={value => { worktreeBusy.current = value; }} onClose={closeDialog} />}
    {historyWorkspace && <div ref={historyBackground}>
      <WorkspaceHistory workspace={historyWorkspace} connected={connected} snapshotEpoch={snapshotEpoch}
        onClose={closeDialog} onResumed={id => selectSessionFromDialog(id, true)} providers={providers} enabledProviders={enabledProviders} controlledLinks={links}
        onEntries={updateHistoryEntries} externalResumePending={external.resuming} hasExternalResume={external.hasExternalResume}
        externalActions={(id, entry) => {
          const reader = sessionsById.get(id);
          if (!reader?.agentRunId) return external.actionsFor(historySource(id, entry, reader), providers);
        }} />
    </div>}
    {confirmingResume && <ExternalResumeConfirm reopened={confirmingReopen} onCancel={cancelConfirmation} onConfirm={confirmResumeAction} />}
  </>;
}

export function App() {
  const { settings } = useCore();
  const language = settings?.language === 'tr' ? 'tr' : 'en';
  useEffect(() => { document.documentElement.lang = language; }, [language]);
  useAppliedTheme(settings?.theme);
  return <LanguageContext.Provider value={language}><AppBody /></LanguageContext.Provider>;
}
