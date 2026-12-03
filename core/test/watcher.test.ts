import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { DailyTokens } from '../src/daily';
import { paths } from '../src/paths';
import { Store } from '../src/store';
import { DashboardWatcher } from '../src/watcher';

let home: string;
let watcher: DashboardWatcher | undefined;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'dashboard-watcher-')); });
afterEach(async () => {
  try { await watcher?.close(); } finally {
    watcher = undefined;
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

function create(store = new Store(() => [])) {
  watcher = new DashboardWatcher(paths(home), home, store, new DailyTokens(join(home, 'daily.json')), () => {});
  return watcher;
}
const chokidar = (w: DashboardWatcher) => (w as unknown as { watcher: EventEmitter }).watcher;

test('a watcher error before ready is logged and startup keeps waiting for ready', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const w = create();
  const starting = w.start(new AbortController().signal);
  const failure = new Error('fixture transient error');
  chokidar(w).emit('error', failure);
  await expect(starting).resolves.toBeUndefined();
  expect(log).toHaveBeenCalledWith('Watcher:', failure);
});

test('an abort before ready still rejects startup and drops the ready listener', async () => {
  const w = create();
  const abort = new AbortController();
  const starting = w.start(abort.signal);
  abort.abort();
  await expect(starting).rejects.toMatchObject({ name: 'AbortError' });
  expect(chokidar(w).listenerCount('ready')).toBe(0);
});

test('external snapshots expose only top-level transcripts and refresh the Claude file signal', async () => {
  const roots = paths(home);
  const project = join(roots.claudeProjects, 'fixture');
  const subagents = join(project, 'parent', 'subagents');
  await mkdir(subagents, { recursive: true });
  const transcript = join(project, 'parent.jsonl');
  const row = JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), cwd: home, message: { content: 'reader prompt' } }) + '\n';
  await writeFile(transcript, row);
  await writeFile(join(subagents, 'agent-worker.jsonl'), row);
  const old = new Date(Date.now() - 180_000);
  await utimes(transcript, old, old);
  const w = create();
  await w.start(new AbortController().signal);
  expect(w.externalSnapshots().map(s => s.targetId)).toEqual(['claude:parent']);
  expect(w.externalSnapshot('claude:worker')).toBeNull();
  expect(w.externalSnapshot('claude:parent')).toMatchObject({ liveness: 'stopped', firstUserText: 'reader prompt', cwd: home });
  const fresh = new Date();
  await utimes(transcript, fresh, fresh);
  expect(w.externalSnapshot('claude:parent')).toMatchObject({ liveness: 'uncertain' });
});

test('an external transcript with a network cwd is displayed without a working folder', async () => {
  const project = join(paths(home).claudeProjects, 'fixture');
  await mkdir(project, { recursive: true });
  await writeFile(join(project, 'reader.jsonl'), JSON.stringify({
    type: 'user', cwd: '//fixture/share', message: { content: 'reader prompt' },
  }) + '\n');
  const store = new Store();
  const w = create(store);
  await w.start(new AbortController().signal);
  expect(w.externalSnapshot('claude:reader')).toMatchObject({ cwd: null });
  expect(store.snapshot().sessions).toContainEqual(expect.objectContaining({ id: 'claude:reader', cwd: '' }));
});

test('a partial Claude PID write preserves cached live state after the watcher reads it', async () => {
  const roots = paths(home);
  await mkdir(join(roots.claudeProjects, 'fixture'), { recursive: true });
  await mkdir(roots.claudeSessions, { recursive: true });
  const transcript = join(roots.claudeProjects, 'fixture', 'reader.jsonl');
  await writeFile(transcript, JSON.stringify({ type: 'user', cwd: home, message: { content: 'reader prompt' } }) + '\n');
  const old = new Date(Date.now() - 180_000);
  await utimes(transcript, old, old);
  const pidFile = join(roots.claudeSessions, process.pid + '.json');
  await writeFile(pidFile, JSON.stringify({ pid: process.pid, sessionId: 'reader', cwd: home }));
  const store = new Store();
  const w = create(store);
  await w.start(new AbortController().signal);
  expect(store.snapshot().sessions).toContainEqual(expect.objectContaining({ id: 'claude:reader', active: true }));
  await writeFile(pidFile, '{');
  const batch = w as unknown as { pending: Set<string>; flush(): Promise<void> };
  batch.pending.add(pidFile);
  await batch.flush();
  expect(store.snapshot().sessions).toContainEqual(expect.objectContaining({ id: 'claude:reader', active: true }));
  expect(w.externalSnapshot('claude:reader')?.liveness).toBe('live');
});

test('an unreadable new Claude PID file makes an old transcript uncertain', async () => {
  const roots = paths(home);
  await mkdir(join(roots.claudeProjects, 'fixture'), { recursive: true });
  await mkdir(roots.claudeSessions, { recursive: true });
  const transcript = join(roots.claudeProjects, 'fixture', 'reader.jsonl');
  await writeFile(transcript, JSON.stringify({ type: 'user', cwd: home, message: { content: 'reader prompt' } }) + '\n');
  const old = new Date(Date.now() - 180_000);
  await utimes(transcript, old, old);
  const w = create();
  await w.start(new AbortController().signal);
  const initial = w.externalSnapshot('claude:reader')!;
  expect(initial.liveness).toBe('stopped');
  await writeFile(join(roots.claudeSessions, process.pid + '.json'), '{');
  expect(w.externalSnapshot('claude:reader')).toMatchObject({ liveness: 'uncertain', mtime: initial.mtime });
});

test('a Claude PID entry keeps its sidebar session even if its transcript is an agent', async () => {
  const roots = paths(home);
  const subagents = join(roots.claudeProjects, 'fixture', 'parent', 'subagents');
  await mkdir(subagents, { recursive: true });
  await mkdir(roots.claudeSessions, { recursive: true });
  await writeFile(join(subagents, 'agent-worker.jsonl'), JSON.stringify({
    type: 'user', cwd: home, message: { content: 'agent prompt' },
  }) + '\n');
  await writeFile(join(roots.claudeSessions, process.pid + '.json'), JSON.stringify({
    pid: process.pid, sessionId: 'worker', cwd: home,
  }));
  const store = new Store();
  const w = create(store);
  await w.start(new AbortController().signal);
  expect(store.snapshot().sessions).toContainEqual(expect.objectContaining({ id: 'claude:worker', active: true }));
  expect(store.snapshot().agents).toContainEqual(expect.objectContaining({ id: 'claude:worker', sessionId: 'claude:parent' }));
  expect(w.externalSnapshot('claude:worker')).toBeNull();
});
