import { afterEach, expect, test, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '@shared/types';
import type { Agent, ServerMsg } from '@shared/types';
import { createDashClient, dashReducer, initialDashState } from './ws';

const agent: Agent = {
  id: 'codex:one', provider: 'codex', model: null, task: 'Test', now: 'Edit', status: 'run',
  longToolCall: false, tokens: null, steps: 1, startedAt: 1000, lastEventAt: 2000, endedAt: null,
  sessionId: null, link: 'none', cwd: null, diff: { files: 0, added: 0, removed: 0 },
};
const snapshot: Extract<ServerMsg, { type: 'snapshot' }> = {
  type: 'snapshot', agents: [agent], sessions: [], limits: initialDashState.limits,
  daily: [], settings: { ...DEFAULT_SETTINGS, projectsRoot: 'C:/work/projects' },
};

class MockSocket extends EventTarget {
  static instances: MockSocket[] = [];
  constructor(public url: string) {
    super();
    MockSocket.instances.push(this);
  }
  receive(message: ServerMsg) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
  }
  close() {
    this.dispatchEvent(new Event('close'));
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  MockSocket.instances = [];
});

test('a snapshot and a later agent update merge by id', () => {
  const other = { ...agent, id: 'codex:other' };
  const state = dashReducer(initialDashState, { ...snapshot, agents: [agent, other] });
  const updated = { ...agent, status: 'err' as const };
  expect(dashReducer(state, { type: 'agent', agent: updated }).agents).toEqual([updated, other]);
});

test('a reconnect waits for and replaces state with the next snapshot', () => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', MockSocket);
  const client = createDashClient(() => 'ws://localhost:4317/ws');
  const stop = client.subscribe(() => {});
  const first = MockSocket.instances[0];
  first.receive(snapshot);
  first.receive({ type: 'agent', agent: { ...agent, steps: 2 } });
  expect(client.getSnapshot()).toMatchObject({ connected: true, agents: [{ steps: 2 }] });

  first.close();
  expect(client.getSnapshot().connected).toBe(false);
  vi.advanceTimersByTime(499);
  expect(MockSocket.instances).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(MockSocket.instances).toHaveLength(2);

  const next = MockSocket.instances[1];
  next.receive({ ...snapshot, agents: [], settings: { ...snapshot.settings, stuckMinutes: 9 } });
  first.receive({ type: 'agent', agent });
  expect(client.getSnapshot()).toMatchObject({ connected: true, agents: [], settings: { stuckMinutes: 9 } });
  stop();
  vi.advanceTimersByTime(5000);
  expect(MockSocket.instances).toHaveLength(2);
});
