import { expect, test, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../src/settings';
import type { ServerMsg, Session } from '../../shared/types';
import { Store } from '../src/store';

const start = 1_000_000;
const minute = 60_000;
const stuckAt = start + DEFAULT_SETTINGS.stuckMinutes * minute;
const task = 'WebSocket sunucusunu yaz';
const session: Session = {
  id: 'claude:parent', provider: 'claude', model: null,
  project: 'project', workspace: 'workspace', cwd: 'C:/workspace/project',
  startedAt: start, active: true, endedAt: null, contextPct: null, tokens: null,
  agentIds: ['codex:agent'],
};
const agent = {
  id: 'codex:agent', provider: 'codex', model: null, task, now: '',
  tokens: null, steps: 1, startedAt: start, lastEventAt: start, endedAt: null,
  sessionId: session.id, link: 'exact', cwd: session.cwd,
  diff: { files: 0, added: 0, removed: 0 },
  finished: null, openToolCall: false,
} as const;

function setup() {
  const store = new Store();
  const messages: ServerMsg[] = [];
  store.on('msg', (message: ServerMsg) => messages.push(message));
  return { store, messages, events: () => messages.filter(message => message.type === 'event') };
}

const limitMsg = (window: string, pct: number) => JSON.stringify({ k: 'limit', window, pct });

test('snapshots read current workspaces', () => {
  const workspace = { id: 'w1', path: '/workspace', name: 'Workspace', createdAt: start, lastUsedAt: start, archived: false };
  let workspaces = [workspace];
  const store = new Store(undefined, undefined, undefined, () => workspaces);
  expect(store.snapshot().workspaces).toEqual([workspace]);
  workspaces = [{ ...workspace, archived: true }];
  expect(store.snapshot().workspaces).toEqual(workspaces);
  expect(new Store().snapshot().workspaces).toEqual([]);
});

test.each([
  ['run', 'done'],
  ['run', 'err'],
  ['stuck', 'done'],
  ['stuck', 'err'],
] as const)('%s to %s emits one event and stays terminal', (from, finished) => {
  const { store, messages, events } = setup();
  store.upsertAgent({ ...agent, openToolCall: true }, start);
  if (from === 'stuck') store.tick(stuckAt);
  messages.length = 0;

  const endedAt = stuckAt + 1;
  const update = { ...agent, openToolCall: true, finished, endedAt };
  store.upsertAgent(update, endedAt);
  store.upsertAgent(update, endedAt);
  store.tick(endedAt + 10 * minute);

  expect(events()).toEqual([
    { type: 'event', kind: finished, msg: JSON.stringify({ k: 'agent', provider: 'codex', task, status: finished }), agentId: agent.id },
  ]);
  expect(store.snapshot().agents[0]).toMatchObject({ status: finished, longToolCall: false, endedAt });
});

test.each([false, true])('run to stuck emits one event with openToolCall=%s', (openToolCall) => {
  const { store, events } = setup();
  store.upsertAgent({ ...agent, openToolCall }, start);
  store.tick(stuckAt - 1);
  expect(store.snapshot().agents[0]).toMatchObject({ status: 'run', longToolCall: false });
  expect(events()).toEqual([]);

  store.tick(stuckAt);
  store.tick(stuckAt + 1);
  expect(store.snapshot().agents[0]).toMatchObject({ status: 'stuck', longToolCall: openToolCall });
  expect(events()).toEqual([
    { type: 'event', kind: 'stuck', msg: JSON.stringify({ k: 'agent', provider: 'codex', task, status: 'stuck' }), agentId: agent.id },
  ]);
});

test('a new event restores a stuck agent without a notification and can get stuck again', () => {
  const { store, messages, events } = setup();
  store.upsertAgent({ ...agent, openToolCall: true }, start);
  store.tick(stuckAt);
  messages.length = 0;

  store.upsertAgent({ ...agent, lastEventAt: stuckAt + 1 }, stuckAt + 1);
  expect(store.snapshot().agents[0]).toMatchObject({ status: 'run', longToolCall: false });
  expect(messages.map(message => message.type)).toEqual(['agent']);
  expect(events()).toEqual([]);

  store.tick(stuckAt + 1 + DEFAULT_SETTINGS.stuckMinutes * minute);
  expect(events().map(event => event.kind)).toEqual(['stuck']);
});

test.each(['done', 'err'] as const)('an agent first seen as %s can return to running without an event', (finished) => {
  const { store, events } = setup();
  store.upsertAgent({ ...agent, finished, endedAt: start }, start);
  store.tick(stuckAt);
  expect(store.snapshot().agents[0]).toMatchObject({ status: finished });
  store.upsertAgent({ ...agent, lastEventAt: stuckAt }, stuckAt);
  expect(store.snapshot().agents[0]).toMatchObject({ status: 'run' });
  expect(events()).toEqual([]);
});

test('a stale agent is stuck immediately on first upsert without a transition event', () => {
  const { store, events } = setup();
  store.upsertAgent({ ...agent, openToolCall: true }, stuckAt);
  expect(store.snapshot().agents[0]).toMatchObject({ status: 'stuck', longToolCall: true });
  store.tick(stuckAt + 1);
  expect(events()).toEqual([]);
});

test('limits notify per window at 80% and rearm when a window disappears or drops below it', () => {
  const { store, events } = setup();
  const update = (fiveHour: number | null, weekly: number) => store.setLimits({
    codex: {
      fiveHour: fiveHour === null ? null : { usedPct: fiveHour, resetsAt: null },
      weekly: { usedPct: weekly, resetsAt: null },
      updatedAt: start,
    },
  });

  update(79, 79);
  expect(events()).toHaveLength(0);
  update(80, 79);
  update(85, 80);
  update(null, 80);
  update(87, 81);
  expect(events()).toEqual([
    { type: 'event', kind: 'limit', msg: limitMsg('codex.fiveHour', 80), agentId: null },
    { type: 'event', kind: 'limit', msg: limitMsg('codex.weekly', 80), agentId: null },
    { type: 'event', kind: 'limit', msg: limitMsg('codex.fiveHour', 87), agentId: null },
  ]);

  update(79, 80);
  update(81, 85);
  expect(events()).toHaveLength(4);
  expect(events()[3]).toMatchObject({ kind: 'limit', msg: limitMsg('codex.fiveHour', 81) });
});

test('settings update the stuck and limit thresholds and emit a settings message', () => {
  const { store, messages, events } = setup();
  const settings = { ...DEFAULT_SETTINGS, stuckMinutes: 1, limitPct: 90 };
  store.applySettings(settings);
  expect(messages).toEqual([{ type: 'settings', settings }]);

  store.upsertAgent(agent, start);
  store.tick(start + minute);
  store.setLimits({ claude: { fiveHour: { usedPct: 89, resetsAt: null }, weekly: null, updatedAt: start } });
  expect(events().map(event => event.kind)).toEqual(['stuck']);
  store.setLimits({ claude: { fiveHour: { usedPct: 90, resetsAt: null }, weekly: null, updatedAt: start } });
  expect(events().map(event => event.kind)).toEqual(['stuck', 'limit']);
  expect(store.snapshot().settings).toEqual(settings);
});

test.each([
  { stuckMinutes: 0 },
  { stuckMinutes: 1.5 },
  { limitPct: 0 },
  { limitPct: 101 },
  { agyIntervalMin: 0.5 },
  { agyIntervalMin: Infinity },
])('rejects invalid settings without applying or emitting them (%j)', (invalid) => {
  const { store, messages } = setup();
  expect(() => store.applySettings({ ...DEFAULT_SETTINGS, agyOnlyWhenRunning: false, ...invalid }))
    .toThrow(RangeError);
  expect(store.snapshot().settings).toEqual(DEFAULT_SETTINGS);
  expect(messages).toEqual([]);
});

test('snapshot includes every session, agent and limit provider', () => {
  const { store, messages } = setup();
  const secondSession: Session = { ...session, id: 'agy:main', provider: 'agy', agentIds: [] };
  const secondAgent = { ...agent, id: 'codex:unmatched', sessionId: null, link: 'none' } as const;
  const claude = { fiveHour: null, weekly: { usedPct: 24, resetsAt: null }, updatedAt: start };
  const codex = { fiveHour: { usedPct: 42, resetsAt: null }, weekly: null, updatedAt: start };
  const agy = { geminiFiveHour: null, geminiWeekly: null, argonWeekly: null, updatedAt: null, error: null };

  store.upsertSession(session);
  store.upsertSession(secondSession);
  store.upsertAgent(agent, start);
  store.upsertAgent(secondAgent, start);
  store.setLimits({ claude });
  store.setLimits({ codex });

  const { finished, openToolCall, ...agentFields } = agent;
  expect(store.snapshot()).toEqual({
    type: 'snapshot', terminals: [], sessions: [session, secondSession],
    agents: [
      { ...agentFields, status: 'run', longToolCall: false },
      { ...agentFields, id: secondAgent.id, sessionId: null, link: 'none', status: 'run', longToolCall: false },
    ],
    limits: { claude, codex, agy }, daily: [], settings: DEFAULT_SETTINGS, controlled: [], providers: [], workspaces: [], agentRuns: [], layouts: [], currentLayout: null, currentLayoutCorrupt: false,
  });
  expect(messages.map(message => message.type)).toEqual(['session', 'session', 'agent', 'agent', 'limits', 'limits']);

  store.removeSession(secondSession.id);
  expect(messages.at(-1)).toEqual({ type: 'sessionRemoved', id: secondSession.id });
  expect(store.snapshot().sessions).toEqual([session]);
});

test('removing a session drops all its linked agents and individual agents can be removed', () => {
  const { store, messages } = setup();
  const unlinked = { ...agent, id: 'codex:unlinked', sessionId: null, link: 'none' } as const;
  store.upsertSession(session);
  store.upsertAgent(agent, start);
  store.upsertAgent({ ...agent, id: 'codex:second' }, start);
  store.upsertAgent(unlinked, start);
  messages.length = 0;

  store.removeSession(session.id);
  expect(store.snapshot().sessions).toEqual([]);
  expect(store.snapshot().agents.map(({ id }) => id)).toEqual([unlinked.id]);
  expect(messages).toEqual([{ type: 'sessionRemoved', id: session.id }]);

  store.removeAgent(unlinked.id);
  expect(store.snapshot().agents).toEqual([]);
  expect(messages).toHaveLength(1);
});

test('mutating a snapshot cannot change store records or their nested data', () => {
  const { store } = setup();
  const tokens = { input: 1, output: 2, cache: 3 };
  store.upsertSession({ ...session, tokens });
  store.upsertAgent({ ...agent, tokens }, start);
  store.setLimits({ codex: { fiveHour: { usedPct: 42, resetsAt: null }, weekly: null, updatedAt: start } });
  const snapshot = store.snapshot();
  const expected = structuredClone(snapshot);

  snapshot.sessions[0].model = 'changed';
  snapshot.sessions[0].agentIds.length = 0;
  snapshot.sessions[0].tokens!.input = 9;
  snapshot.agents[0].task = 'changed';
  snapshot.agents[0].diff.files = 9;
  snapshot.agents[0].tokens!.output = 9;
  snapshot.limits.codex.updatedAt = null;
  snapshot.limits.codex.fiveHour!.usedPct = 99;
  snapshot.settings.stuckMinutes = 1;

  expect(store.snapshot()).toEqual(expected);
});

test.each(['codex', 'agy'] as const)('%s main sessions expire ten minutes after mtime and reactivate', (provider) => {
  const { store, messages } = setup();
  const main: Session = { ...session, provider, id: `${provider}:main`, agentIds: [] };
  store.upsertSession(session);
  store.upsertSession(main, start, start);
  store.tick(start + 10 * minute - 1);
  expect(store.snapshot().sessions[1].active).toBe(true);

  store.tick(start + 10 * minute);
  expect(store.snapshot().sessions).toEqual([session, { ...main, active: false, endedAt: start }]);
  expect(messages.at(-1)).toEqual({ type: 'session', session: { ...main, active: false, endedAt: start } });

  const mtime = start + 10 * minute + 1;
  store.upsertSession(main, mtime, mtime);
  expect(store.snapshot().sessions[1]).toEqual(main);
});

test('tick expires reader liveness independently of the activity display', () => {
  const { store } = setup();
  store.upsertSession({ ...session, active: false, liveness: 'uncertain' }, start, start);
  store.tick(start + 2 * minute);
  expect(store.snapshot().sessions[0]).toMatchObject({ active: false, liveness: 'stopped' });

  store.upsertSession({ ...session, provider: 'codex', liveness: 'live' }, start, start, { openToolCall: true });
  store.tick(start + 2 * minute);
  expect(store.snapshot().sessions[0]).toMatchObject({ active: true, liveness: 'live' });
  store.tick(start + 10 * minute);
  expect(store.snapshot().sessions[0]).toMatchObject({ active: false, liveness: 'uncertain' });
});

test('a Claude PID disappearing updates both liveness and sidebar activity on tick', () => {
  const { store, messages } = setup();
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  try {
    store.upsertSession(session, start, start, { livePids: [1234] });
    expect(store.snapshot().sessions[0]).toMatchObject({ active: true, liveness: 'live', endedAt: null });
    kill.mockImplementation(() => { throw Object.assign(new Error('fixture exited'), { code: 'ESRCH' }); });
    store.tick(start + minute);
    expect(messages.at(-1)).toMatchObject({ type: 'session', session: { active: false, liveness: 'uncertain', endedAt: start } });
    store.tick(start + 2 * minute);
    expect(messages.at(-1)).toMatchObject({ type: 'session', session: { active: false, liveness: 'stopped', endedAt: start } });
  } finally {
    kill.mockRestore();
  }
});
