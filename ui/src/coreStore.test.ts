import { expect, test, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '@shared/types';
import type { Agent, AgentRunView, ChatItem, ClientMsg, ControlledSession, ConvLine, HandoffDoneMsg, RoleInput, RoleView, ServerMsg, ServerSettings, Session } from '@shared/types';
import { createCoreStore, dashReducer, initialDashState } from './coreStore';
import type { CtlReply, Transport } from './coreStore';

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
  type: 'snapshot', terminals: [], agents: [agent], sessions: [], limits: initialDashState.limits,
  daily: [], settings: { ...DEFAULT_SETTINGS, sidebarFolders: ['C:/work/projects'] }, controlled: [], providers: [], workspaces: [], roles: [], agentRuns: [], layouts: [], currentLayout: null, currentLayoutCorrupt: false,
};
const line = (seq: number): ConvLine => ({ seq, kind: 'out', text: `l${seq}` } as ConvLine);

test('layout broadcasts replace the saved list and snapshots replace the current layout and corruption flag', () => {
  const saved = { id: 'focus', name: 'Focus', updatedAt: 1 };
  const state = dashReducer(initialDashState, { ...snapshot, layouts: [saved], currentLayout: { template: 'office' } });
  expect(state).toMatchObject({ layouts: [saved], currentLayout: { template: 'office' } });
  const renamed = { ...saved, name: 'Review' };
  const updated = dashReducer(state, { type: 'layouts', layouts: [renamed] });
  expect(updated).toMatchObject({ layouts: [renamed], currentLayout: { template: 'office' } });
  const corrupt = dashReducer(updated, { ...snapshot, currentLayoutCorrupt: true });
  expect(corrupt).toMatchObject({ layouts: [], currentLayout: null, currentLayoutCorrupt: true });
  expect(dashReducer(corrupt, snapshot)).toMatchObject({ currentLayout: null, currentLayoutCorrupt: false });
});

test('agent runs update by id and a new snapshot replaces them', () => {
  const agent: AgentRunView = { id: 'a1', state: 'pending-approval', parentId: 'p1', sessionId: null, workspaceId: 'w1',
    roleId: 'r1', role: 'editor', provider: 'claude', taskPreview: 'Edit docs', updatedAt: 1, result: null, error: null };
  const state = dashReducer(initialDashState, { ...snapshot, agentRuns: [agent] });
  expect(state.agentRuns).toEqual([agent]);
  const completed = { ...agent, state: 'completed' as const, sessionId: 'c1', updatedAt: 2 };
  const updated = dashReducer(state, { type: 'agentRun', agent: completed });
  expect(updated.agentRuns).toEqual([completed]);
  expect(dashReducer(updated, snapshot).agentRuns).toEqual([]);
});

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

function terminalStore() {
  const port = fakeTransport();
  const store = createCoreStore(port.transport);
  store.subscribe(vi.fn());
  port.receive(snapshot);
  const sink = { replay: vi.fn(), data: vi.fn(), exit: vi.fn() };
  return { ...port, store, sink };
}

test('attach is ref-counted and sends attach and detach once', () => {
  const { store, sent, sink, receive } = terminalStore();
  const leave = store.attachTerminal('term', sink);
  receive({ type: 'termReplay', terminalId: 'term', data: 'tail', truncated: true });
  const second = { ...sink, replay: vi.fn() };
  const last = store.attachTerminal('term', second);
  expect(second.replay).toHaveBeenCalledWith('tail', true);
  leave();
  expect(sent.map(m => m.type)).toEqual(['termAttach']);
  last();
  expect(sent.map(m => m.type)).toEqual(['termAttach', 'termDetach']);
});

test('reconnect re-attaches live sinks', () => {
  const { store, sent, sink, connection, receive } = terminalStore();
  store.attachTerminal('term', sink);
  connection(false);
  connection(true);
  receive({ ...snapshot, terminals: [{ id: 'term', kind: 'shell', workspaceId: 'w', provider: null, title: 'Shell', cwd: '/w',
    cols: 80, rows: 24, createdAt: 0, exited: false, exitCode: null }] });
  expect(sent.map(m => m.type)).toEqual(['termAttach', 'termAttach']);
});

test('a snapshot without a streamed terminal ends it instead of re-attaching', () => {
  const { store, sent, sink, receive } = terminalStore();
  store.attachTerminal('gone', sink);
  receive({ type: 'termData', terminalId: 'gone', data: 'old' });
  receive(snapshot);
  expect(sent.map(m => m.type)).toEqual(['termAttach']);
  expect(sink.exit).toHaveBeenCalledWith(null);
  const late = { replay: vi.fn(), data: vi.fn(), exit: vi.fn() };
  store.attachTerminal('gone', late);
  expect(late.replay).toHaveBeenCalledWith('', false);
});

test('termData goes to sinks, not React state', () => {
  const { store, receive, sink } = terminalStore();
  store.attachTerminal('term', sink);
  const state = store.getSnapshot();
  receive({ type: 'termData', terminalId: 'term', data: 'output' });
  expect(sink.data).toHaveBeenCalledWith('output');
  expect(store.getSnapshot()).toBe(state);
});

test('snapshot replaces terminals', () => {
  const terminal = { id: 'one', kind: 'shell' as const, workspaceId: 'w', provider: null, title: 'Shell', cwd: '/w',
    cols: 80, rows: 24, createdAt: 0, exited: false, exitCode: null };
  const state = dashReducer(initialDashState, { type: 'terminals', terminals: [terminal] });
  expect(state.terminals).toEqual([terminal]);
  expect(dashReducer(state, snapshot).terminals).toEqual([]);
});

test('a snapshot and a later agent update merge by id', () => {
  const other = { ...agent, id: 'codex:other' };
  const state = dashReducer(initialDashState, { ...snapshot, agents: [agent, other] });
  const updated = { ...agent, status: 'err' as const };
  expect(dashReducer(state, { type: 'agent', agent: updated }).agents).toEqual([updated, other]);
});

test('workspace snapshot replaces stale metadata', () => {
  const workspace = { id: 'w1', path: '/w', name: 'Workspace', createdAt: 1, lastUsedAt: 1, archived: false };
  const t = fakeTransport();
  const store = createCoreStore(t.transport);
  store.subscribe(() => {});
  t.receive({ ...snapshot, workspaces: [workspace] });
  expect(store.getSnapshot().workspaces).toEqual([workspace]);
  const workspaces = [{ ...workspace, name: 'Renamed' }];
  t.receive({ type: 'workspaces', workspaces });
  expect(store.getSnapshot().workspaces).toEqual(workspaces);

  t.connection(false);
  t.connection(true);
  const reconnectedSnapshot = { ...snapshot, workspaces: [{ ...workspace, name: 'Renamed', archived: true }] };
  t.receive(reconnectedSnapshot);
  expect(store.getSnapshot().workspaces).toEqual(reconnectedSnapshot.workspaces);
});

test('role broadcasts and reconnect snapshots replace stale roles', async () => {
  const role: RoleView = { id: 'r1', name: 'editor', provider: 'claude', model: null, effort: null, instructions: '',
    allowedTools: null, permissionMode: 'ask', workingFolder: 'shared', appearanceId: null, inactiveReason: null };
  const t = fakeTransport();
  const store = createCoreStore(t.transport);
  store.subscribe(() => {});
  t.receive({ ...snapshot, roles: [role] });
  expect(store.getSnapshot().roles).toEqual([role]);

  const pending = store.request({ type: 'ctlRoleList' });
  const sent = t.sent[0];
  expect(sent).toMatchObject({ type: 'ctlRoleList', requestId: expect.any(Number) });
  if (sent.type !== 'ctlRoleList') throw new Error('Expected a role list request');
  t.receive({ type: 'ctlReply', requestId: sent.requestId, ok: true, roles: [role] });
  await expect(pending).resolves.toMatchObject({ roles: [role] });

  const inactive = { ...role, inactiveReason: 'provider-disabled' as const };
  t.receive({ type: 'roles', roles: [inactive] });
  expect(store.getSnapshot().roles).toEqual([inactive]);
  t.connection(false);
  t.connection(true);
  t.receive(snapshot);
  expect(store.getSnapshot().roles).toEqual([]);
});

test('role save and delete resolve with their correlated control replies', async () => {
  const { t, store } = connected();
  const role: RoleInput = { name: 'editor', provider: 'claude', model: null, effort: null, instructions: '',
    allowedTools: null, permissionMode: 'ask', workingFolder: 'shared', appearanceId: null };
  const save: Promise<CtlReply> = store.request({ type: 'ctlRoleSave', id: null, role });
  const remove: Promise<CtlReply> = store.request({ type: 'ctlRoleDelete', id: 'missing' });
  const [saveRequest, deleteRequest] = t.sent;
  if (saveRequest.type !== 'ctlRoleSave' || deleteRequest.type !== 'ctlRoleDelete') throw new Error('Expected role requests');
  expect(saveRequest).toMatchObject({ id: null, role, requestId: expect.any(Number) });
  expect(deleteRequest).toMatchObject({ id: 'missing', requestId: expect.any(Number) });

  const deleted: CtlReply = { type: 'ctlReply', requestId: deleteRequest.requestId, ok: false, error: 'unknown-role' };
  const saved: CtlReply = { type: 'ctlReply', requestId: saveRequest.requestId, ok: true, roleId: 'r1' };
  t.receive(deleted);
  t.receive(saved);
  await expect(save).resolves.toEqual(saved);
  await expect(remove).resolves.toEqual(deleted);
});

test('legacy settings in snapshots and updates receive current defaults', () => {
  const legacy = { language: 'tr', projectsRoot: '  C:/legacy  ' } as unknown as ServerSettings;
  const expected = { ...DEFAULT_SETTINGS, language: 'tr', sidebarFolders: ['C:/legacy'] };
  const state = dashReducer(initialDashState, { ...snapshot, settings: legacy });
  expect(state.settings).toEqual(expected);

  const updated = dashReducer(state, { type: 'settings', settings: { ...legacy, language: 'en' } });
  expect(updated.settings).toEqual({ ...expected, language: 'en' });
  expect(updated.settings?.enabledProviders).toBe(state.settings?.enabledProviders);
});

test('legacy projectsRoot is ignored when sidebarFolders is present or the root is invalid', () => {
  const current = { ...DEFAULT_SETTINGS, projectsRoot: 'C:/legacy' };
  const state = dashReducer(initialDashState, { ...snapshot, settings: current });
  expect(state.settings).toEqual(DEFAULT_SETTINGS);

  const invalid = { projectsRoot: 'relative/path' } as unknown as ServerSettings;
  expect(dashReducer(state, { type: 'settings', settings: invalid }).settings).toEqual(DEFAULT_SETTINGS);
});

test('settings echoes preserve unchanged provider flags and replace changed flags', () => {
  const state = dashReducer(initialDashState, snapshot);
  const settings = structuredClone(snapshot.settings);
  settings.language = 'tr';
  const echoed = dashReducer(state, { type: 'settings', settings });
  expect(echoed.settings).toMatchObject({ language: 'tr' });
  expect(echoed.settings?.enabledProviders).toBe(state.settings?.enabledProviders);
  settings.enabledProviders.agy = false;
  const changed = dashReducer(echoed, { type: 'settings', settings });
  expect(changed.settings?.enabledProviders).toEqual({ claude: true, codex: true, agy: false });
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

const ctl: ControlledSession = {
  id: 'c1', provider: 'claude', nativeId: 'n1', cwd: '/w', title: 'T', model: null, resolvedModel: null, effort: null,
  workspaceId: null, handoffSourceSessionId: null, handoffPending: false,
  permissionMode: 'ask', status: 'idle', live: true, models: [], efforts: [], pending: [], costUsd: null, createdAt: 1, endedAt: null,
  capabilities: { permissionModes: ['ask', 'acceptEdits', 'plan', 'bypass'], liveModel: true, liveEffort: false, livePermissionMode: true, allowSession: true, chooseSessionId: true },
  tokens: null, contextWindow: null,
};
const item = (seq: number, text = `m${seq}`): ChatItem => ({ seq, ts: seq, kind: 'assistant', text });
const chatMsg = (items: ChatItem[], extra: Partial<Extract<ServerMsg, { type: 'chat' }>> = {}): ServerMsg =>
  ({ type: 'chat', sessionId: 'c1', items, reset: false, older: false, hasMore: false, ...extra });

function connected() {
  const t = fakeTransport();
  const store = createCoreStore(t.transport);
  store.subscribe(() => {});
  t.receive({ ...snapshot, controlled: [ctl] });
  return { t, store };
}

test('ctl upserts controlled sessions; the snapshot carries them', () => {
  const { t, store } = connected();
  expect(store.getSnapshot().controlled).toEqual([ctl]);
  t.receive({ type: 'ctl', session: { ...ctl, status: 'running' } });
  t.receive({ type: 'ctl', session: { ...ctl, id: 'c2' } });
  expect(store.getSnapshot().controlled.map(s => [s.id, s.status])).toEqual([['c1', 'running'], ['c2', 'idle']]);
});

test('chat reset/append/older only for subscribed sessions', () => {
  const { t, store } = connected();
  t.receive(chatMsg([item(1)], { reset: true }));
  expect(store.getSnapshot().chat).toEqual({});
  store.send({ type: 'chatSubscribe', sessionId: 'c1' });
  expect(t.sent.at(-1)).toEqual({ type: 'chatSubscribe', sessionId: 'c1' });
  t.receive(chatMsg([item(5), item(6)], { reset: true, hasMore: true }));
  expect(store.getSnapshot().chat['c1']).toEqual({ items: [item(5), item(6)], hasMore: true, delta: '' });
  t.receive(chatMsg([item(7)], { hasMore: true }));
  t.receive(chatMsg([item(7)]));
  expect(store.getSnapshot().chat['c1'].items.map(i => i.seq)).toEqual([5, 6, 7]);
  // an older page needs a matching pending request
  t.receive(chatMsg([item(3), item(4)], { older: true, hasMore: false, requestId: 9 }));
  expect(store.getSnapshot().chat['c1'].items).toHaveLength(3);
  store.send({ type: 'chatOlder', sessionId: 'c1', beforeSeq: 5, requestId: 9 });
  t.receive(chatMsg([item(3), item(4), item(5)], { older: true, hasMore: false, requestId: 9 }));
  expect(store.getSnapshot().chat['c1']).toMatchObject({ hasMore: false });
  expect(store.getSnapshot().chat['c1'].items.map(i => i.seq)).toEqual([3, 4, 5, 6, 7]);
  store.send({ type: 'chatUnsubscribe', sessionId: 'c1' });
  expect(store.getSnapshot().chat).toEqual({});
});

test('an older chat page arriving after a reset is dropped', () => {
  const { t, store } = connected();
  store.send({ type: 'chatSubscribe', sessionId: 'c1' });
  t.receive(chatMsg([item(5)], { reset: true, hasMore: true }));
  store.send({ type: 'chatOlder', sessionId: 'c1', beforeSeq: 5, requestId: 3 });
  t.receive(chatMsg([item(8)], { reset: true, hasMore: true }));
  t.receive(chatMsg([item(4)], { older: true, requestId: 3 }));
  expect(store.getSnapshot().chat['c1'].items.map(i => i.seq)).toEqual([8]);
});

test('chatOlder without a requestId gets one', () => {
  const { t, store } = connected();
  store.send({ type: 'chatOlder', sessionId: 'c1', beforeSeq: 5 });
  expect((t.sent.at(-1) as { requestId?: number }).requestId).toEqual(expect.any(Number));
});

test('chatDelta replaces the delta', () => {
  const { t, store } = connected();
  store.send({ type: 'chatSubscribe', sessionId: 'c1' });
  t.receive(chatMsg([], { reset: true }));
  t.receive({ type: 'chatDelta', sessionId: 'c1', text: 'He' });
  t.receive({ type: 'chatDelta', sessionId: 'c1', text: 'Hello' });
  expect(store.getSnapshot().chat['c1'].delta).toBe('Hello');
  t.receive({ type: 'chatDelta', sessionId: 'c1', text: '' });
  expect(store.getSnapshot().chat['c1'].delta).toBe('');
  t.receive({ type: 'chatDelta', sessionId: 'other', text: 'x' });
  expect(store.getSnapshot().chat['other']).toBeUndefined();
});

test('request resolves on ctlReply, rejects on timeout and on disconnect', async () => {
  vi.useFakeTimers();
  try {
    const { t, store } = connected();
    const ok = store.request({ type: 'ctlSend', sessionId: 'c1', text: 'hi' });
    const sent = t.sent.at(-1) as { requestId: number; type: string };
    expect(sent).toMatchObject({ type: 'ctlSend', text: 'hi', requestId: expect.any(Number) });
    t.receive({ type: 'ctlReply', requestId: sent.requestId, ok: false, error: 'busy' });
    await expect(ok).resolves.toMatchObject({ ok: false, error: 'busy' });

    const slow = store.request({ type: 'ctlEnd', sessionId: 'c1' });
    const slowExpect = expect(slow).rejects.toThrow('timeout');
    await vi.advanceTimersByTimeAsync(15_000);
    await slowExpect;

    const dropped = store.request({ type: 'ctlInterrupt', sessionId: 'c1' });
    const droppedExpect = expect(dropped).rejects.toThrow('disconnected');
    t.connection(false);
    await droppedExpect;
    await expect(store.request({ type: 'ctlEnd', sessionId: 'c1' })).rejects.toThrow('disconnected');
  } finally {
    vi.useRealTimers();
  }
});

test('worktree preview and resolve replies still correlate after two minutes', async () => {
  vi.useFakeTimers();
  try {
    const { store, t } = connected();
    const preview = store.request({ type: 'ctlAgentWorktreePreview', agentId: 'a1' });
    const resolve = store.request({ type: 'ctlAgentWorktreeResolve', agentId: 'a1', action: 'discard' });
    const [first, second] = t.sent;
    if (first.type !== 'ctlAgentWorktreePreview' || second.type !== 'ctlAgentWorktreeResolve') throw new Error('Expected worktree requests');
    const replies = Promise.all([preview, resolve]);
    const check = expect(replies).resolves.toMatchObject([{ ok: true }, { ok: false, error: 'worktree-partial' }]);
    await vi.advanceTimersByTimeAsync(120_000);
    t.receive({ type: 'ctlReply', requestId: second.requestId, ok: false, error: 'worktree-partial' });
    t.receive({ type: 'ctlReply', requestId: first.requestId, ok: true });
    await check;
  } finally { vi.useRealTimers(); }
});

test('hand-off acceptance resolves the request and completion notifies subscribers after the target is available', async () => {
  const { t, store } = connected();
  const notify = vi.fn((message: HandoffDoneMsg) => {
    expect(store.getSnapshot().controlled).toContainEqual(expect.objectContaining({ id: message.targetSessionId, handoffSourceSessionId: 'c1' }));
  });
  const unsubscribe = store.onHandoffDone(notify);
  const accepted = store.request({ type: 'ctlHandoff', sessionId: 'c1', provider: 'codex' });
  const sent = t.sent.at(-1) as Extract<ClientMsg, { type: 'ctlHandoff' }>;
  expect(sent).toEqual({ type: 'ctlHandoff', sessionId: 'c1', provider: 'codex', requestId: expect.any(Number) });
  t.receive({ type: 'ctl', session: { ...ctl, handoffPending: true } });
  t.receive({ type: 'ctlReply', requestId: sent.requestId, ok: true, sessionId: 'c1' });
  await expect(accepted).resolves.toMatchObject({ ok: true });
  expect(store.getSnapshot().controlled[0].handoffPending).toBe(true);
  expect(notify).not.toHaveBeenCalled();
  t.receive({ type: 'ctl', session: { ...ctl, id: 'target', provider: 'codex', handoffSourceSessionId: 'c1' } });
  t.receive({ type: 'ctl', session: ctl });
  const done: HandoffDoneMsg = { type: 'handoffDone', requestId: sent.requestId, sourceSessionId: 'c1', targetSessionId: 'target', error: null };
  t.receive(done);
  expect(notify).toHaveBeenCalledExactlyOnceWith(done);
  unsubscribe();
  t.receive(done);
  expect(notify).toHaveBeenCalledTimes(1);
});

test('broadcast hand-off results notify only the store that accepted the matching request', async () => {
  const first = connected();
  const second = connected();
  const firstDone = vi.fn();
  const secondDone = vi.fn();
  first.store.onHandoffDone(firstDone);
  second.store.onHandoffDone(secondDone);
  const firstReply = first.store.request({ type: 'ctlHandoff', sessionId: 'c1', provider: 'codex' });
  const secondReply = second.store.request({ type: 'ctlHandoff', sessionId: 'c1', provider: 'codex' });
  const firstRequest = first.t.sent.at(-1) as Extract<ClientMsg, { type: 'ctlHandoff' }>;
  const secondRequest = second.t.sent.at(-1) as Extract<ClientMsg, { type: 'ctlHandoff' }>;
  first.t.receive({ type: 'ctlReply', requestId: firstRequest.requestId, ok: true, sessionId: 'c1' });
  second.t.receive({ type: 'ctlReply', requestId: secondRequest.requestId, ok: true, sessionId: 'c1' });
  await Promise.all([firstReply, secondReply]);
  expect(firstRequest.requestId).not.toBe(secondRequest.requestId);
  const done: HandoffDoneMsg = { type: 'handoffDone', requestId: firstRequest.requestId, sourceSessionId: 'c1', targetSessionId: 'target', error: null };
  first.t.receive(done);
  second.t.receive(done);
  first.t.receive(done);
  expect(firstDone).toHaveBeenCalledExactlyOnceWith(done);
  expect(secondDone).not.toHaveBeenCalled();
});

test('every snapshot bumps snapshotEpoch and drops chat subscriptions', () => {
  const t = fakeTransport();
  const store = createCoreStore(t.transport);
  store.subscribe(() => {});
  t.receive(snapshot);
  const first = store.getSnapshot().snapshotEpoch;
  store.send({ type: 'chatSubscribe', sessionId: 'c1' });
  expect(store.getSnapshot().chat.c1).toBeDefined();
  t.receive(snapshot);
  expect(store.getSnapshot().snapshotEpoch).toBe(first + 1);
  expect(store.getSnapshot().chat).toEqual({});
});

test('providers message updates state', () => {
  const claude = {
    provider: 'claude' as const, available: true, efforts: ['low', 'high'],
    capabilities: { permissionModes: ['ask', 'acceptEdits', 'plan', 'bypass'] as const, liveModel: true, liveEffort: false, livePermissionMode: true, allowSession: true, chooseSessionId: true },
  };
  const codex = {
    provider: 'codex' as const, available: false, efforts: ['low', 'medium'],
    capabilities: { permissionModes: ['ask', 'bypass'] as const, liveModel: true, liveEffort: true, livePermissionMode: true, allowSession: true, chooseSessionId: false },
  };
  const t = fakeTransport();
  const store = createCoreStore(t.transport);
  store.subscribe(() => {});
  t.receive({ ...snapshot, providers: [claude, codex] });
  expect(store.getSnapshot().providers).toEqual([claude, codex]);
  const updated = [claude, { ...codex, available: true }];
  t.receive({ type: 'providers', providers: updated });
  expect(store.getSnapshot().providers).toEqual(updated);
});

test('external hand-off tracks the accepted reader target and matches completion once', async () => {
  const { t, store } = connected();
  const done = vi.fn();
  store.onHandoffDone(done);
  const targetId = 'claude:reader';
  const pending = store.request({ type: 'ctlExternalHandoff', targetId, provider: 'codex' });
  const sent = t.sent.at(-1) as Extract<ClientMsg, { type: 'ctlExternalHandoff' }>;
  expect(sent).toEqual({ type: 'ctlExternalHandoff', targetId, provider: 'codex', requestId: expect.any(Number) });
  t.receive({ type: 'ctlReply', ok: true, requestId: sent.requestId, sessionId: targetId });
  await expect(pending).resolves.toMatchObject({ ok: true });
  const completion: HandoffDoneMsg = {
    type: 'handoffDone', requestId: sent.requestId, sourceSessionId: targetId, targetSessionId: 'imported', error: null,
  };
  t.receive({ ...completion, sourceSessionId: 'claude:other' });
  expect(done).not.toHaveBeenCalled();
  t.receive(completion);
  t.receive(completion);
  expect(done).toHaveBeenCalledExactlyOnceWith(completion);
});

test('office layouts load per floor, follow broadcasts and clear on snapshot', async () => {
  const { t, store } = connected();
  const layout = { v: 1 as const, cols: 16, rows: 12, tiles: 'f'.repeat(192), palette: ['woodWarm'], paint: Array(192).fill(0),
    furniture: [], appearances: {} };
  const reply = (index: number, msg: Record<string, unknown>) => {
    const sent = t.sent[index];
    if (sent.type !== 'ctlOfficeGet') throw new Error('Expected an office get');
    t.receive({ type: 'ctlReply', requestId: sent.requestId, ...msg } as ServerMsg);
  };

  const saved = store.loadOfficeLayout('a');
  expect(t.sent[0]).toMatchObject({ type: 'ctlOfficeGet', workspaceId: 'a' });
  reply(0, { ok: true, officeLayout: layout });
  await saved;
  const corrupt = store.loadOfficeLayout('b');
  reply(1, { ok: false, error: 'office-layout-corrupt' });
  await corrupt;
  const failed = store.loadOfficeLayout('c');
  reply(2, { ok: false, error: 'office-storage-failed' });
  await failed;
  expect(store.getSnapshot().officeLayouts).toEqual({ a: { layout, corrupt: false }, b: { layout: null, corrupt: true },
    c: { layout: null, corrupt: false, failed: true } });

  t.receive({ type: 'officeLayout', workspaceId: 'b', layout });
  expect(store.getSnapshot().officeLayouts.b).toEqual({ layout, corrupt: false });
  t.receive({ type: 'officeLayout', workspaceId: 'a', layout: null });
  expect(store.getSnapshot().officeLayouts.a).toEqual({ layout: null, corrupt: false });
  t.receive(snapshot);
  expect(store.getSnapshot().officeLayouts).toEqual({});
});
