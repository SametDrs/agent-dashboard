import { useSyncExternalStore } from 'react';
import { DEFAULT_SETTINGS, migrateProjectsRoot, SELF_HANDOFF_REQUEST_ID } from '@shared/types';
import type {
  Agent, ChatItem, ClientMsg, ControlledSession, DailyTokens, EventKind, ExternalSessionReplyMsg, Limits, ProviderInfo, ServerMsg, ServerSettings, Session,
  AgentRunView, CurrentLayout, HandoffDoneMsg, LayoutReplyMsg, LayoutStorageError, LayoutView, OfficeLayout, OfficeReplyMsg, RoleView, Workspace,
  TerminalReplyMsg, WorktreeReplyMsg,
} from '@shared/types';

type DashEvent = { kind: EventKind; msg: string };
type TerminalMessage = Extract<ServerMsg, { type: 'conv' | 'diff' }>;
/** Timeline of one subscribed controlled session. */
export interface ChatState { items: ChatItem[]; hasMore: boolean; delta: string }
/** A floor's saved office layout; `layout: null` means the template. */
/** `failed`: the stored layout is unknown (read failed); the panel offers a retry and never saves over it. */
export interface OfficeLayoutState { layout: OfficeLayout | null; corrupt: boolean; failed?: boolean }
export type CtlReply = ExternalSessionReplyMsg;
type ServerCtlReply = Extract<ServerMsg, { type: 'ctlReply' }>;
type RequestType = 'ctlCreate' | 'ctlHandoff' | 'ctlExternalResume' | 'ctlExternalHandoff' | 'ctlSend' | 'ctlApprove' | 'ctlInterrupt' | 'ctlEnd' | 'ctlRestart' | 'ctlSet'
  | 'ctlModelList'
  | 'ctlWorkspaceList' | 'ctlWorkspaceRecent' | 'ctlWorkspaceAdd' | 'ctlWorkspaceRename' | 'ctlWorkspaceArchive'
  | 'ctlWorkspaceHistory' | 'ctlHistoryResume' | 'ctlRoleList' | 'ctlRoleSave' | 'ctlRoleDelete' | 'ctlRoleSpawn';
type WorktreeRequestType = 'ctlAgentWorktreePreview' | 'ctlAgentWorktreeResolve';
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** A command to which the store assigns the requestId. */
export type CtlRequest = DistributiveOmit<Extract<ClientMsg, { type: RequestType }>, 'requestId'>;
type WorktreeRequest = DistributiveOmit<Extract<ClientMsg, { type: WorktreeRequestType }>, 'requestId'>;
type LayoutRequest = DistributiveOmit<Extract<ClientMsg, { type: `ctlLayout${string}` }>, 'requestId'>;
type OfficeRequest = DistributiveOmit<Extract<ClientMsg, { type: `ctlOffice${string}` }>, 'requestId'>;
type TerminalRequest = DistributiveOmit<Extract<ClientMsg, { type: 'ctlTermOpen' | 'ctlTermClose' }>, 'requestId'>;
const requestTimeoutMs = 15_000;

export interface DashState {
  sessions: Session[];
  agents: Agent[];
  limits: Limits;
  daily: DailyTokens[];
  settings: ServerSettings | null;
  controlled: ControlledSession[];
  providers: ProviderInfo[];
  workspaces: Workspace[];
  roles: RoleView[];
  agentRuns: AgentRunView[];
  layouts: LayoutView[];
  currentLayout: CurrentLayout | null;
  currentLayoutCorrupt: boolean;
  /** Per workspace id; a missing key means not loaded yet. Cleared on snapshot. */
  officeLayouts: Record<string, OfficeLayoutState>;
  /** Filled only for sessions the UI subscribed to (chatSubscribe). */
  chat: Record<string, ChatState>;
  connected: boolean;
  /** Counts snapshots: a new one drops all chat subscriptions, so views resubscribe when it changes. */
  snapshotEpoch: number;
  event: DashEvent | null;
}

export const initialDashState: DashState = {
  sessions: [],
  agents: [],
  limits: {
    claude: { fiveHour: null, weekly: null, updatedAt: null },
    codex: { fiveHour: null, weekly: null, updatedAt: null },
    agy: { geminiFiveHour: null, geminiWeekly: null, argonWeekly: null, updatedAt: null, error: null },
  },
  daily: [],
  settings: null,
  controlled: [],
  providers: [],
  workspaces: [],
  roles: [],
  agentRuns: [],
  layouts: [],
  currentLayout: null,
  currentLayoutCorrupt: false,
  officeLayouts: {},
  chat: {},
  connected: false,
  snapshotEpoch: 0,
  event: null,
};

function upsert<T extends { id: string }>(items: T[], item: T) {
  const index = items.findIndex(entry => entry.id === item.id);
  if (index < 0) return [...items, item];
  const next = items.slice();
  next[index] = item;
  return next;
}

function withSettingsDefaults(
  settings: ServerSettings & { projectsRoot?: unknown },
  previous?: ServerSettings['enabledProviders'],
): ServerSettings {
  const { projectsRoot, ...current } = settings;
  const defaults = DEFAULT_SETTINGS.enabledProviders;
  const { claude = defaults.claude, codex = defaults.codex, agy = defaults.agy } = settings.enabledProviders ?? defaults;
  // Keep ordinary settings echoes comparable after the port clones the provider map.
  const enabledProviders = previous && previous.claude === claude && previous.codex === codex && previous.agy === agy
    ? previous : { claude, codex, agy };
  return {
    ...DEFAULT_SETTINGS, ...current, enabledProviders,
    sidebarFolders: Object.hasOwn(settings, 'sidebarFolders')
      ? current.sidebarFolders ?? DEFAULT_SETTINGS.sidebarFolders : migrateProjectsRoot(projectsRoot),
    spawnApprovalMode: settings.spawnApprovalMode ?? DEFAULT_SETTINGS.spawnApprovalMode,
    concurrentAgentLimit: settings.concurrentAgentLimit ?? DEFAULT_SETTINGS.concurrentAgentLimit,
    nativeSubagents: settings.nativeSubagents ?? DEFAULT_SETTINGS.nativeSubagents,
  };
}

export function dashReducer(state: DashState, message: ServerMsg): DashState {
  switch (message.type) {
    case 'snapshot': {
      const { sessions, agents, limits, daily, settings, controlled, providers, workspaces, roles = [], agentRuns = [],
        layouts = [], currentLayout = null, currentLayoutCorrupt = false } = message;
      // chat is dropped: the new port has no chat subscriptions, the views subscribe again.
      return { ...initialDashState, sessions, agents, limits, daily, settings: withSettingsDefaults(settings),
        controlled, providers, workspaces, roles, agentRuns, layouts, currentLayout, currentLayoutCorrupt,
        connected: true, snapshotEpoch: state.snapshotEpoch + 1 };
    }
    case 'session':
      return { ...state, sessions: upsert(state.sessions, message.session) };
    case 'sessionRemoved':
      return {
        ...state,
        sessions: state.sessions.filter(session => session.id !== message.id),
        agents: state.agents.filter(agent => agent.sessionId !== message.id),
      };
    case 'agent':
      return { ...state, agents: upsert(state.agents, message.agent) };
    case 'limits':
      return { ...state, limits: { ...state.limits, ...message.limits } };
    case 'event':
      return { ...state, event: { kind: message.kind, msg: message.msg } };
    case 'daily':
      return { ...state, daily: message.daily };
    case 'settings':
      return { ...state, settings: withSettingsDefaults(message.settings, state.settings?.enabledProviders) };
    case 'providers':
      return { ...state, providers: message.providers };
    case 'workspaces':
      return { ...state, workspaces: message.workspaces };
    case 'roles':
      return { ...state, roles: message.roles };
    case 'layouts':
      return { ...state, layouts: message.layouts };
    case 'officeLayout':
      return { ...state, officeLayouts: { ...state.officeLayouts, [message.workspaceId]: { layout: message.layout, corrupt: false } } };
    case 'agentRun':
      return { ...state, agentRuns: upsert(state.agentRuns, message.agent) };
    case 'ctl':
      return { ...state, controlled: upsert(state.controlled, message.session) };
    case 'chat': {
      const current = state.chat[message.sessionId];
      if (!current) return state;
      let items: ChatItem[];
      if (message.reset) items = message.items;
      else if (message.older) {
        const first = current.items[0]?.seq ?? Infinity;
        items = [...message.items.filter(item => item.seq < first), ...current.items];
      } else {
        const last = current.items.at(-1)?.seq ?? -Infinity;
        const fresh = message.items.filter(item => item.seq > last);
        if (!fresh.length) return state;
        items = [...current.items, ...fresh];
      }
      // hasMore only describes the older end: appends keep what is known.
      const hasMore = message.reset || message.older ? message.hasMore : current.hasMore;
      return { ...state, chat: { ...state.chat, [message.sessionId]: { items, hasMore, delta: message.reset ? '' : current.delta } } };
    }
    case 'chatDelta': {
      const current = state.chat[message.sessionId];
      if (!current || current.delta === message.text) return state;
      return { ...state, chat: { ...state.chat, [message.sessionId]: { ...current, delta: message.text } } };
    }
    default:
      return state;
  }
}

export interface Transport {
  send(msg: ClientMsg): void;
  onMessage(cb: (msg: ServerMsg) => void): () => void;
  onConnection(cb: (connected: boolean) => void): () => void;
}

export type CoreStore = ReturnType<typeof createCoreStore>;

export function createCoreStore(transport: Transport) {
  const subscribers = new Set<() => void>();
  const events = new Set<(event: DashEvent, state: DashState) => void>();
  const terminals = new Set<(message: TerminalMessage) => void>();
  const handoffs = new Set<(message: HandoffDoneMsg) => void>();
  // Outstanding `older` requests: requestId -> targetId. A reset for the target forgets them,
  // so a late `older` reply (which carries no reset generation) is dropped.
  const pendingOlder = new Map<number, string>();
  const pendingChatOlder = new Map<number, string>();
  const pendingRequests = new Map<number, {
    resolve: (reply: ServerCtlReply) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>; handoffSource?: string;
  }>();
  const acceptedHandoffs = new Map<number, string>();
  // Completion is broadcast across ports, so each store needs its own request ID range.
  const [high, low] = crypto.getRandomValues(new Uint32Array(2));
  let lastRequestId = (high & 0xffff) * 2 ** 32 + low;
  let state = initialDashState;
  let detach: (() => void) | undefined;

  function publish(next: DashState) {
    if (state === next) return;
    state = next;
    subscribers.forEach(notify => notify());
  }

  function forgetOlder(targetId?: string) {
    for (const [requestId, target] of pendingOlder) if (targetId === undefined || target === targetId) pendingOlder.delete(requestId);
  }

  function forgetChatOlder(sessionId?: string) {
    for (const [requestId, target] of pendingChatOlder) if (sessionId === undefined || target === sessionId) pendingChatOlder.delete(requestId);
  }

  function failRequests(reason: string) {
    for (const [id, entry] of [...pendingRequests]) {
      pendingRequests.delete(id);
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
  }

  function handleMessage(message: ServerMsg) {
    if (!message || (!state.connected && message.type !== 'snapshot')) return;
    if (message.type === 'ctlReply') {
      const entry = pendingRequests.get(message.requestId);
      if (!entry) return;
      pendingRequests.delete(message.requestId);
      clearTimeout(entry.timer);
      if (message.ok && entry.handoffSource !== undefined) acceptedHandoffs.set(message.requestId, entry.handoffSource);
      entry.resolve(message);
      return;
    }
    if (message.type === 'handoffDone') {
      if (message.requestId !== SELF_HANDOFF_REQUEST_ID) {
        if (acceptedHandoffs.get(message.requestId) !== message.sourceSessionId) return;
        acceptedHandoffs.delete(message.requestId);
      }
      handoffs.forEach(notify => notify(message));
      return;
    }
    if (message.type === 'chat') {
      if (message.reset) forgetChatOlder(message.sessionId);
      else if (message.older) {
        if (message.requestId === undefined || pendingChatOlder.get(message.requestId) !== message.sessionId) return;
        pendingChatOlder.delete(message.requestId);
      }
    }
    if (message.type === 'conv' || message.type === 'diff') {
      if (message.type === 'conv') {
        if (message.reset) forgetOlder(message.targetId);
        else if (message.older) {
          if (message.requestId === undefined || pendingOlder.get(message.requestId) !== message.targetId) return;
          pendingOlder.delete(message.requestId);
        }
      }
      terminals.forEach(notify => notify(message));
      return;
    }
    const next = dashReducer(state, message);
    publish(next);
    if (message.type === 'event') events.forEach(notify => notify({ kind: message.kind, msg: message.msg }, next));
  }

  function handleConnection(connected: boolean) {
    // A new port: nothing from the old one can still be answered.
    forgetOlder();
    forgetChatOlder();
    failRequests('disconnected');
    acceptedHandoffs.clear();
    if (connected) return; // Wait for the snapshot; it marks the state connected.
    if (state.connected) publish({ ...state, connected: false });
  }

  function setOfficeLayout(workspaceId: string, entry: OfficeLayoutState) {
    publish({ ...state, officeLayouts: { ...state.officeLayouts, [workspaceId]: entry } });
  }

  const store = {
    getSnapshot: () => state,
    subscribe(notify: () => void) {
      subscribers.add(notify);
      if (!detach) {
        const stopMessages = transport.onMessage(handleMessage);
        const stopConnection = transport.onConnection(handleConnection);
        detach = () => { stopMessages(); stopConnection(); };
      }
      return () => {
        subscribers.delete(notify);
        if (subscribers.size) return;
        // State is kept: the transport buffers messages while nobody listens, so a
        // later subscriber continues from here instead of waiting for a new snapshot.
        detach?.();
        detach = undefined;
      };
    },
    send(message: ClientMsg) {
      if (message.type === 'older' && message.requestId !== undefined) pendingOlder.set(message.requestId, message.targetId);
      else if (message.type === 'unsubscribe' || message.type === 'subscribe') forgetOlder(message.targetId);
      else if (message.type === 'chatOlder') {
        // A page request always carries an id, so its reply can be matched (and dropped after a reset).
        const requestId = message.requestId ?? ++lastRequestId;
        message = { ...message, requestId };
        pendingChatOlder.set(requestId, message.sessionId);
      } else if (message.type === 'chatSubscribe') {
        forgetChatOlder(message.sessionId);
        if (!state.chat[message.sessionId]) publish({ ...state, chat: { ...state.chat, [message.sessionId]: { items: [], hasMore: false, delta: '' } } });
      } else if (message.type === 'chatUnsubscribe') {
        forgetChatOlder(message.sessionId);
        if (state.chat[message.sessionId]) {
          const rest = { ...state.chat };
          delete rest[message.sessionId];
          publish({ ...state, chat: rest });
        }
      }
      transport.send(message);
    },
    /** Sends a session command and resolves with its ctlReply (ok or not). Rejects with timeout or disconnected. */
    request<T extends CtlRequest | WorktreeRequest | LayoutRequest | OfficeRequest | TerminalRequest>(message: T):
      Promise<T extends TerminalRequest ? TerminalReplyMsg : T extends OfficeRequest ? OfficeReplyMsg : T extends LayoutRequest ? LayoutReplyMsg<LayoutStorageError>
        : T extends WorktreeRequest ? WorktreeReplyMsg : CtlReply> {
      if (!state.connected) return Promise.reject(new Error('disconnected'));
      const requestId = ++lastRequestId;
      const timeout = message.type === 'ctlAgentWorktreeResolve' ? 600_000
        : message.type === 'ctlAgentWorktreePreview' ? 300_000 : requestTimeoutMs;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRequests.delete(requestId);
          reject(new Error('timeout'));
        }, timeout);
        const handoffSource = message.type === 'ctlHandoff' ? message.sessionId
          : message.type === 'ctlExternalHandoff' ? message.targetId : undefined;
        // Each request ID keeps its original command and accepts that command's reply vocabulary.
        pendingRequests.set(requestId, { resolve: resolve as (reply: ServerCtlReply) => void, reject, timer, handoffSource });
        transport.send({ ...message, requestId });
      });
    },
    /** Fetches a floor's layout into `officeLayouts`. Other errors (and timeouts) mark it `failed`. */
    async loadOfficeLayout(workspaceId: string): Promise<void> {
      try {
        const reply = await store.request({ type: 'ctlOfficeGet', workspaceId });
        if (reply.ok) setOfficeLayout(workspaceId, { layout: reply.officeLayout ?? null, corrupt: false });
        else if (reply.error === 'office-layout-corrupt') setOfficeLayout(workspaceId, { layout: null, corrupt: true });
        else setOfficeLayout(workspaceId, { layout: null, corrupt: false, failed: true });
      } catch {
        setOfficeLayout(workspaceId, { layout: null, corrupt: false, failed: true });
      }
    },
    async saveOfficeLayout(workspaceId: string, layout: OfficeLayout): Promise<OfficeReplyMsg> {
      const reply = await store.request({ type: 'ctlOfficeSave', workspaceId, layout });
      if (reply.ok) setOfficeLayout(workspaceId, { layout, corrupt: false });
      return reply;
    },
    async resetOfficeLayout(workspaceId: string): Promise<OfficeReplyMsg> {
      const reply = await store.request({ type: 'ctlOfficeReset', workspaceId });
      if (reply.ok) setOfficeLayout(workspaceId, { layout: null, corrupt: false });
      return reply;
    },
    onEvent(notify: (event: DashEvent, state: DashState) => void) {
      events.add(notify);
      return () => { events.delete(notify); };
    },
    onTerminal(notify: (message: TerminalMessage) => void) {
      terminals.add(notify);
      return () => { terminals.delete(notify); };
    },
    /** Completions for hand-off requests accepted on this store's connection. */
    onHandoffDone(notify: (message: HandoffDoneMsg) => void) {
      handoffs.add(notify);
      return () => { handoffs.delete(notify); };
    },
  };
  return store;
}

// Without the preload bridge the UI stays disconnected instead of crashing.
const offline: Transport = { send() {}, onMessage: () => () => {}, onConnection: () => () => {} };

let store: CoreStore | undefined;
function appStore() {
  return store ??= createCoreStore(window.core ?? offline);
}

export const send = (message: ClientMsg) => appStore().send(message);
export const request = (message: CtlRequest) => appStore().request(message);
export const requestWorktree = (message: WorktreeRequest) => appStore().request(message);
export const requestLayout = (message: LayoutRequest) => appStore().request(message);
export const loadOfficeLayout = (workspaceId: string) => appStore().loadOfficeLayout(workspaceId);
export const saveOfficeLayout = (workspaceId: string, layout: OfficeLayout) => appStore().saveOfficeLayout(workspaceId, layout);
export const resetOfficeLayout = (workspaceId: string) => appStore().resetOfficeLayout(workspaceId);
export const onEvent: CoreStore['onEvent'] = notify => appStore().onEvent(notify);
export const onTerminal: CoreStore['onTerminal'] = notify => appStore().onTerminal(notify);
export const onHandoffDone: CoreStore['onHandoffDone'] = notify => appStore().onHandoffDone(notify);

export function useCore() {
  const core = appStore();
  return useSyncExternalStore(core.subscribe, core.getSnapshot);
}
