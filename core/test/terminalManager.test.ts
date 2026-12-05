import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { TerminalView } from '../../shared/types';
import type { PtyProcess, PtySpawn, PtySpawnOptions } from '../src/terminal/pty';
import { createTerminalManager, type TermLaunch } from '../src/terminal/manager';

interface FakePty extends PtyProcess {
  written: string[]; sizes: [number, number][]; kills: number;
  emit(data: string): void; exit(code: number): void;
}

function fakePty(pid: number, exitOnKill: boolean): FakePty {
  let dataCb: ((d: string) => void) | null = null;
  let exitCb: ((e: { exitCode: number }) => void) | null = null;
  const pty: FakePty = {
    pid, written: [], sizes: [], kills: 0,
    onData: cb => { dataCb = cb; return { dispose: () => { dataCb = null; } }; },
    onExit: cb => { exitCb = cb; return { dispose: () => { exitCb = null; } }; },
    write: d => { pty.written.push(d); },
    resize: (c, r) => { pty.sizes.push([c, r]); },
    kill: () => { pty.kills++; if (exitOnKill) pty.exit(1); },
    emit: d => dataCb?.(d),
    exit: code => exitCb?.({ exitCode: code }),
  };
  return pty;
}

let ptys: FakePty[];
let calls: [string, string[], PtySpawnOptions][];
let exitOnKill: boolean;
const spawn: PtySpawn = (file, args, opts) => {
  calls.push([file, args, opts]);
  const pty = fakePty(1000 + ptys.length, exitOnKill);
  ptys.push(pty);
  return pty;
};

function setup(over: Partial<Parameters<typeof createTerminalManager>[0]> = {}) {
  const data: [string, string][] = [];
  const exits: [string, number | null][] = [];
  const changes: TerminalView[][] = [];
  const killTree = vi.fn(async (_pid: number) => {});
  const manager = createTerminalManager({
    spawn, env: () => ({ PATH: '/usr/bin', AD_SECRET_TOKEN: 's', ELECTRON_RUN_AS_NODE: '1' }),
    onData: (id, d) => data.push([id, d]), onExit: (id, code) => exits.push([id, code]), onChange: list => changes.push(list),
    now: () => 1234, killTree, ...over,
  });
  return { manager, data, exits, changes, killTree };
}
const launch: TermLaunch = { file: '/bin/sh', args: ['-l'], cwd: '/work', title: 'work' };
const meta = { kind: 'shell' as const, provider: null, workspaceId: 'ws1' };
function openOk(m: ReturnType<typeof setup>['manager'], size = { cols: 80, rows: 24 }) {
  const r = m.open(meta, launch, size);
  if (!r.ok) throw new Error(r.error);
  return r.view;
}

beforeEach(() => { ptys = []; calls = []; exitOnKill = false; vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

test('open spawns with cwd, scrubbed env and size', () => {
  const { manager, changes } = setup();
  const view = openOk(manager, { cols: 120, rows: 30 });
  expect(view).toEqual({
    id: expect.stringMatching(/^term-[0-9a-f-]{36}$/), kind: 'shell', provider: null, workspaceId: 'ws1', cwd: '/work', title: 'work',
    cols: 120, rows: 30, exited: false, exitCode: null, createdAt: 1234,
  });
  expect(calls).toEqual([['/bin/sh', ['-l'], {
    cwd: '/work', cols: 120, rows: 30, name: 'xterm-256color',
    env: { PATH: '/usr/bin', TERM: 'xterm-256color', COLORTERM: 'truecolor' },
  }]]);
  expect(manager.list()).toEqual([view]);
  expect(changes.at(-1)).toEqual([view]);
  // the returned views are copies
  manager.list()[0].title = 'changed';
  expect(manager.list()[0].title).toBe('work');
});

test('limit of 8 includes exited terminals', async () => {
  const { manager } = setup();
  const views = Array.from({ length: 8 }, () => openOk(manager));
  ptys[0].exit(0);
  expect(manager.open(meta, launch, { cols: 80, rows: 24 })).toEqual({ ok: false, error: 'terminal-limit' });
  expect(calls).toHaveLength(8);
  expect(await manager.close(views[0].id)).toBe(true);
  expect(manager.open(meta, launch, { cols: 80, rows: 24 }).ok).toBe(true);
});

test('output is coalesced per tick', async () => {
  const { manager, data } = setup();
  const { id } = openOk(manager);
  ptys[0].emit('a');
  ptys[0].emit('b');
  expect(data).toEqual([]);
  await vi.advanceTimersByTimeAsync(16);
  expect(data).toEqual([[id, 'ab']]);
  ptys[0].emit('c');
  await vi.advanceTimersByTimeAsync(16);
  expect(data).toEqual([[id, 'ab'], [id, 'c']]);
  expect(manager.replay(id)).toEqual({ data: 'abc', truncated: false });
  expect(manager.replay('term-missing')).toBeNull();
});

test('write and resize go to the pty and reject out-of-range sizes', () => {
  const { manager } = setup();
  const { id } = openOk(manager);
  expect(manager.write(id, 'ls\r')).toBe(true);
  expect(ptys[0].written).toEqual(['ls\r']);
  expect(manager.resize(id, 100, 40)).toBe(true);
  expect(manager.resize(id, 2, 1)).toBe(true);
  expect(manager.resize(id, 500, 200)).toBe(true);
  for (const [c, r] of [[1, 10], [501, 10], [10, 0], [10, 201], [10.5, 10], [Number.NaN, 10]]) {
    expect(manager.resize(id, c, r)).toBe(false);
  }
  expect(ptys[0].sizes).toEqual([[100, 40], [2, 1], [500, 200]]);
  expect(manager.list()[0]).toMatchObject({ cols: 500, rows: 200 });
  expect(manager.write('term-missing', 'x')).toBe(false);
  expect(manager.resize('term-missing', 80, 24)).toBe(false);
});

test('input over 64 KiB is refused', () => {
  const { manager } = setup();
  const { id } = openOk(manager);
  expect(manager.write(id, 'x'.repeat(65_536))).toBe(true);
  expect(manager.write(id, 'x'.repeat(65_537))).toBe(false);
  expect(ptys[0].written).toHaveLength(1);
});

test('exit keeps the terminal as exited', () => {
  const { manager, data, exits, changes } = setup();
  const { id } = openOk(manager);
  ptys[0].emit('tail');
  ptys[0].exit(3);
  // pending output is flushed before the exit
  expect(data).toEqual([[id, 'tail']]);
  expect(exits).toEqual([[id, 3]]);
  expect(manager.list()[0]).toMatchObject({ id, exited: true, exitCode: 3 });
  expect(changes.at(-1)?.[0]).toMatchObject({ exited: true, exitCode: 3 });
  expect(manager.write(id, 'x')).toBe(false);
  expect(manager.resize(id, 80, 24)).toBe(false);
  expect(manager.replay(id)).toEqual({ data: 'tail', truncated: false });
  ptys[0].exit(4);
  expect(exits).toHaveLength(1);
});

test('close kills the tree after the grace period', async () => {
  const { manager, killTree, changes, exits, data } = setup();
  const { id } = openOk(manager);
  ptys[0].emit('late');
  let done = false;
  const closing = manager.close(id).then(v => { done = true; return v; });
  expect(ptys[0].kills).toBe(1);
  // removed from the list at once, nothing more is reported for it
  expect(manager.list()).toEqual([]);
  expect(changes.at(-1)).toEqual([]);
  await vi.advanceTimersByTimeAsync(1999);
  expect(killTree).not.toHaveBeenCalled();
  expect(done).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(killTree).toHaveBeenCalledWith(1000);
  expect(await closing).toBe(true);
  expect(data).toEqual([]);
  expect(exits).toEqual([]);
  expect(await manager.close(id)).toBe(false);
  // a pty that exits on kill needs no tree kill
  exitOnKill = true;
  const second = openOk(manager);
  expect(await manager.close(second.id)).toBe(true);
  expect(killTree).toHaveBeenCalledTimes(1);
});

test('closeAll waits for every terminal', async () => {
  const { manager, killTree } = setup();
  openOk(manager);
  exitOnKill = true;
  openOk(manager);
  ptys[1].exit(0); // already exited
  exitOnKill = false;
  openOk(manager);
  let done = false;
  const all = manager.closeAll().then(() => { done = true; });
  await vi.advanceTimersByTimeAsync(1000);
  expect(done).toBe(false);
  await vi.advanceTimersByTimeAsync(1000);
  await all;
  expect(killTree.mock.calls.map(c => c[0]).sort()).toEqual([1000, 1002]);
  expect(manager.list()).toEqual([]);
  // no new terminal after closeAll
  expect(manager.open(meta, launch, { cols: 80, rows: 24 })).toEqual({ ok: false, error: 'terminal-unavailable' });
});

test('null spawn gives terminal-unavailable', () => {
  const { manager } = setup({ spawn: null });
  expect(manager.open(meta, launch, { cols: 80, rows: 24 })).toEqual({ ok: false, error: 'terminal-unavailable' });
  expect(manager.list()).toEqual([]);
});

test('a throwing spawn is spawn-failed and frees the slot', () => {
  const { manager } = setup({ spawn: () => { throw new Error('boom'); } });
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(manager.open(meta, launch, { cols: 80, rows: 24 })).toEqual({ ok: false, error: 'spawn-failed' });
  expect(manager.list()).toEqual([]);
  err.mockRestore();
});
