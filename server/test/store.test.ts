import { expect, test } from 'vitest';
import { DEFAULT_SETTINGS } from '../../shared/types';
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

test.each([
  ['run', 'done', 'bitti'],
  ['run', 'err', 'hata verdi'],
  ['stuck', 'done', 'bitti'],
  ['stuck', 'err', 'hata verdi'],
] as const)('%s to %s emits one event and stays terminal', (from, finished, suffix) => {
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
    { type: 'event', kind: finished, msg: `codex · ${task} ${suffix}`, agentId: agent.id },
  ]);
  expect(store.snapshot().agents[0]).toMatchObject({ status: finished, longToolCall: false, endedAt });
});

test.each([false, true])('run to stuck emits one event with openToolCall=%s', (openToolCall) => {
  const { store, events } = setup();
  store.upsertAgent({ ...agent, openToolCall });
  store.tick(stuckAt - 1);
  expect(store.snapshot().agents[0]).toMatchObject({ status: 'run', longToolCall: false });
  expect(events()).toEqual([]);

  store.tick(stuckAt);
  store.tick(stuckAt + 1);
  expect(store.snapshot().agents[0]).toMatchObject({ status: 'stuck', longToolCall: openToolCall });
  expect(events()).toEqual([
    { type: 'event', kind: 'stuck', msg: `codex · ${task} takıldı`, agentId: agent.id },
  ]);
});

test('a new event restores a stuck agent without a notification and can get stuck again', () => {
  const { store, messages, events } = setup();
  store.upsertAgent({ ...agent, openToolCall: true });
  store.tick(stuckAt);
  messages.length = 0;

  store.upsertAgent({ ...agent, lastEventAt: stuckAt + 1 });
  expect(store.snapshot().agents[0]).toMatchObject({ status: 'run', longToolCall: false });
  expect(messages.map(message => message.type)).toEqual(['agent']);
  expect(events()).toEqual([]);

  store.tick(stuckAt + 1 + DEFAULT_SETTINGS.stuckMinutes * minute);
  expect(events().map(event => event.kind)).toEqual(['stuck']);
});

test('an agent already finished on its first upsert has no transition event', () => {
  const { store, events } = setup();
  store.upsertAgent({ ...agent, finished: 'done', endedAt: start });
  store.tick(stuckAt);
  expect(store.snapshot().agents[0]).toMatchObject({ status: 'done' });
  expect(events()).toEqual([]);
});

test('limits notify per window at 80% and rearm only after dropping below it', () => {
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
    { type: 'event', kind: 'limit', msg: 'Codex · 5 saatlik kullanım %80', agentId: null },
    { type: 'event', kind: 'limit', msg: 'Codex · haftalık kullanım %80', agentId: null },
  ]);

  update(79, 80);
  update(81, 85);
  expect(events()).toHaveLength(3);
  expect(events()[2]).toMatchObject({ kind: 'limit', msg: 'Codex · 5 saatlik kullanım %81' });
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

test('snapshot includes every session, agent and limit provider', () => {
  const { store, messages } = setup();
  const secondSession: Session = { ...session, id: 'agy:main', provider: 'agy', agentIds: [] };
  const secondAgent = { ...agent, id: 'codex:unmatched', sessionId: null, link: 'none' } as const;
  const claude = { fiveHour: null, weekly: { usedPct: 24, resetsAt: null }, updatedAt: start };
  const codex = { fiveHour: { usedPct: 42, resetsAt: null }, weekly: null, updatedAt: start };
  const agy = { geminiFiveHour: null, geminiWeekly: null, argonWeekly: null, updatedAt: null, error: null };

  store.upsertSession(session);
  store.upsertSession(secondSession);
  store.upsertAgent(agent);
  store.upsertAgent(secondAgent);
  store.setLimits({ claude });
  store.setLimits({ codex });

  const { finished, openToolCall, ...agentFields } = agent;
  expect(store.snapshot()).toEqual({
    type: 'snapshot', sessions: [session, secondSession],
    agents: [
      { ...agentFields, status: 'run', longToolCall: false },
      { ...agentFields, id: secondAgent.id, sessionId: null, link: 'none', status: 'run', longToolCall: false },
    ],
    limits: { claude, codex, agy }, daily: [], settings: DEFAULT_SETTINGS,
  });
  expect(messages.map(message => message.type)).toEqual(['session', 'session', 'agent', 'agent', 'limits', 'limits']);

  store.removeSession(secondSession.id);
  expect(messages.at(-1)).toEqual({ type: 'sessionRemoved', id: secondSession.id });
  expect(store.snapshot().sessions).toEqual([session]);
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
