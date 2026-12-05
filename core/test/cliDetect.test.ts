import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, test, vi } from 'vitest';
import { compareVersions, createProbeRunner, detectAll, detectCli, parseVersion } from '../src/onboarding/detect';
import type { Provider } from '../../shared/types';

afterEach(() => { vi.useRealTimers(); });

const result = (stdout = '', code: number | null = 0, stderr = '', timedOut = false) => ({ stdout, code, stderr, timedOut });
function probe(provider: Provider, status = result(), version = result('1.0.0')) {
  const run = vi.fn(async (_file: string, args: string[]) => args.includes('--version') ? version : status);
  return { run, status: detectCli(provider, { command: ['fake', 'prefix'], run }) };
}

test('parses versions from real-looking outputs', () => {
  for (const value of ['9.9.9 (Claude Code)', 'codex-cli 9.9.9', '9.9.9']) expect(parseVersion(value)).toBe('9.9.9');
  expect(parseVersion('error')).toBeNull();
});

test('compareVersions orders numerically', () => {
  expect(compareVersions('2.10.1', '2.9.99')).toBeGreaterThan(0);
  expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
  expect(compareVersions('1.2', '1.2.0')).toBe(0);
  expect(compareVersions('1.2.0', '1.2')).toBe(0);
  expect(compareVersions('1.2', '1.2.1')).toBeLessThan(0);
  expect(compareVersions('1.x.3', '1.0.3')).toBe(0);
  expect(compareVersions('', '0.0.1')).toBeLessThan(0);
});

test('missing binary is not-installed', async () => {
  const run = vi.fn();
  expect(await detectCli('claude', { command: null, run })).toMatchObject({
    installed: false, version: null, versionOk: null, signInReason: 'not-installed', canSignIn: false,
  });
  expect(run).not.toHaveBeenCalled();
});

test('version below minimum sets versionOk false', async () => {
  expect(await probe('claude').status).toMatchObject({ version: '1.0.0', versionOk: false });
});

test('version probe times out to unknown', async () => {
  expect(await probe('claude', result('{"loggedIn":true}'), result('9.9.9', null, '', true)).status)
    .toMatchObject({ version: null, versionOk: null, signIn: 'signed-in' });
});

test('status exit codes map to signed-in and signed-out', async () => {
  for (const [provider, response, expected] of [
    ['claude', result('{"loggedIn":true}', 0), 'signed-in'], ['claude', result('{"loggedIn":false}', 1), 'signed-out'],
    ['codex', result('', 0, 'Logged in using ChatGPT'), 'signed-in'], ['codex', result('Logged in'), 'signed-in'],
    ['codex', result('', 1, 'Not logged in'), 'signed-out'], ['codex', result('not logged in', 2), 'signed-out'],
  ] as const) {
    const status = await probe(provider, response).status;
    expect([provider, status.signIn, status.signInReason]).toEqual([provider, expected, undefined]);
  }
});

test('unexpected status exit is unknown failed', async () => {
  for (const [provider, response, reason] of [
    ['claude', result('invalid', 1), 'failed'], ['claude', result('{"loggedIn":"false"}', 0), 'failed'],
    ['claude', result('{}', 0), 'failed'], ['claude', result('{"loggedIn":true}', 7), 'failed'],
    ['codex', result('Logged in', 3), 'failed'], ['codex', result('No session'), 'failed'],
    ['codex', result('', 2, 'error: unrecognized subcommand'), 'failed'], ['codex', result('', 127), 'failed'],
    ['codex', result('Not logged in', 0), 'failed'], ['codex', result('', null), 'failed'],
    ['codex', result('', null, '', true), 'timeout'],
  ] as const) {
    const status = await probe(provider, response).status;
    expect([provider, response.stdout, status.signIn, status.signInReason]).toEqual([provider, response.stdout, 'unknown', reason]);
  }
});

test('login is unknown without a status command', async () => {
  const agy = probe('agy');
  expect(await agy.status).toMatchObject({ signIn: 'unknown', signInReason: 'no-status-command', canSignIn: true });
  expect(agy.run.mock.calls).toEqual([['fake', ['prefix', '--version'], 5000, undefined]]);
});

test('detectCli forwards the abort signal to every probe', async () => {
  const signal = new AbortController().signal;
  const run = vi.fn(async () => result('Logged in'));
  await detectCli('codex', { command: ['fake'], run, signal });
  expect(run.mock.calls.map(call => (call as unknown[])[3])).toEqual([signal, signal]);
});

test('detectAll aborts the probes and rejects at the overall deadline', async () => {
  vi.useFakeTimers();
  const signals: AbortSignal[] = [];
  const run = vi.fn((_file: string, _args: string[], _timeout: number, signal?: AbortSignal) => {
    signals.push(signal!);
    return new Promise<ReturnType<typeof result>>(() => {}); // never settles
  });
  const pending = detectAll([{ provider: 'claude', command: ['fake'] }], { run, deadlineMs: 1000 });
  const outcome = pending.then(() => 'resolved', () => 'rejected');
  await vi.advanceTimersByTimeAsync(1000);
  expect(await outcome).toBe('rejected');
  expect(signals.length).toBe(2);
  expect(signals.every(signal => signal.aborted)).toBe(true);
});

test('detectAll follows an external abort', async () => {
  const controller = new AbortController();
  let seen: AbortSignal | undefined;
  const run = vi.fn(async (_file: string, _args: string[], _timeout: number, signal?: AbortSignal) => { seen = signal; return result('1.0.0'); });
  await detectAll([{ provider: 'agy', command: ['fake'] }], { run, signal: controller.signal });
  controller.abort();
  expect(seen?.aborted).toBe(true);
});

interface FakeChild extends EventEmitter { pid?: number; stdout: PassThrough; stderr: PassThrough }
function fakeSpawn(leader: number | null = 1234) {
  const pid = leader ?? undefined;
  const children: FakeChild[] = [];
  const spawn = vi.fn((_file: string, _args: string[], _opts: object) => {
    const child = Object.assign(new EventEmitter(), { pid, stdout: new PassThrough(), stderr: new PassThrough() }) as FakeChild;
    children.push(child);
    return child;
  });
  const killTree = vi.fn(async (_pid: number, _leaderLive?: boolean) => {});
  return { children, killTree, run: createProbeRunner({ spawn: spawn as never, killTree, exitGraceMs: 200 }), spawn };
}

test('probe timeout is a hard limit even when a grandchild holds the pipes', async () => {
  vi.useFakeTimers();
  const fake = fakeSpawn();
  const pending = fake.run('fake', ['--version'], 5000);
  fake.children[0].stdout.write('partial');
  await vi.advanceTimersByTimeAsync(5000);
  expect(await pending).toEqual({ code: null, stdout: '', stderr: '', timedOut: true });
  expect(fake.killTree).toHaveBeenCalledWith(1234, true);
  expect(fake.children[0].stdout.destroyed && fake.children[0].stderr.destroyed).toBe(true);
  expect(fake.spawn.mock.calls[0][2]).toMatchObject({ shell: false, windowsHide: true });
});

test('output over the cap is failed, not a timeout', async () => {
  const fake = fakeSpawn();
  const pending = fake.run('fake', ['--version'], 5000);
  fake.children[0].stdout.write(Buffer.alloc(40 * 1024, 97));
  fake.children[0].stderr.write(Buffer.alloc(40 * 1024, 97));
  expect(await pending).toEqual({ code: null, stdout: '', stderr: '', timedOut: false });
  expect(fake.killTree).toHaveBeenCalledWith(1234, true);
});

test('an exited child with held pipes settles after a grace period with its exit code', async () => {
  vi.useFakeTimers();
  const fake = fakeSpawn();
  const pending = fake.run('fake', ['login', 'status'], 5000);
  fake.children[0].stderr.write('Logged in');
  await vi.advanceTimersByTimeAsync(0);
  fake.children[0].emit('exit', 0, null);
  await vi.advanceTimersByTimeAsync(200);
  expect(await pending).toEqual({ code: 0, stdout: '', stderr: 'Logged in', timedOut: false });
  expect(fake.killTree).toHaveBeenCalledWith(1234, false);
});

test('close settles with the collected output and the exit code', async () => {
  const fake = fakeSpawn();
  const pending = fake.run('fake', ['--version'], 5000);
  fake.children[0].stdout.end('9.9.9 (Claude Code)');
  fake.children[0].stderr.end();
  await new Promise(resolve => setImmediate(resolve));
  fake.children[0].emit('exit', 3, null);
  fake.children[0].emit('close', 3, null);
  expect(await pending).toEqual({ code: 3, stdout: '9.9.9 (Claude Code)', stderr: '', timedOut: false });
  expect(fake.killTree).not.toHaveBeenCalled();
});

test('spawn errors, signals and aborts are failed probes', async () => {
  const errored = fakeSpawn(null);
  const first = errored.run('missing', [], 5000);
  errored.children[0].emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
  expect(await first).toEqual({ code: null, stdout: '', stderr: '', timedOut: false });
  expect(errored.killTree).not.toHaveBeenCalled();

  const signalled = fakeSpawn();
  const second = signalled.run('fake', [], 5000);
  signalled.children[0].emit('close', null, 'SIGTERM');
  expect((await second).code).toBeNull();

  const aborted = fakeSpawn();
  const controller = new AbortController();
  const third = aborted.run('fake', [], 5000, controller.signal);
  controller.abort();
  expect(await third).toEqual({ code: null, stdout: '', stderr: '', timedOut: false });
  expect(aborted.killTree).toHaveBeenCalledWith(1234, true);

  const early = fakeSpawn();
  const done = new AbortController();
  done.abort();
  expect(await early.run('fake', [], 5000, done.signal)).toMatchObject({ code: null, timedOut: false });
  expect(early.spawn).not.toHaveBeenCalled();
});
