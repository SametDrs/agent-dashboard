import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, expect, test, vi } from 'vitest';
import type { Provider, RoleView, SpawnApprovalMode } from '../../shared/types';
import { openAppDb } from '../src/db';
import type { McpLease } from '../src/mcp/server';
import { registerAgentTools } from '../src/mcp/tools';
import { PROVIDER_CAPABILITIES } from '../src/providers/capabilities';
import type { AdapterEvent, ProviderAdapter, StartOptions } from '../src/providers/types';
import { createAgentRepo } from '../src/sessions/agentRepo';
import { MAX_AGENT_WAIT_MS, SessionManager, type SessionManagerOptions } from '../src/sessions/manager';
import { createSessionRepo } from '../src/sessions/repo';
import { createWorkspaceRepo } from '../src/workspaces/repo';

const role: RoleView = {
  id: randomUUID(), name: 'reviewer', provider: 'claude', model: null, effort: null,
  instructions: '\n  Review changes.\nPrivate instructions.', permissionMode: 'ask', allowedTools: null,
  workingFolder: 'shared', appearanceId: null, inactiveReason: null,
};
const done = { type: 'turn.end', ok: true, interrupted: false, durationMs: null, costUsd: null } as const;
const failure = (error: string) => ({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error }) }] });
const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanup.splice(0).reverse()) await close();
});

const fixtureBearer = 'fixture-dashboard-credential-with-unique-content';

function setup(mode: SpawnApprovalMode = 'never', limit = 5, options: {
  roles?: RoleView[];
  checkForeignProcess?: SessionManagerOptions['checkForeignProcess'];
  onStart?: (opts: StartOptions, lease: McpLease | undefined) => void;
  provider?: Provider;
  worktrees?: boolean;
  close?: (opts: StartOptions) => Promise<void>;
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'dashboard-tools-'));
  const cwd = join(directory, 'workspace');
  mkdirSync(cwd);
  const db = openAppDb(join(directory, 'db'));
  const agents = createAgentRepo(db);
  const starts: { opts: StartOptions; emit: (event: AdapterEvent) => void; send: (text: string) => boolean }[] = [];
  const leases: (McpLease & { parentId: string; generation: number })[] = [];
  const provider = options.provider ?? 'claude';
  const repo = createSessionRepo(db);
  const adapter: ProviderAdapter = {
    provider: 'claude', capabilities: PROVIDER_CAPABILITIES.claude, efforts: ['medium'],
    start(opts, emit) {
      const send = vi.fn((_text: string) => true);
      starts.push({ opts, emit, send });
      options.onStart?.(opts, leases.at(-1));
      return { send, respond: () => false, interrupt: async () => {}, setModel: async () => {},
        setPermissionMode: async () => {}, close: async () => options.close?.(opts) };
    },
  };
  const manager = new SessionManager({
    repo, workspaces: createWorkspaceRepo(db), agents, checkForeignProcess: options.checkForeignProcess,
    ...(options.worktrees && { dataDir: directory }),
    roles: () => options.roles ?? [{ ...role, name: 'unavailable', inactiveReason: 'provider-disabled' }, role],
    spawnSettings: () => ({ spawnApprovalMode: mode, concurrentAgentLimit: limit }),
    issueMcpLease(parentId, generation) {
      const abort = new AbortController();
      const lease = { parentId, generation, url: `http://127.0.0.1:1/mcp/${randomUUID()}`, bearerToken: fixtureBearer, signal: abort.signal,
        revoke: async () => abort.abort() };
      leases.push(lease);
      return lease;
    },
    adapters: { claude: adapter, codex: null, agy: { ...adapter, provider: 'agy', capabilities: PROVIDER_CAPABILITIES.agy } },
    workspaceChanged() {}, publish() {}, chat() {}, delta() {},
  });
  cleanup.push(async () => {
    await manager.closeAll();
    db.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  async function root() {
    const created = await manager.create({ provider, cwd, model: null, effort: null, permissionMode: 'ask' });
    if (!created.ok) throw new Error(created.error);
    starts.at(-1)!.emit({ type: 'init', nativeId: created.sessionId, model: null, models: [] });
    return created.sessionId;
  }
  async function connect(parentId: string, generation = 1, signal?: AbortSignal) {
    const lease = leases.find(lease => lease.parentId === parentId && lease.generation === generation);
    const server = new McpServer({ name: 'tools-test', version: '1' });
    const client = new Client({ name: 'tools-test', version: '1' });
    registerAgentTools(server, manager, { parentId, generation }, signal ?? lease?.signal ?? new AbortController().signal);
    const [left, right] = InMemoryTransport.createLinkedPair();
    await server.connect(right);
    await client.connect(left);
    cleanup.push(() => client.close());
    return {
      client,
      call: (name: string, args: Record<string, unknown> = {}, abort?: AbortSignal) =>
        client.callTool({ name, arguments: args }, undefined, { signal: abort }),
    };
  }
  return { manager, root, connect, starts, leases, agents, repo, cwd };
}

async function spawn({ call }: Awaited<ReturnType<ReturnType<typeof setup>['connect']>>) {
  const reply = await call('spawn_agent', { role: role.name, task: 'Review the patch' });
  expect(reply.structuredContent).toMatchObject({ id: expect.any(String), state: expect.any(String) });
  const accepted = reply.structuredContent as { id: string; state: string };
  expect(reply.content).toEqual([{ type: 'text', text: JSON.stringify(accepted) }]);
  return accepted;
}

function git(cwd: string, ...args: string[]) {
  execFileSync('git', ['-c', 'core.hooksPath=', '-c', 'core.autocrlf=false', ...args], {
    cwd, timeout: 5000, windowsHide: true,
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key))),
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(cwd, 'no-config'), GIT_TERMINAL_PROMPT: '0' },
  });
}

test.each(['non-git', 'unborn'])('MCP rejects worktree spawn in a %s workspace before starting a child', async kind => {
  const { root, connect, starts, cwd, agents } = setup('never', 5, {
    worktrees: true, roles: [{ ...role, workingFolder: 'worktree' }],
  });
  if (kind === 'unborn') git(cwd, 'init', '--initial-branch=main');
  const api = await connect(await root());
  expect(await api.call('spawn_agent', { role: role.name, task: 'Review the patch' })).toEqual(failure('worktree-unavailable'));
  expect(starts).toHaveLength(1);
  expect(agents.list()).toEqual([]);
});

test('MCP send is frozen during resolution and refused after disposition', async () => {
  let release!: () => void;
  let closeStarted!: () => void;
  const closing = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { closeStarted = resolve; });
  const { root, connect, manager, starts, cwd, agents } = setup('never', 5, {
    worktrees: true, roles: [{ ...role, workingFolder: 'worktree' }],
    close: async opts => { if (opts.cwd !== cwd) { closeStarted(); await closing; } },
  });
  git(cwd, 'init', '--initial-branch=main');
  writeFileSync(join(cwd, 'source.txt'), 'base\n');
  git(cwd, 'add', '.');
  git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Base');
  const api = await connect(await root());
  const { id } = await spawn(api);
  await vi.waitFor(() => expect(starts).toHaveLength(2), { timeout: 4000 });
  const child = starts[1];
  child.emit({ type: 'init', nativeId: agents.get(id)!.sessionId!, model: null, models: [] });
  child.emit(done);
  const preview = await manager.previewAgentWorktree(id);
  if (!preview.ok) throw new Error(preview.error);
  const resolving = manager.resolveAgentWorktree(id, preview.preview.revision, 'discard');
  try {
    await started;
    expect(await api.call('send_to_agent', { id, message: 'Late prompt' })).toEqual(failure('busy'));
  } finally { release(); }
  expect(await resolving).toEqual({ ok: true });
  expect(await api.call('send_to_agent', { id, message: 'After discard' })).toEqual(failure('ended'));
  expect(child.send).toHaveBeenCalledOnce();
}, 15_000);

test('foreign ids are indistinguishable from missing ids', async () => {
  const { root, connect, starts } = setup();
  const owner = await connect(await root());
  const sibling = await connect(await root());
  const { id } = await spawn(owner);
  const missing = randomUUID();
  for (const [tool, args] of [
    ['get_agent_status', {}], ['wait_agent', { timeout: 0 }], ['send_to_agent', { message: 'Foreign prompt' }],
  ] as const) {
    expect(await sibling.call(tool, { ...args, id })).toEqual(await sibling.call(tool, { ...args, id: missing }));
    expect(await sibling.call(tool, { ...args, id })).toEqual(failure('unknown-agent'));
  }
  expect(starts.at(-1)!.send).toHaveBeenCalledExactlyOnceWith('Review the patch');
  expect((await owner.call('get_agent_status', { id })).structuredContent).toMatchObject({ id, state: 'running' });
  expect(await owner.call('send_to_agent', { id, message: 'Busy prompt' })).toEqual(failure('busy'));
  starts.at(-1)!.emit(done);
  expect((await owner.call('send_to_agent', { id, message: 'Follow-up' })).structuredContent).toEqual({ id, accepted: true });
  expect(starts.at(-1)!.send).toHaveBeenLastCalledWith('Follow-up');
});

test('wait times out without stopping the child', async () => {
  const { root, connect, starts } = setup();
  const api = await connect(await root());
  const { id } = await spawn(api);
  vi.useFakeTimers();
  const waiting = api.call('wait_agent', { id, timeout: 10 });
  await vi.advanceTimersByTimeAsync(10);
  expect((await waiting).structuredContent).toEqual({ agent: { id, state: 'running', error: null, result: null }, timedOut: true });
  const child = starts.at(-1)!;
  child.emit({ type: 'assistant', text: 'Review complete.' });
  child.emit(done);
  expect((await api.call('wait_agent', { id })).structuredContent).toEqual({
    agent: { id, state: 'completed', error: null, result: 'Review complete.' }, timedOut: false,
  });
  expect(vi.getTimerCount()).toBe(0);
});

test('redacts credentials and absolute paths from both status formats', async () => {
  const { root, connect, starts, manager } = setup();
  const api = await connect(await root());
  const { id } = await spawn(api);
  const lease = starts[0].opts.mcp!;
  const sensitive = [lease.bearerToken, lease.url, 'https://user:pass@example.invalid/path', 'D:\\private\\log.txt', '/var/private/log.txt'];
  starts.at(-1)!.emit({ type: 'assistant', text: `Review complete. ${sensitive.join(' ')}` });
  starts.at(-1)!.emit(done);
  for (const tool of ['get_agent_status', 'wait_agent']) {
    const reply = await api.call(tool, { id });
    expect(reply.isError).toBeFalsy();
    expect(JSON.stringify(reply)).toContain('Review complete.');
    for (const value of sensitive) expect(JSON.stringify(reply)).not.toContain(value);
  }
  vi.spyOn(manager, 'getAgentStatus').mockImplementationOnce(() => { throw new Error(sensitive.join(' ')); });
  expect(await api.call('get_agent_status', { id })).toEqual(failure('internal'));
});

test('completion and caller cancellation remove waiters', async () => {
  const { root, connect, starts } = setup();
  const api = await connect(await root());
  const { id } = await spawn(api);
  vi.useFakeTimers();
  const abort = new AbortController();
  const waiting = api.call('wait_agent', { id }, abort.signal);
  const rejected = expect(waiting).rejects.toBeDefined();
  await vi.advanceTimersByTimeAsync(0);
  expect(await api.call('wait_agent', { id })).toEqual(failure('busy'));
  abort.abort();
  await rejected;
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(0);
  const next = api.call('wait_agent', { id });
  await vi.advanceTimersByTimeAsync(0);
  starts.at(-1)!.emit(done);
  expect((await next).structuredContent).toMatchObject({ agent: { state: 'completed' }, timedOut: false });
  expect(vi.getTimerCount()).toBe(0);
});

test.each(['revoke', 'parent end'] as const)('aborts and cleans up a waiter on %s', async action => {
  const { root, connect, manager, agents, leases } = setup();
  const parentId = await root();
  const api = await connect(parentId);
  const { id } = await spawn(api);
  vi.useFakeTimers();
  const waiting = api.call('wait_agent', { id });
  await vi.advanceTimersByTimeAsync(0);
  if (action === 'revoke') await leases[0].revoke();
  else expect(manager.end(parentId)).toBeNull();
  expect(await waiting).toEqual(failure('cancelled'));
  expect(vi.getTimerCount()).toBe(0);
  expect(await api.call('get_agent_status', { id })).toEqual(failure('ended'));
  expect(await api.call('get_agent_status', { id: 0 })).toEqual(failure('ended'));
  if (action === 'revoke') expect(manager.list().find(session => session.id === parentId)?.orchestration).toBe('local-server-unavailable');
  expect(agents.get(id)?.state).toBe(action === 'revoke' ? 'running' : 'ended');
});

test('advertises five strict tools and returns coded input errors', async () => {
  const { root, connect, agents } = setup();
  const { call, client } = await connect(await root());
  expect((await client.listTools()).tools.map(tool => [tool.name, tool.inputSchema.additionalProperties])).toEqual([
    ['list_roles', false], ['spawn_agent', false], ['get_agent_status', false], ['wait_agent', false], ['send_to_agent', false],
  ]);
  const id = randomUUID();
  for (const [name, args] of [
    ['list_roles', { unexpected: true }], ['get_agent_status', { id, unexpected: true }],
    ['wait_agent', { id, timeout: 20_001 }], ['wait_agent', { id, timeout: 0.1 }],
    ['wait_agent', { id, timeout: '100' }], ['wait_agent', { id, timeout: -1 }], ['wait_agent', { id, timeout: null }],
    ['spawn_agent', { role: 123, task: 'Review' }], ['send_to_agent', { id, message: false }],
    ['spawn_agent', { role: role.name, task: 'a'.repeat(16_001) }], ['spawn_agent', { role: role.name, task: '  ' }],
    ['send_to_agent', { id, message: 'a'.repeat(16_001) }], ['send_to_agent', { id, message: 'ok\0' }],
  ] as const) expect(await call(name, args)).toEqual(failure('invalid-input'));
  expect(await call('list_roles', JSON.parse('{"__proto__":{}}'))).toEqual(failure('invalid-input'));
  expect(await call('spawn_agent', { role: 'missing', task: 'Review' })).toEqual(failure('unknown-role'));
  expect(await call('spawn_agent', { role: 'unavailable', task: 'Review' })).toEqual(failure('provider-disabled'));
  expect(await call('list_roles')).toMatchObject({ structuredContent: { roles: [
    { name: 'reviewer', provider: 'claude', model: null, effort: null, description: 'Review changes.', workingFolder: 'shared' },
  ] } });
  expect(agents.list()).toEqual([]);
});

test.each(['always', 'never'] as const)('MCP spawn obeys approval and capacity in %s mode', async mode => {
  const { root, connect, starts, manager, agents } = setup(mode, 1);
  const parentId = await root();
  const api = await connect(parentId);
  const siblingId = await root();
  const sibling = await connect(siblingId);
  const accepted = await spawn(api);
  expect(accepted.state).toBe(mode === 'always' ? 'pending-approval' : 'starting');
  expect(await api.call('spawn_agent', { role: role.name, task: 'Exceeds parent limit' })).toEqual(failure('busy'));
  const second = await spawn(sibling);
  expect(second.state).toBe('pending-approval');
  expect(manager.list().find(session => session.id === siblingId)?.pending[0].spawn?.reason).toContain('capacity');
  if (mode === 'always') {
    expect(starts).toHaveLength(2);
    expect(await api.call('send_to_agent', { id: accepted.id, message: 'Too early' })).toEqual(failure('agent-not-ready'));
    expect(manager.approve(parentId, `spawn:${accepted.id}`, { decision: 'allow' })).toBeNull();
  }
  await vi.waitFor(() => expect(agents.get(accepted.id)?.state).toBe('running'));
  expect(starts).toHaveLength(3);
});

test('lease follows the parent process generation only', async () => {
  const { root, connect, starts, manager, leases, agents } = setup();
  const parentId = await root();
  const api = await connect(parentId);
  const initial = starts[0];
  expect(initial.opts.mcp).toBeDefined();
  expect(manager.send(parentId, 'Start conversation')).toBeNull();
  const { id } = await spawn(api);
  expect(starts.at(-1)!.opts.mcp).toBeUndefined();
  const childId = agents.get(id)!.sessionId!;
  const child = await connect(childId);
  for (const [name, args] of [
    ['list_roles', {}], ['spawn_agent', { role: role.name, task: 'Review' }], ['get_agent_status', { id }],
    ['wait_agent', { id }], ['send_to_agent', { id, message: 'No delegation' }],
    ['wait_agent', { id: 0 }],
  ] as const) expect(await child.call(name, args)).toEqual(failure('depth-limit'));
  vi.useFakeTimers();
  const previousWait = api.call('wait_agent', { id });
  await vi.advanceTimersByTimeAsync(0);
  initial.emit({ type: 'exit', code: 1, stderrTail: '' });
  expect(await previousWait).toEqual(failure('cancelled'));
  vi.useRealTimers();
  expect(leases[0].signal.aborted).toBe(true);
  expect(manager.send(parentId, 'Resume parent')).toBeNull();
  const resumed = starts.at(-1)!;
  expect(resumed.opts).toMatchObject({ resume: true, mcp: { url: expect.any(String) } });
  expect(resumed.opts.mcp?.url).not.toBe(initial.opts.mcp?.url);
  expect(await api.call('get_agent_status', { id })).toEqual(failure('ended'));
  const staleSignal = new AbortController().signal;
  const stale = await connect(parentId, 1, staleSignal);
  expect(await stale.call('wait_agent', { id })).toEqual(failure('ended'));
  expect(await stale.call('wait_agent', { id: false })).toEqual(failure('ended'));
  const current = await connect(parentId, leases.at(-1)!.generation);
  expect((await current.call('get_agent_status', { id })).structuredContent).toMatchObject({ id });
  expect((await current.call('wait_agent', { id, timeout: 0 })).structuredContent).toMatchObject({ timedOut: true });
  vi.useFakeTimers();
  const currentWait = current.call('wait_agent', { id });
  await vi.advanceTimersByTimeAsync(0);
  expect(await current.call('wait_agent', { id })).toEqual(failure('busy'));
  expect(manager.end(childId)).toBeNull();
  expect((await currentWait).structuredContent).toMatchObject({ agent: { state: 'ended' }, timedOut: false });
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  expect(manager.restart(parentId)).toBeNull();
  expect(leases[1].signal.aborted).toBe(true);
  await vi.waitFor(() => expect(leases).toHaveLength(3));
  await manager.closeAll();
  expect(leases.every(lease => lease.signal.aborted)).toBe(true);
});

test('redacts free-form fields and straddled credentials while listing valid role slugs', async () => {
  const sensitive = [
    'http://localhost:1777/tool', 'https://127.24.0.9:1888/tool', 'http://[::1]:1999/tool',
    'http://0.0.0.0:1778/tool', 'localhost:1777', '[::1]:1777', '0.0.0.0:1777',
    String.raw`\"token\":\"hidden-json-value\"`, String.raw`\"api_key\":\"second hidden value\"`,
    'AIza' + 'U'.repeat(35), String.raw`C:\Demo Folder\private tail`, String.raw`\\host\Demo Folder\unc tail`,
    '/tmp/private folder/posix tail', String.raw`C:\\Demo Folder\\escaped tail`, 'file:///tmp/private folder/file URL tail',
    String.raw`{"\u0074oken":"hidden-unicode-key"}`, String.raw`{\"api\u005fkey\":\"escaped unicode value\"}`,
    'C://Demo Folder/slash drive tail', '///tmp/private folder/multiple slash tail',
  ];
  const { root, connect, starts } = setup('never', 5, { roles: [role, {
    ...role, name: 'sk-reviewer', model: fixtureBearer, effort: 'localhost:4000',
    instructions: `Describe "${sensitive[0]}" and "${sensitive[9]}".`,
  }] });
  const api = await connect(await root());
  const { id } = await spawn(api);
  const description = await api.call('list_roles');
  expect(description.structuredContent).toMatchObject({ roles: expect.arrayContaining([
    expect.objectContaining({ name: 'sk-reviewer', model: '[redacted]', effort: '[redacted]', description: 'Describe "[redacted]" and "[redacted]".' }),
  ]) });
  const child = starts.at(-1)!;
  child.emit({ type: 'assistant', text: [
    'Review complete.', ...sensitive.map(value => `"${value}"`), `"${fixtureBearer}"`, 'https://example.invalid/docs',
  ].join('\n') });
  child.emit(done);
  for (const [tool, field] of [['wait_agent', 'agent'], ['get_agent_status', null]] as const) {
    const reply = await api.call(tool, { id });
    const content = reply.structuredContent as { agent: { result: string }; result: string };
    const result = field ? content.agent.result : content.result;
    for (const tail of ['hidden-json-value', 'second hidden value', 'private tail', 'unc tail', 'posix tail', 'escaped tail',
      'file URL tail', 'hidden-unicode-key', 'escaped unicode value', 'slash drive tail', 'multiple slash tail',
      fixtureBearer, ...sensitive.slice(0, 7), sensitive[9]]) {
      expect(result.includes(tail)).toBe(false);
    }
    expect(result).toContain('https://example.invalid/docs');
  }
  for (const value of ['abcdef01'.repeat(8), 'sk-' + 'S'.repeat(40), fixtureBearer]) {
    await api.call('send_to_agent', { id, message: 'Follow-up' });
    child.emit({ type: 'assistant', text: 'x'.repeat(3987) + ' ' + value });
    child.emit(done);
    expect((await api.call('get_agent_status', { id })).structuredContent).toMatchObject({ result: 'x'.repeat(3987) + ' [redacted]' });
  }
});

test('a lease revoked before parent registration remains unavailable after init', async () => {
  const { root, connect, manager } = setup('never', 5, { onStart(opts, lease) { if (opts.mcp) void lease!.revoke(); } });
  const parentId = await root();
  expect(manager.list().find(session => session.id === parentId)?.orchestration).toBe('local-server-unavailable');
  expect(await (await connect(parentId)).call('list_roles')).toEqual(failure('ended'));
});

test('an ordinary agy warning does not retire the lease', async () => {
  const { root, starts, manager, leases } = setup('never', 5, { provider: 'agy' });
  const id = await root();
  starts[0].emit({ type: 'notice', code: 'warning', detail: 'Dashboard tools are unavailable after agy session/load.' });
  expect(leases[0].signal.aborted).toBe(false);
  expect(manager.list()).toContainEqual(expect.objectContaining({ id, orchestration: 'available' }));
});

test('provider disable revokes the parent lease and cancels its waiter', async () => {
  const { root, connect, manager, leases } = setup();
  const api = await connect(await root());
  const { id } = await spawn(api);
  vi.useFakeTimers();
  const waiting = api.call('wait_agent', { id });
  await vi.advanceTimersByTimeAsync(0);
  manager.setEnabledProviders({ claude: false, codex: true, agy: true });
  expect(leases[0].signal.aborted).toBe(true);
  expect(await waiting).toEqual(failure('cancelled'));
  expect(await api.call('list_roles')).toEqual(failure('ended'));
  expect(vi.getTimerCount()).toBe(0);
});

test.each([
  ['threshold', { model: null }, ['threshold']],
  ['threshold', { model: 'sonnet', effort: 'medium' }, []],
  ['never', { permissionMode: 'bypass' }, ['always']],
] as const)('MCP spawn applies %s policy to %j', async (mode, overrides, reasons) => {
  const { root, connect, manager, starts } = setup(mode, 5, { roles: [{ ...role, ...overrides }] });
  const parentId = await root();
  const { state } = await spawn(await connect(parentId));
  const approval = manager.list().find(session => session.id === parentId)?.pending[0];
  expect(approval?.spawn?.reason ?? []).toEqual(reasons);
  expect(state).toBe(reasons.length ? 'pending-approval' : 'starting');
  expect(starts).toHaveLength(reasons.length ? 1 : 2);
});

test('wait returns pending approval, idle, child end and completed state before a stale waiter', async () => {
  const { root, connect, manager, agents, starts, repo } = setup('always');
  const parentId = await root();
  const api = await connect(parentId);
  const { id } = await spawn(api);
  expect((await api.call('wait_agent', { id, timeout: 0 })).structuredContent).toMatchObject({ agent: { state: 'pending-approval' }, timedOut: true });
  vi.useFakeTimers();
  const approvalWait = api.call('wait_agent', { id, timeout: 10 });
  await vi.advanceTimersByTimeAsync(10);
  expect((await approvalWait).structuredContent).toMatchObject({ agent: { state: 'pending-approval' }, timedOut: true });
  vi.useRealTimers();
  expect(manager.approve(parentId, `spawn:${id}`, { decision: 'allow' })).toBeNull();
  await vi.waitFor(() => expect(agents.get(id)?.state).toBe('running'));
  vi.useFakeTimers();
  const waiting = api.call('wait_agent', { id });
  await vi.advanceTimersByTimeAsync(0);
  const childId = agents.get(id)!.sessionId!;
  expect(manager.end(childId)).toBeNull();
  expect((await waiting).structuredContent).toMatchObject({ agent: { state: 'ended' }, timedOut: false });
  expect(manager.reopen(repo.get(childId)!.workspaceId!, childId)).toMatchObject({ ok: true });
  expect((await api.call('wait_agent', { id })).structuredContent).toMatchObject({ agent: { state: 'idle' }, timedOut: false });
  expect(starts).toHaveLength(2);

  // Simulate a persisted completion before its notification wakes the registered waiter.
  agents.update(id, { state: 'running' });
  const previous = api.call('wait_agent', { id, timeout: 10 });
  await vi.advanceTimersByTimeAsync(0);
  agents.update(id, { state: 'completed' });
  expect((await api.call('wait_agent', { id })).structuredContent).toMatchObject({ agent: { state: 'completed' }, timedOut: false });
  await vi.advanceTimersByTimeAsync(10);
  expect((await previous).structuredContent).toMatchObject({ agent: { state: 'completed' }, timedOut: false });
  expect(vi.getTimerCount()).toBe(0);
});

test('direct wait clamps non-finite timeouts', async () => {
  const { root, connect, manager } = setup();
  const parentId = await root();
  const { id } = await spawn(await connect(parentId));
  const wait = (timeout: number) => manager.waitForAgent({ parentId, generation: 1 }, id, timeout, new AbortController().signal);
  expect(wait(Number.NaN)).toMatchObject({ timedOut: true });
  expect(wait(-Infinity)).toMatchObject({ timedOut: true });
  vi.useFakeTimers();
  const waiting = wait(Infinity);
  let settled = false;
  void Promise.resolve(waiting).then(() => { settled = true; });
  await vi.advanceTimersByTimeAsync(MAX_AGENT_WAIT_MS - 1);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await waiting).toMatchObject({ timedOut: true });
});

test('send resumes a recoverable failed child, but stops at approvals, capacity and end', async () => {
  const { root, connect, manager, agents, starts } = setup('never', 1);
  const parentId = await root();
  const api = await connect(parentId);
  const { id } = await spawn(api);
  starts.at(-1)!.emit({ type: 'init', nativeId: randomUUID(), model: null, models: [] });
  starts.at(-1)!.emit({ type: 'approval.request', ask: {
    id: 'permission', tool: 'Edit', kind: 'tool', toolUseId: null, input: {}, canAllowSession: false,
  } });
  const send = (id: string) => api.call('send_to_agent', { id, message: 'Follow up' });
  expect(agents.get(id)?.state).toBe('waiting');
  expect(await send(id)).toEqual(failure('busy'));
  starts.at(-1)!.emit({ type: 'exit', code: 1, stderrTail: '' });
  expect(agents.get(id)?.state).toBe('failed');
  const other = await spawn(api);
  expect(await send(id)).toEqual(failure('busy'));
  starts.at(-1)!.emit(done);
  expect((await send(id)).structuredContent).toEqual({ id, accepted: true });
  await vi.waitFor(() => expect(starts.at(-1)!.opts.resume).toBe(true));
  expect(starts.at(-1)!.send).toHaveBeenCalledExactlyOnceWith('Follow up');
  expect(manager.end(agents.get(other.id)!.sessionId!)).toBeNull();
  expect(await send(other.id)).toEqual(failure('ended'));

  const failed = randomUUID();
  agents.insert({ id: failed, parentId, workspaceId: agents.get(id)!.workspaceId, role, task: 'Failed start', state: 'starting', now: 1 });
  agents.update(failed, { state: 'failed', error: 'spawn-failed' });
  expect(await send(failed)).toEqual(failure('ended'));
});

test('send maps disabled child providers, missing folders and unsupported frozen policies', async () => {
  const { root, connect, manager, agents, starts, cwd } = setup('never', 5, { roles: [{ ...role, provider: 'agy' }] });
  const api = await connect(await root());
  const { id } = await spawn(api);
  starts.at(-1)!.emit({ type: 'init', nativeId: randomUUID(), model: null, models: [] });
  const send = () => api.call('send_to_agent', { id, message: 'Follow up' });
  vi.useFakeTimers();
  const waiting = api.call('wait_agent', { id });
  await vi.advanceTimersByTimeAsync(0);
  manager.setEnabledProviders({ claude: true, agy: false, codex: true });
  expect((await waiting).structuredContent).toMatchObject({ agent: { state: 'failed', error: 'provider-disabled' }, timedOut: false });
  expect(await send()).toEqual(failure('provider-disabled'));
  vi.useRealTimers();
  manager.setEnabledProviders({ claude: true, agy: true, codex: true });

  const frozen = agents.get(id)!;
  const saved = vi.spyOn(agents, 'get').mockReturnValue({ ...frozen, role: { ...frozen.role, allowedTools: ['Read'] } });
  try {
    expect(await send()).toEqual(failure('unsupported-role-policy'));
    renameSync(cwd, `${cwd}-moved`);
    try {
      expect(await send()).toEqual(failure('invalid-cwd'));
      saved.mockReturnValue({ ...frozen, role: { ...frozen.role, workingFolder: 'worktree' } });
      expect(await send()).toEqual(failure('worktree-unavailable'));
    } finally {
      renameSync(`${cwd}-moved`, cwd);
    }
  } finally {
    saved.mockRestore();
  }
});

test.each(['disconnect', 'lease revoke'] as const)('send cancels a reopened child liveness check on %s', async action => {
  let settle!: (live: boolean) => void;
  const check = vi.fn((_nativeId: string, _signal: AbortSignal) => new Promise<boolean>(resolve => { settle = resolve; }));
  const { root, connect, starts, manager, agents, leases } = setup('never', 5, { checkForeignProcess: check });
  const parentId = await root();
  const api = await connect(parentId);
  const { id } = await spawn(api);
  starts.at(-1)!.emit(done);
  const { sessionId, workspaceId } = agents.get(id)!;
  expect(manager.end(sessionId!)).toBeNull();
  expect(manager.reopen(workspaceId, sessionId!)).toMatchObject({ ok: true });
  const disconnect = new AbortController();
  const sending = api.call('send_to_agent', { id, message: 'Do not deliver' }, disconnect.signal);
  const result = action === 'disconnect' ? expect(sending).rejects.toBeDefined() : expect(sending).resolves.toEqual(failure('ended'));
  void result.catch(() => {});
  await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
  try {
    if (action === 'disconnect') disconnect.abort();
    else await leases[0].revoke();
    await vi.waitFor(() => expect(check.mock.calls[0][1].aborted).toBe(true), { timeout: 200 });
    await result;
  } finally {
    settle(true);
    await Promise.allSettled([result]);
  }
  expect(starts).toHaveLength(2);
});
