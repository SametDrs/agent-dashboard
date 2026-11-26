import { useSyncExternalStore } from 'react';
import type { Agent, ClientMsg, DailyTokens, EventKind, Limits, ServerMsg, ServerSettings, Session } from '@shared/types';

type DashEvent = { kind: EventKind; msg: string };
type TerminalMessage = Extract<ServerMsg, { type: 'conv' | 'diff' }>;

interface DashState {
  sessions: Session[];
  agents: Agent[];
  limits: Limits;
  daily: DailyTokens[];
  settings: ServerSettings | null;
  connected: boolean;
  latencyMs: number | null;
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
  latencyMs: null,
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
      return { ...initialDashState, sessions, agents, limits, daily, settings, connected: true, latencyMs: state.latencyMs };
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

export function dashboardSocketUrl() {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws`;
}

export function createDashClient(url: () => string) {
  const subscribers = new Set<() => void>();
  const events = new Set<(event: DashEvent, state: DashState) => void>();
  const terminals = new Set<(message: TerminalMessage) => void>();
  let state = initialDashState;
  let socket: WebSocket | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let delay = 500;

  function publish(next: DashState) {
    if (state === next) return;
    state = next;
    subscribers.forEach(notify => notify());
  }

  function connect() {
    reconnect = undefined;
    const startedAt = performance.now();
    const current = new WebSocket(url());
    socket = current;
    current.addEventListener('message', ({ data }) => {
      if (socket !== current || typeof data !== 'string') return;
      let message: ServerMsg;
      try { message = JSON.parse(data); } catch { return; }
      if (!message || (!state.connected && message.type !== 'snapshot')) return;
      if (message.type === 'conv' || message.type === 'diff') {
        terminals.forEach(notify => notify(message));
        return;
      }
      const next = dashReducer(state, message);
      if (!state.connected && message.type === 'snapshot') {
        delay = 500;
        next.latencyMs = Math.round(performance.now() - startedAt);
      }
      publish(next);
      if (message.type === 'event') events.forEach(notify => notify({ kind: message.kind, msg: message.msg }, next));
    });
    current.addEventListener('close', () => {
      if (socket !== current) return;
      socket = undefined;
      reconnect = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 5000);
      publish({ ...state, connected: false, latencyMs: null });
    });
  }

  return {
    getSnapshot: () => state,
    subscribe(notify: () => void) {
      subscribers.add(notify);
      if (!socket && reconnect === undefined) connect();
      return () => {
        subscribers.delete(notify);
        if (subscribers.size) return;
        clearTimeout(reconnect);
        reconnect = undefined;
        delay = 500;
        const current = socket;
        socket = undefined;
        current?.close();
        state = initialDashState;
      };
    },
    send(message: ClientMsg) {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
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

const client = createDashClient(dashboardSocketUrl);

export const { send, onEvent, onTerminal } = client;

export function useDash() {
  return useSyncExternalStore(client.subscribe, client.getSnapshot);
}
