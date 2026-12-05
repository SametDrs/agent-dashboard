import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, test, vi } from 'vitest';
import { redactClaudeStatus } from '../scripts/cliSetupRedaction';
import { loadPty, resetPtyForTest, type PtyProcess } from '../src/terminal/pty';
import { collectPtyEcho } from './helpers/ptyEchoResult';

afterEach(() => { resetPtyForTest(); vi.restoreAllMocks(); vi.useRealTimers(); });

test('Claude status redaction drops nested account fields', () => {
  const fixture = {
    loggedIn: true,
    authMethod: 'claude.ai',
    apiProvider: 'firstParty',
    organization: { name: 'Example Org', id: 'example-org' },
    plans: [{ name: 'Example Plan' }],
    email: 'person@example.test',
  };
  expect(JSON.parse(redactClaudeStatus(JSON.stringify(fixture), '', ''))).toEqual({
    loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty',
  });
});

test('Claude status redaction drops invalid payloads and nested values in allowed fields', () => {
  expect(redactClaudeStatus('{ malformed account output', '', '')).toBe('');
  expect(redactClaudeStatus('[{"loggedIn":true}]', '', '')).toBe('');
  expect(JSON.parse(redactClaudeStatus('{"loggedIn":false,"authMethod":{"name":"Example Org"},"apiProvider":["Example Plan"]}', '', '')))
    .toEqual({ loggedIn: false });
});

function fakePty() {
  let emitData!: Parameters<PtyProcess['onData']>[0];
  let emitExit!: Parameters<PtyProcess['onExit']>[0];
  const pty: PtyProcess = {
    pid: 1,
    onData(cb) { emitData = cb; return { dispose() {} }; },
    onExit(cb) { emitExit = cb; return { dispose() {} }; },
    write() {}, resize() {}, pause() {}, resume() {}, kill: vi.fn(),
  };
  return { pty, data: (data: string) => emitData(data), exit: () => emitExit({ exitCode: 0 }) };
}

test('PTY echo collects a split marker arriving after exit', async () => {
  vi.useFakeTimers();
  const { pty, data, exit } = fakePty();
  const result = collectPtyEcho(() => pty, 'ad-pty-ok');
  data('ad-pty-');
  exit();
  await vi.advanceTimersByTimeAsync(50);
  expect(pty.kill).not.toHaveBeenCalled();
  data('ok\r\n');
  expect(await result).toEqual({ out: 'ad-pty-ok\r\n', exitCode: 0 });
  expect(pty.kill).toHaveBeenCalledTimes(1);
});

test('PTY echo returns partial output if the marker is missing after the exit grace period', async () => {
  vi.useFakeTimers();
  const { pty, data, exit } = fakePty();
  const result = collectPtyEcho(() => pty, 'ad-pty-ok');
  exit();
  data('partial');
  await vi.advanceTimersByTimeAsync(150);
  expect(await result).toEqual({ out: 'partial', exitCode: 0 });
  expect(pty.kill).toHaveBeenCalledTimes(1);
});

test('PTY echo kills the PTY on deadline', async () => {
  vi.useFakeTimers();
  const { pty } = fakePty();
  const result = collectPtyEcho(() => pty, 'ad-pty-ok');
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await result).toEqual({ error: 'timeout' });
  expect(pty.kill).toHaveBeenCalledTimes(1);
});

test('PTY echo reports a synchronous spawn error', async () => {
  expect(await collectPtyEcho(() => { throw new Error('synthetic spawn failure'); }, 'ad-pty-ok'))
    .toEqual({ error: 'spawn failed' });
});

test('loadPty returns null when the module throws', () => {
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(loadPty(() => { throw new Error('no binary'); })).toBeNull();
  expect(err).toHaveBeenCalledTimes(1);
});

test('loadPty returns null when spawn is missing', () => {
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(loadPty(() => ({}))).toBeNull();
  expect(err).toHaveBeenCalledTimes(1);
});

test.skipIf(process.platform !== 'win32')('ConPTY release uses its native handle without looking up a PID', () => {
  const agent = { _pty: 17, _ptyNative: { kill: vi.fn() }, _conoutSocketWorker: { dispose: vi.fn() } };
  const raw = { _agent: agent, kill: vi.fn() };
  const spawn = loadPty(() => ({ spawn: () => raw }))!;
  const pty = spawn('x.exe', [], { cwd: '.', env: {}, cols: 80, rows: 24, name: 'xterm-256color' });
  pty.release!();
  expect(agent._ptyNative.kill).toHaveBeenCalledWith(17, false);
  expect(agent._conoutSocketWorker.dispose).toHaveBeenCalledOnce();
  expect(raw.kill).not.toHaveBeenCalled();
});

test.skipIf(process.platform !== 'win32')('ConPTY release falls back when native handle disposal is unavailable', () => {
  const raw = { _agent: { _pty: 17 }, kill: vi.fn() };
  const spawn = loadPty(() => ({ spawn: () => raw }))!;
  const pty = spawn('x.exe', [], { cwd: '.', env: {}, cols: 80, rows: 24, name: 'xterm-256color' });
  pty.release!();
  expect(raw.kill).toHaveBeenCalledOnce();
});

test('loadPty loads once and caches', () => {
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  const calls: unknown[] = [];
  const fakeSpawn = (file: string, args: string[], opts: unknown) => {
    calls.push([file, args, opts]);
    return { pid: 1, onData: () => ({ dispose() {} }), onExit: () => ({ dispose() {} }), write() {}, resize() {}, kill() {} };
  };
  const load = vi.fn(() => ({ spawn: fakeSpawn }));
  const a = loadPty(load);
  const b = loadPty(load);
  expect(a).not.toBeNull();
  expect(a).toBe(b);
  expect(load).toHaveBeenCalledTimes(1);
  a!('x.exe', ['-a'], { cwd: '/work', env: {}, cols: 80, rows: 24, name: 'xterm-256color' });
  const opts = (calls[0] as [string, string[], Record<string, unknown>])[2];
  expect(opts).toMatchObject({ cwd: '/work', cols: 80, rows: 24, name: 'xterm-256color' });
  if (process.platform === 'win32') expect(opts['useConpty']).toBe(true);
  // a failed load is cached too: one error, no retry
  resetPtyForTest();
  const bad = vi.fn(() => { throw new Error('x'); });
  expect(loadPty(bad)).toBeNull();
  expect(loadPty(bad)).toBeNull();
  expect(bad).toHaveBeenCalledTimes(1);
  expect(err).toHaveBeenCalledTimes(1);
});

test.skipIf(process.platform !== 'win32')('real pty echoes a line', async () => {
  const comspec = process.env['ComSpec'];
  expect(comspec && path.isAbsolute(comspec) && existsSync(comspec)).toBe(true);
  const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  const helper = path.resolve(__dirname, 'helpers/ptyEcho.ts');
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile(process.execPath, ['--import', tsxLoader, helper], { timeout: 20_000, killSignal: 'SIGKILL', windowsHide: true },
      (error, out) => (error ? reject(new Error(`${error.message}\n${out}`)) : resolve(out)));
    child.stdin?.end();
  });
  const line = stdout.trim().split(/\r?\n/).pop() ?? '';
  const result = JSON.parse(line) as { out?: string; exitCode?: number; error?: string };
  expect(result.error).toBeUndefined();
  expect(result.out).toContain('ad-pty-ok');
  expect(result.exitCode).toBe(0);
}, 30_000);

test('the build keeps node-pty external', () => {
  const root = path.resolve(__dirname, '../..');
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
  // electron-vite externalizes runtime dependencies; a devDependency would be bundled with its native loader.
  expect(pkg.dependencies?.['node-pty']).toMatch(/^\d+\.\d+\.\d+$/);
  const bundle = path.join(root, 'out', 'main', 'core.js');
  if (!existsSync(bundle)) return; // checked after `npm run build`
  const code = readFileSync(bundle, 'utf8');
  expect(code).toMatch(/\(\s*["']node-pty["']\s*\)/);
  expect(code).not.toContain('WindowsPtyAgent');
});
