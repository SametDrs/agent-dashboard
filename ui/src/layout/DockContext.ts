import { createContext, useCallback, useContext, useSyncExternalStore } from 'react';
import type { ComponentProps } from 'react';
import type { DockviewApi } from 'dockview';
import type { Agent, AgentRunView, ControlledSession, DailyTokens, OfficeLayout, OfficeReplyMsg, RoleView, Session, Workspace } from '@shared/types';
import type { OfficeLayoutState, openTerminal, closeTerminal } from '../coreStore';
import type { TerminalView } from '@shared/types';
import type { ExternalActions } from '../components/composerState';
import type { LimitCards } from '../components/LimitCards';
import type { ControlledLinks, SessionEntry } from '../components/SessionGrid';
import type { TerminalTab } from '../components/Terminal';
import type { PanelId } from './panels';

type SetupOrigin = { type: 'settings' } | { type: 'new'; initialCwd: string };
export type Dialog = SetupOrigin | { type: 'usage' } | { type: 'setup'; origin: SetupOrigin } | { type: 'history'; workspaceId: string } |
  { type: 'agent' | 'session' | 'childDiff'; id: string; tab: TerminalTab; closeOnEnd?: boolean; parentId?: string } |
  { type: 'role'; sessionId: string; name?: string; task?: string; draft?: string } | { type: 'worktree'; id: string };

export interface ApprovalReveal { id: string; sessionId: string }

export const TerminalHostContext = createContext<'terminal' | 'office'>('terminal');

export interface DockView {
  terminal: { list: TerminalView[]; open: typeof openTerminal; close: typeof closeTerminal; activeWorkspaceId: string | null };
  chatId: string | null;
  activeSessionId: string | null;
  chatSession: ControlledSession | undefined;
  chatRoot: ControlledSession | undefined;
  approvalToShow: ApprovalReveal | null;
  approvalShown: (reveal: ApprovalReveal) => void;
  openApproval: (reveal: ApprovalReveal) => void;
  setChatPanelMounted: (mounted: boolean) => void;
  selected: SessionEntry | undefined;
  active: SessionEntry[];
  links: ControlledLinks;
  readerActions: ExternalActions | undefined;
  today: number | null;
  workspaces: Workspace[];
  office: {
    sessions: ControlledSession[]; runs: AgentRunView[]; native: { agent: Agent; parentSessionId: string }[]; roles: RoleView[];
    /** Saved floor layouts by workspace id; a missing key means not loaded. */
    layouts: Record<string, OfficeLayoutState>;
    loadOfficeLayout: (workspaceId: string) => Promise<void>;
    saveOfficeLayout: (workspaceId: string, layout: OfficeLayout) => Promise<OfficeReplyMsg>;
    resetOfficeLayout: (workspaceId: string) => Promise<OfficeReplyMsg>;
  };
  officeFloorId: string | null;
  pickFloor: (id: string) => void;
  officeElevator: boolean;
  visibleSessions: ControlledSession[];
  nativeChildren: Agent[];
  worktreeReaders: Session[];
  agentRuns: AgentRunView[];
  orphanedRuns: AgentRunView[];
  limitCards: ComponentProps<typeof LimitCards>;
  daily: DailyTokens[];
  snapshotEpoch: number;
  terminalTargetId: string | undefined;
  changeDialog: (dialog: Dialog | null) => void;
  pickSession: (id: string) => void;
  pickReader: (id: string | null) => void;
  openRole: (name?: string, task?: string) => void;
}

export const DockContext = createContext<DockView | null>(null);
export const DockApiContext = createContext<DockviewApi | null>(null);

export function useDockView(): DockView {
  const view = useContext(DockContext);
  if (!view) throw new Error('Dock panels require DockContext');
  return view;
}

export function usePanelVisible(id: PanelId): boolean {
  const api = useContext(DockApiContext);
  const subscribe = useCallback((notify: () => void) => {
    const subscriptions = [api?.onDidLayoutChange(notify), api?.onDidActivePanelChange(notify),
      api?.onDidActiveGroupChange(notify), api?.onDidAddPanel(notify), api?.onDidRemovePanel(notify),
      api?.onDidMaximizedGroupChange(notify)];
    document.addEventListener('visibilitychange', notify);
    return () => {
      for (const subscription of subscriptions) subscription?.dispose();
      document.removeEventListener('visibilitychange', notify);
    };
  }, [api]);
  return useSyncExternalStore(subscribe, () => {
    if (document.visibilityState !== 'visible') return false;
    if (!api) return true;
    const current = api.getPanel(id);
    return !!current?.group.api.isVisible && current.group.activePanel === current;
  });
}
