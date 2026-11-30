import { mkdtemp, rm } from 'node:fs/promises';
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

function create() {
  watcher = new DashboardWatcher(paths(home), home, new Store(() => []), new DailyTokens(join(home, 'daily.json')), () => {});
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
