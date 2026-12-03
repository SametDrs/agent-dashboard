import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, expect, test, vi } from 'vitest';
import type { RoleView, SpawnApprovalMode } from '../../shared/types';
import { openAppDb } from '../src/db';
import { registerAgentTools } from '../src/mcp/tools';
import { PROVIDER_CAPABILITIES } from '../src/providers/capabilities';
import type { AdapterEvent, ProviderAdapter, StartOptions } from '../src/providers/types';
import { createAgentRepo } from '../src/sessions/agentRepo';
import { SessionManager } from '../src/sessions/manager';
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

function setup(mode: SpawnApprovalMode = 'never', limit = 5) {
  const cwd = mkdtempSync(join(tmpdir(), 'dashboard-tools-'));
  const db = openAppDb(join(cwd, 'db'));
  const agents = createAgentRepo(db);
  const starts: { opts: StartOptions; emit: (event: AdapterEvent) => void; send: (text: string) => boolean }[] = [];
  const leases: { parentId: string; generation: number; abort: AbortController }[] = [];
  const adapter: ProviderAdapter = {
    provider: 'claude', capabilities: PROVIDER_CAPABILITIES.claude, efforts: [],
    start(opts, emit) {
      const send = vi.fn((_text: string) => true);
      starts.push({ opts, emit, send });
      return { send, respond: () => false, interrupt: async () => {}, setModel: async () => {},
        setPermissionMode: async () => {}, close: async () => {} };
    },
  };
  const manager = new SessionManager({
    repo: createSessionRepo(db), workspaces: createWorkspaceRepo(db), agents,
    roles: () => [{ ...role, name: 'unavailable', inactiveReason: 'provider-disabled' }, role],
    spawnSettings: () => ({ spawnApprovalMode: mode, concurrentAgentLimit: limit }),
    issueMcpLease(parentId, generation) {
      const abort = new AbortController();
      leases.push({ parentId, generation, abort });
      return { url: `http://127.0.0.1:1/mcp/${randomUUID()}`, bearerToken: '0'.repeat(64), signal: abort.signal,
        revoke: async () => abort.abort() };
    },
    adapters: { claude: adapter, codex: null, agy: null },
    workspaceChanged() {}, publish() {}, chat() {}, delta() {},
  });
  cleanup.push(async () => {
    await manager.closeAll();
    db.close();
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  async function root() {
    const created = await manager.create({ provider: 'claude', cwd, model: null, effort: null, permissionMode: 'ask' });
    if (!created.ok) throw new Error(created.error);
    starts.at(-1)!.emit({ type: 'init', nativeId: created.sessionId, model: null, models: [] });
    return created.sessionId;
  }
  async function connect(parentId: string, generation = 1, signal?: AbortSignal) {
    const lease = leases.find(lease => lease.parentId === parentId && lease.generation === generation);
    const server = new McpServer({ name: 'tools-test', version: '1' });
    const client = new Client({ name: 'tools-test', version: '1' });
    registerAgentTools(server, manager, { parentId, generation }, signal ?? lease?.abort.signal ?? new AbortController().signal);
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
  return { manager, root, connect, starts, leases, agents };
}

async function spawn({ call }: Awaited<ReturnType<ReturnType<typeof setup>['connect']>>) {
  const reply = await call('spawn_agent', { role: role.name, task: 'Review the patch' });
  expect(reply.structuredContent).toMatchObject({ id: expect.any(String), state: expect.any(String) });
  const accepted = reply.structuredContent as { id: string; state: string };
  expect(reply.content).toEqual([{ type: 'text', text: JSON.stringify(accepted) }]);
  return accepted;
}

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
  const { root, connect, manager, agents } = setup();
  const parentId = await root();
  const abort = new AbortController();
  const api = await connect(parentId, 1, abort.signal);
  const { id } = await spawn(api);
  vi.useFakeTimers();
  const waiting = api.call('wait_agent', { id });
  await vi.advanceTimersByTimeAsync(0);
  if (action === 'revoke') abort.abort();
  else expect(manager.end(parentId)).toBeNull();
  expect(await waiting).toEqual(failure('cancelled'));
  expect(vi.getTimerCount()).toBe(0);
  expect(await api.call('get_agent_status', { id })).toEqual(failure('ended'));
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
  ] as const) expect(await child.call(name, args)).toEqual(failure('depth-limit'));
  initial.emit({ type: 'exit', code: 1, stderrTail: '' });
  expect(leases[0].abort.signal.aborted).toBe(true);
  expect(manager.send(parentId, 'Resume parent')).toBeNull();
  const resumed = starts.at(-1)!;
  expect(resumed.opts).toMatchObject({ resume: true, mcp: { url: expect.any(String) } });
  expect(resumed.opts.mcp?.url).not.toBe(initial.opts.mcp?.url);
  expect(await api.call('get_agent_status', { id })).toEqual(failure('ended'));
  const current = await connect(parentId, leases.at(-1)!.generation);
  expect((await current.call('get_agent_status', { id })).structuredContent).toMatchObject({ id });
  expect(manager.restart(parentId)).toBeNull();
  expect(leases[1].abort.signal.aborted).toBe(true);
  await vi.waitFor(() => expect(leases).toHaveLength(3));
  await manager.closeAll();
  expect(leases.every(lease => lease.abort.signal.aborted)).toBe(true);
});
