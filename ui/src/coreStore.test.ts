import { expect, test, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '@shared/types';
import type { Agent, ClientMsg, ConvLine, ServerMsg, Session } from '@shared/types';
import { createCoreStore, dashReducer, initialDashState } from './coreStore';
import type { Transport } from './coreStore';

const agent: Agent = {
  id: 'codex:one', provider: 'codex', model: null, task: 'Test', now: 'Edit', status: 'run',
  longToolCall: false, tokens: null, steps: 1, startedAt: 1000, lastEventAt: 2000, endedAt: null,
  sessionId: null, link: 'none', cwd: null, diff: { files: 0, added: 0, removed: 0 },
};
const session = {
  id: 'codex:s1', provider: 'codex', model: null, project: 'p', workspace: 'w', cwd: '/w',
  startedAt: 1000, active: true, endedAt: null, contextPct: null, tokens: null, agentIds: [],
} satisfies Session;
const snapshot: Extract<ServerMsg, { type: 'snapshot' }> = {
  type: 'snapshot', agents: [agent], sessions: [], limits: initialDashState.limits,
  daily: [], settings: { ...DEFAULT_SETTINGS, projectsRoot: 'C:/work/projects' },
};
const line = (seq: number): ConvLine => ({ seq, kind: 'out', text: `l${seq}` } as ConvLine);

function fakeTransport() {
  const messageCbs = new Set<(msg: ServerMsg) => void>();
  const connectionCbs = new Set<(connected: boolean) => void>();
  const sent: ClientMsg[] = [];
  const transport: Transport = {
    send: msg => { sent.push(msg); },
    onMessage: cb => { messageCbs.add(cb); return () => { messageCbs.delete(cb); }; },
    onConnection: cb => { connectionCbs.add(cb); return () => { connectionCbs.delete(cb); }; },
  };
  return {
    transport, sent, messageCbs, connectionCbs,
    receive: (msg: ServerMsg) => messageCbs.forEach(cb => cb(msg)),
    connection: (value: boolean) => connectionCbs.forEach(cb => cb(value)),
  };
}

test('a snapshot and a later agent update merge by id', () => {
  const other = { ...agent, id: 'codex:other' };
  const state = dashReducer(initialDashState, { ...snapshot, agents: [agent, other] });
  const updated = { ...agent, status: 'err' as const };
  expect(dashReducer(state, { type: 'agent', agent: updated }).agents).toEqual([updated, other]);
});

test('session upsert, sessionRemoved, limits, daily and settings reduce', () => {
  let state = dashReducer(initialDashState, { ...snapshot, agents: [{ ...agent, sessionId: 'codex:s1' }] });
  state = dashReducer(state, { type: 'session', session });
  expect(state.sessions).toEqual([session]);
  state = dashReducer(state, { type: 'session', session: { ...session, project: 'q' } });
  expect(state.sessions).toHaveLength(1);
  expect(state.sessions[0].project).toBe('q');
  state = dashReducer(state, { type: 'limits', limits: { ...initialDashState.limits, claude: { fiveHour: null, weekly: null, updatedAt: 5 } } });
  expect(state.limits.claude.updatedAt).toBe(5);
  expect(state.limits.codex).toEqual(initialDashState.limits.codex);
  state = dashReducer(state, { type: 'daily', daily: [{ day: '2026-11-30' } as never] });
  expect(state.daily).toHaveLength(1);
  state = dashReducer(state, { type: 'settings', settings: { ...DEFAULT_SETTINGS, stuckMinutes: 7 } });
  expect(state.settings?.stuckMinutes).toBe(7);
  state = dashReducer(state, { type: 'sessionRemoved', id: 'codex:s1' });
  expect(state.sessions).toEqual([]);
  expect(state.agents).toEqual([]);
});

test('snapshot marks connected and an event publishes to onEvent', () => {
  const t = fakeTransport();
  const store = createCoreStore(t.transport);
  const stop = store.subscribe(() => {});
  const events: string[] = [];
  store.onEvent(e => events.push(e.msg));
  t.receive(snapshot);
  t.receive({ type: 'event', kind: 'done', msg: 'hi' } as ServerMsg);
  expect(store.getSnapshot().connected).toBe(true);
  expect(events).toEqual(['hi']);
  stop();
});

test('messages before the first snapshot are ignored', () => {
  const t = fakeTransport();
  const store = createCoreStore(t.transport);
  store.subscribe(() => {});
  t.receive({ type: 'agent', agent });
  expect(store.getSnapshot().agents).toEqual([]);
});

test('connection false keeps last snapshot data but marks connected=false', () => {
  const t = fakeTransport();
  const store = createCoreStore(t.transport);
  const stop = store.subscribe(() => {});
  t.receive(snapshot);
  t.receive({ type: 'agent', agent: { ...agent, steps: 2 } });
  t.connection(false);
  expect(store.getSnapshot()).toMatchObject({ connected: false, agents: [{ steps: 2 }] });
  t.receive({ type: 'agent', agent });
  expect(store.getSnapshot().agents[0].steps).toBe(2);
  t.receive({ ...snapshot, agents: [], settings: { ...snapshot.settings, stuckMinutes: 9 } });
  expect(store.getSnapshot()).toMatchObject({ connected: true, agents: [], settings: { stuckMinutes: 9 } });
  stop();
  expect(t.messageCbs.size).toBe(0);
  expect(t.connectionCbs.size).toBe(0);
});

test('conv and diff go to terminal listeners, not state; send passes through', () => {
  const t = fakeTransport();
  const store = createCoreStore(t.transport);
  store.subscribe(() => {});
  const seen: ServerMsg[] = [];
  store.onTerminal(m => seen.push(m));
  t.receive(snapshot);
  const before = store.getSnapshot();
  t.receive({ type: 'conv', targetId: 'a', lines: [line(1)], older: false, reset: true, hasMore: false });
  t.receive({ type: 'diff', targetId: 'a', files: [] } as ServerMsg);
  expect(seen).toHaveLength(2);
  expect(store.getSnapshot()).toBe(before);
  store.send({ type: 'subscribe', targetId: 'a' });
  expect(t.sent).toEqual([{ type: 'subscribe', targetId: 'a' }]);
});

test('an older reply arriving after a reset is dropped; a matching one is delivered', () => {
  const t = fakeTransport();
  const store = createCoreStore(t.transport);
  store.subscribe(() => {});
  const seen = vi.fn();
  store.onTerminal(seen);
  t.receive(snapshot);
  const older = (requestId: number, seq: number): ServerMsg =>
    ({ type: 'conv', targetId: 'a', lines: [line(seq)], older: true, reset: false, hasMore: true, requestId });
  store.send({ type: 'older', targetId: 'a', beforeSeq: 10, requestId: 1 });
  t.receive(older(1, 5));
  expect(seen).toHaveBeenCalledTimes(1);
  store.send({ type: 'older', targetId: 'a', beforeSeq: 5, requestId: 2 });
  t.receive({ type: 'conv', targetId: 'a', lines: [line(20)], older: false, reset: true, hasMore: false });
  t.receive(older(2, 3));
  expect(seen).toHaveBeenCalledTimes(2);
  expect(seen.mock.calls[1][0]).toMatchObject({ reset: true });
  t.receive(older(99, 1));
  expect(seen).toHaveBeenCalledTimes(2);
});

test('the last unsubscribe keeps state; a re-subscribe still applies deltas', () => {
  const t = fakeTransport();
  const store = createCoreStore(t.transport);
  const stop = store.subscribe(() => {});
  t.receive(snapshot);
  stop();
  expect(t.messageCbs.size).toBe(0);
  expect(store.getSnapshot()).toMatchObject({ connected: true, agents: [agent] });
  store.subscribe(() => {});
  t.receive({ type: 'agent', agent: { ...agent, steps: 3 } });
  expect(store.getSnapshot().agents[0].steps).toBe(3);
});

test('connection(true) after false waits for a snapshot and forgets pending older requests', () => {
  const t = fakeTransport();
  const store = createCoreStore(t.transport);
  store.subscribe(() => {});
  const seen = vi.fn();
  store.onTerminal(seen);
  t.receive(snapshot);
  store.send({ type: 'older', targetId: 'a', beforeSeq: 10, requestId: 1 });
  t.connection(false);
  t.connection(true);
  t.receive({ type: 'agent', agent: { ...agent, steps: 9 } });
  expect(store.getSnapshot()).toMatchObject({ connected: false });
  expect(store.getSnapshot().agents[0].steps).toBe(1);
  t.receive(snapshot);
  expect(store.getSnapshot().connected).toBe(true);
  t.receive({ type: 'conv', targetId: 'a', lines: [line(1)], older: true, reset: false, hasMore: true, requestId: 1 });
  expect(seen).not.toHaveBeenCalled();
});

test('a repeated connection(false) does not notify again', () => {
  const t = fakeTransport();
  const store = createCoreStore(t.transport);
  const notify = vi.fn();
  store.subscribe(notify);
  t.receive(snapshot);
  t.connection(false);
  const calls = notify.mock.calls.length;
  t.connection(false);
  expect(notify).toHaveBeenCalledTimes(calls);
});

test('subscribe forgets pending older requests for that target', () => {
  const t = fakeTransport();
  const store = createCoreStore(t.transport);
  store.subscribe(() => {});
  const seen = vi.fn();
  store.onTerminal(seen);
  t.receive(snapshot);
  store.send({ type: 'older', targetId: 'a', beforeSeq: 10, requestId: 4 });
  store.send({ type: 'subscribe', targetId: 'a' });
  t.receive({ type: 'conv', targetId: 'a', lines: [line(1)], older: true, reset: false, hasMore: true, requestId: 4 });
  expect(seen).not.toHaveBeenCalled();
});

test('an older reply without a requestId is dropped', () => {
  const t = fakeTransport();
  const store = createCoreStore(t.transport);
  store.subscribe(() => {});
  const seen = vi.fn();
  store.onTerminal(seen);
  t.receive(snapshot);
  t.receive({ type: 'conv', targetId: 'a', lines: [line(1)], older: true, reset: false, hasMore: true });
  expect(seen).not.toHaveBeenCalled();
});
