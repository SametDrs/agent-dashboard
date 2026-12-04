import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Provider } from '../../shared/types';
import { openAppDb } from '../src/db';
import { createModelCatalog } from '../src/models/catalog';
import { probeModels } from '../src/models/probe';
import { createClaudeAdapter } from '../src/providers/claude/adapter';
import { createCodexAdapter } from '../src/providers/codex/adapter';
import * as processTree from '../src/providers/processTree';
import { SessionManager } from '../src/sessions/manager';
import { createSessionRepo } from '../src/sessions/repo';
import { createWorkspaceRepo } from '../src/workspaces/repo';

vi.mock('node:child_process', async importOriginal => {
  const real = await importOriginal<typeof import('node:child_process')>();
  return { ...real, spawn: vi.fn(real.spawn) };
});

function fake(helper: string, fixture: string, ...flags: string[]) {
  return { command: process.execPath, prefixArgs: [join(__dirname, 'helpers', helper), '--fixture', fixture, ...flags] };
}
const codex = fake('fakeJsonRpc.mjs', join(__dirname, 'fixtures', 'codex-app-server', 'model-list-only.ndjson'));
const claude = fake('fakeClaude.mjs', join(__dirname, 'fixtures', 'claude-stream', 'initialize-only.ndjson'));
const claudeModels = [{ value: 'test-claude', label: 'Test Claude', efforts: ['low', 'high'], isDefault: true }];
const cached = [{ value: 'cached-model', label: 'Cached model' }];
const claudeReply = JSON.stringify({ type: 'control_response', response: {
  subtype: 'success', request_id: 'model-list-init',
  response: { models: [{ value: 'test-claude', displayName: 'Test Claude', supportedEffortLevels: ['low', 'high'], isDefault: true }] },
} });
let dir: string;
let db: ReturnType<typeof openAppDb>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dashboard-model-catalog-'));
  db = openAppDb(dir);
  vi.mocked(spawn).mockReset();
});
afterEach(async () => {
  vi.restoreAllMocks();
  db.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function stubChild(pid?: number) {
  const child = Object.assign(new EventEmitter(), {
    pid, exitCode: null as number | null, signalCode: null,
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), unref: vi.fn(),
  });
  vi.spyOn(processTree, 'trackProcessTree').mockImplementation(() => {});
  vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcessWithoutNullStreams);
  return child;
}

test('refresh and shutdown keep waiting after a failed tree kill until the child exits', async () => {
  const child = stubChild(42);
  const kill = vi.spyOn(processTree, 'killProcessTree').mockImplementation((_child, done) => done(new Error('kill failed'), false));
  const catalog = createModelCatalog({ db, now: () => 42, probe: (provider, signal) => probeModels(provider, claude, signal) });
  const first = catalog.list('claude', true);
  let closed = false;
  try {
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    child.stdout.write(claudeReply + '\n');
    await vi.waitFor(() => expect(kill).toHaveBeenCalledOnce());
    await delay(1100);
    const refreshed = catalog.list('claude', true);
    await Promise.resolve();
    const closing = catalog.closeAll().then(() => { closed = true; });
    const finished = await Promise.race([closing, delay(25, 'still waiting')]);
    expect(spawn).toHaveBeenCalledOnce();
    expect(finished).toBe('still waiting');
    child.exitCode = 0;
    child.emit('exit', 0, null);
    await closing;
    expect(closed).toBe(true);
    expect(await refreshed).toMatchObject({ source: 'none' });
  } finally {
    child.exitCode = 0;
    child.emit('exit', 0, null);
    await catalog.closeAll();
    await first;
  }
});

test.each(['claude', 'codex'] as const)('%s probe settles on stdout EOF with no reply', async provider => {
  const child = stubChild();
  const abort = new AbortController();
  const probing = probeModels(provider, provider, abort.signal);
  try {
    child.stdout.end();
    expect(await Promise.race([probing, delay(100, 'still waiting')])).toBeNull();
  } finally {
    abort.abort();
    await probing;
  }
});

test('Claude probe keeps a reply flushed on process close', async () => {
  const child = stubChild();
  const probing = probeModels('claude', claude, new AbortController().signal);
  child.stdout.write(claudeReply);
  child.emit('close', 0, null);
  expect(await probing).toEqual(claudeModels);
});

test('Codex probe keeps an unterminated final reply flushed on stdout EOF', async () => {
  const child = stubChild();
  child.stdin.on('data', chunk => {
    const { id, method } = JSON.parse(chunk.toString());
    if (method === 'initialize') child.stdout.write(JSON.stringify({ id, result: {} }) + '\n');
    if (method === 'model/list') {
      child.stdout.end(JSON.stringify({ id, result: { data: [{ id: 'last-model' }] } }));
      child.stdout.once('end', () => child.emit('close', 0, null));
    }
  });
  expect(await probeModels('codex', codex, new AbortController().signal)).toEqual([{ value: 'last-model', label: 'last-model' }]);
});

test('Claude probe keeps a complete reply when the transport immediately errors', async () => {
  const child = stubChild();
  const probing = probeModels('claude', claude, new AbortController().signal);
  child.stdout.write(claudeReply + '\n');
  child.stdout.emit('error', new Error('stream closed'));
  expect(await probing).toEqual(claudeModels);
});

test.each([[210, 1, 200], [1, 20, 20]])('Codex bounds pagination with %i models per page', async (pageSize, pages, models) => {
  const child = stubChild();
  let requested = 0;
  child.stdin.on('data', chunk => {
    const { id, method } = JSON.parse(chunk.toString());
    if (id === undefined) return;
    if (method === 'model/list' && ++requested > pages) {
      child.stdout.write(JSON.stringify({ id, result: { data: [] } }) + '\n');
      return;
    }
    const result = method === 'initialize' ? {} : {
      data: Array.from({ length: pageSize }, (_, i) => ({ id: `model-${requested}-${i}` })),
      nextCursor: `page-${requested + 1}`,
    };
    child.stdout.write(JSON.stringify({ id, result }) + '\n');
  });
  expect(await probeModels('codex', codex, new AbortController().signal)).toHaveLength(models);
  expect(requested).toBe(pages);
});

test('codex probe returns the CLI list with efforts and default', async () => {
  const probing = probeModels('codex', codex, new AbortController().signal);
  const child = vi.mocked(spawn).mock.results[0].value as ChildProcessWithoutNullStreams;
  const write = vi.spyOn(child.stdin, 'write');
  expect(await probing).toEqual([
    { value: 'test-codex', label: 'Test Codex', efforts: ['low', 'high'], isDefault: true },
    { value: 'test-codex-mini', label: 'Test Codex Mini', efforts: ['low'], isDefault: false },
  ]);
  expect(spawn).toHaveBeenCalledWith(codex.command, [...codex.prefixArgs, 'app-server'],
    expect.objectContaining({ cwd: tmpdir(), shell: false }));
  expect(write).toHaveBeenCalledWith(expect.stringContaining('"cursor":"next-page"'));
  expect(write).not.toHaveBeenCalledWith(expect.stringContaining('thread/start'));
});

test('concurrent requests share one probe', async () => {
  let time = 10;
  const catalog = createModelCatalog({ db, now: () => time, probe: (provider, signal) => probeModels(provider, claude, signal) });
  try {
    const [first, second] = await Promise.all([catalog.list('claude', false), catalog.list('claude', true)]);
    const live = { models: claudeModels, source: 'live', at: 10 };
    expect(first).toEqual(live);
    expect(second).toEqual(live);
    time += 599_999;
    expect(await catalog.list('claude', false)).toEqual(live);
    expect(spawn).toHaveBeenCalledTimes(1);
    time++;
    expect(await catalog.list('claude', false)).toEqual({ ...live, at: time });
    expect(spawn).toHaveBeenCalledTimes(2);
    time++;
    expect(await catalog.list('claude', true)).toEqual({ ...live, at: time });
    expect(spawn).toHaveBeenCalledTimes(3);
  } finally {
    await catalog.closeAll();
  }

  let complete!: (models: typeof claudeModels) => void;
  const lateResult = new Promise<typeof claudeModels>(resolve => { complete = resolve; });
  const probe = vi.fn((_provider: Provider, _signal: AbortSignal) => lateResult);
  const closingCatalog = createModelCatalog({ db, now: () => time, probe });
  const pending = closingCatalog.list('claude', true);
  await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
  const before = db.getSetting('models.cache');
  const closed = closingCatalog.closeAll();
  expect(probe.mock.calls[0][1].aborted).toBe(true);
  complete([{ ...claudeModels[0], value: 'late-model' }]);
  await closed;
  expect(await pending).toEqual({ models: [], source: 'none', at: null });
  expect(db.getSetting('models.cache')).toBe(before);
});

test('probe timeout kills the child and falls back to the cache', async () => {
  const fixture = join(dir, 'no-answer.ndjson');
  await writeFile(fixture, '{"dir":"note"}\n');
  const hung = fake('fakeClaude.mjs', fixture, '--ignore-eof');
  const catalog = createModelCatalog({ db, now: () => 42, probe: (provider, signal) => probeModels(provider, hung, signal) });
  try {
    catalog.remember('claude', cached);
    const listing = catalog.list('claude', false);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    const child = vi.mocked(spawn).mock.results[0].value as ChildProcessWithoutNullStreams;
    expect(await listing).toEqual({ models: cached, source: 'cache', at: 42 });
    expect(child.pid).toBeDefined();
    expect(() => process.kill(child.pid!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  } finally {
    await catalog.closeAll();
  }
}, 16_000);

test('session init models are remembered and survive reopen', async () => {
  const probe = vi.fn(async () => null);
  const catalog = createModelCatalog({ db, now: () => 21, probe });
  const manager = new SessionManager({
    repo: createSessionRepo(db), workspaces: createWorkspaceRepo(db), catalog,
    adapters: { claude: createClaudeAdapter(claude), codex: null, agy: null },
    workspaceChanged: () => {}, publish: () => {}, chat: () => {}, delta: () => {},
  });
  try {
    expect(await manager.create({ provider: 'claude', cwd: dir, model: null, effort: null, permissionMode: 'ask' })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(db.getSetting('models.cache')).toBeDefined());
  } finally {
    await manager.closeAll();
  }
  db.close();
  db = openAppDb(dir);
  const reopened = createModelCatalog({ db, now: () => 22, probe });
  expect(await reopened.list('claude', false)).toEqual({ models: claudeModels, source: 'cache', at: 21 });
});

test('providers without a side-effect-free probe never spawn for a list', async () => {
  const probe = vi.fn((provider: Provider, signal: AbortSignal) => probeModels(provider, codex, signal));
  const catalog = createModelCatalog({ db, now: () => 42, probe });
  expect(await catalog.list('agy', true)).toEqual({ models: [], source: 'none', at: null });
  catalog.remember('agy', cached);
  expect(await catalog.list('agy', true)).toEqual({ models: cached, source: 'cache', at: 42 });
  expect(probe).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
});

test('Codex session init populates the cache with per-model efforts and default flags', async () => {
  const command = fake('fakeJsonRpc.mjs', join(__dirname, 'fixtures', 'codex-app-server', 'new-thread.ndjson'));
  const catalog = createModelCatalog({ db, now: () => 42, probe: async () => null });
  const manager = new SessionManager({
    repo: createSessionRepo(db), workspaces: createWorkspaceRepo(db), catalog,
    adapters: { claude: null, codex: createCodexAdapter(command), agy: null },
    workspaceChanged: () => {}, publish: () => {}, chat: () => {}, delta: () => {},
  });
  try {
    expect(await manager.create({ provider: 'codex', cwd: dir, model: 'gpt-6-luna', effort: null, permissionMode: 'ask' }))
      .toMatchObject({ ok: true });
    await vi.waitFor(async () => {
      expect(await catalog.list('codex', false)).toMatchObject({ source: 'cache', models: expect.arrayContaining([
        { value: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], isDefault: true },
        { value: 'gpt-6-luna', label: 'GPT-6-Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], isDefault: false },
      ]) });
    });
  } finally {
    await manager.closeAll();
  }
});

test('remember preserves missing per-model metadata and accepts explicit empty efforts or false', async () => {
  const catalog = createModelCatalog({ db, now: () => 42, probe: async () => claudeModels });
  await catalog.list('codex', false);
  const [model] = claudeModels;
  catalog.remember('codex', [{ value: model.value, label: 'Updated' }]);
  const reopened = createModelCatalog({ db, now: () => 42, probe: async () => null });
  expect(await reopened.list('codex', false)).toMatchObject({ source: 'cache', models: [{ ...model, label: 'Updated' }] });
  catalog.remember('codex', [{ ...model, efforts: [], isDefault: false }]);
  expect(await reopened.list('codex', false)).toMatchObject({ source: 'cache', models: [{ ...model, efforts: [], isDefault: false }] });
});

test('a cache write failure preserves the live result and a read failure allows static fallback', async () => {
  const probe = vi.fn(async () => claudeModels);
  const catalog = createModelCatalog({ db, now: () => 42, probe });
  const write = vi.spyOn(db, 'setSetting').mockImplementation(() => { throw new Error('write failed'); });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const live = { models: claudeModels, source: 'live', at: 42 };
  expect(await catalog.list('claude', true)).toEqual(live);
  expect(await catalog.list('claude', false)).toEqual(live);
  expect(probe).toHaveBeenCalledOnce();
  expect(log).toHaveBeenCalled();
  write.mockRestore();
  vi.spyOn(db, 'getSetting').mockImplementation(() => { throw new Error('read failed'); });
  const fallback = createModelCatalog({ db, now: () => 42, probe: async () => null });
  expect(await fallback.list('claude', false)).toMatchObject({ source: 'static' });
});

test('model labels fall back to the value and only valid efforts count toward the cap', async () => {
  const efforts = Array.from({ length: 18 }, (_, i) => `effort-${i}`);
  const entries = [
    { value: 'one', label: 'foo\0bar', efforts: [null, '', ' a', 'a ', 'a\0b', 'a'.repeat(33), ...efforts] },
    { value: 'two', label: 'a'.repeat(257), efforts: ['high'] },
    { value: 'three', label: '', efforts: ['low'] },
    { value: 'four', label: 'a'.repeat(256) },
  ];
  db.setSetting('models.cache', JSON.stringify({ agy: { models: entries, at: 5 } }));
  const catalog = createModelCatalog({ db, now: () => 42, probe: async () => null });
  expect(await catalog.list('agy', false)).toEqual({ source: 'cache', at: 5, models: [
    { value: 'one', label: 'one', efforts: efforts.slice(0, 16) },
    { value: 'two', label: 'two', efforts: ['high'] },
    { value: 'three', label: 'three', efforts: ['low'] },
    entries[3],
  ] });
});

test('corrupt cache reads as empty; invalid model values are dropped', async () => {
  const catalog = createModelCatalog({ db, now: () => 42, probe: async () => null });
  db.setSetting('models.cache', '{');
  expect(await catalog.list('agy', false)).toEqual({ models: [], source: 'none', at: null });
  expect(await catalog.list('claude', false)).toEqual({ source: 'static', at: null, models: [
    { value: 'opus', label: 'Opus' }, { value: 'sonnet', label: 'Sonnet' }, { value: 'haiku', label: 'Haiku' },
  ] });
  const invalid = ['-flag', '\0', 'x'.repeat(257), ' leading', ''].map(value => ({ value, label: 'Invalid' }));
  const valid = Array.from({ length: 201 }, (_, i) => ({ value: `model-${i}`, label: `Model ${i}` }));
  catalog.remember('agy', [...invalid, ...valid]);
  expect(await catalog.list('agy', false)).toEqual({ models: valid.slice(0, 200), source: 'cache', at: 42 });
  db.setSetting('models.cache', JSON.stringify({ agy: { models: [...invalid, ...cached], at: 30 } }));
  expect(await catalog.list('agy', false)).toEqual({ models: cached, source: 'cache', at: 30 });
});
