import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, test, vi } from 'vitest';
import { loadPty, resetPtyForTest } from '../src/terminal/pty';

afterEach(() => { resetPtyForTest(); vi.restoreAllMocks(); });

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
