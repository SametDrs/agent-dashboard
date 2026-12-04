import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Provider } from '../../shared/types';
import { openAppDb } from '../src/db';
import { createModelCatalog } from '../src/models/catalog';
import { probeModels } from '../src/models/probe';
import { createClaudeAdapter } from '../src/providers/claude/adapter';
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
let dir: string;
let db: ReturnType<typeof openAppDb>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dashboard-model-catalog-'));
  db = openAppDb(dir);
  vi.mocked(spawn).mockClear();
});
afterEach(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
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
