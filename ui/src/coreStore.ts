import { useSyncExternalStore } from 'react';
import type { Agent, ClientMsg, DailyTokens, EventKind, Limits, ServerMsg, ServerSettings, Session } from '@shared/types';

type DashEvent = { kind: EventKind; msg: string };
type TerminalMessage = Extract<ServerMsg, { type: 'conv' | 'diff' }>;

export interface DashState {
  sessions: Session[];
  agents: Agent[];
  limits: Limits;
  daily: DailyTokens[];
  settings: ServerSettings | null;
  connected: boolean;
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
  connected: false,
  event: null,
};

function upsert<T extends { id: string }>(items: T[], item: T) {
  const index = items.findIndex(entry => entry.id === item.id);
  if (index < 0) return [...items, item];
  const next = items.slice();
  next[index] = item;
  return next;
}

export function dashReducer(state: DashState, message: ServerMsg): DashState {
  switch (message.type) {
    case 'snapshot': {
      const { sessions, agents, limits, daily, settings } = message;
      return { ...initialDashState, sessions, agents, limits, daily, settings, connected: true };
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
      return { ...state, settings: message.settings };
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
  // Outstanding `older` requests: requestId -> targetId. A reset for the target forgets them,
  // so a late `older` reply (which carries no reset generation) is dropped.
  const pendingOlder = new Map<number, string>();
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

  function handleMessage(message: ServerMsg) {
    if (!message || (!state.connected && message.type !== 'snapshot')) return;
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
    if (connected) return; // Wait for the snapshot; it marks the state connected.
    if (state.connected) publish({ ...state, connected: false });
  }

  return {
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
      transport.send(message);
    },
    onEvent(notify: (event: DashEvent, state: DashState) => void) {
      events.add(notify);
      return () => { events.delete(notify); };
    },
    onTerminal(notify: (message: TerminalMessage) => void) {
      terminals.add(notify);
      return () => { terminals.delete(notify); };
    },
  };
}

// Without the preload bridge the UI stays disconnected instead of crashing.
const offline: Transport = { send() {}, onMessage: () => () => {}, onConnection: () => () => {} };

let store: CoreStore | undefined;
function appStore() {
  return store ??= createCoreStore(window.core ?? offline);
}

export const send = (message: ClientMsg) => appStore().send(message);
export const onEvent: CoreStore['onEvent'] = notify => appStore().onEvent(notify);
export const onTerminal: CoreStore['onTerminal'] = notify => appStore().onTerminal(notify);

export function useCore() {
  const core = appStore();
  return useSyncExternalStore(core.subscribe, core.getSnapshot);
}
