import { expect, test, vi } from 'vitest';
import { binarySearchPath } from '../src/providers/resolveBinary';
import { expandWindowsVars, parseRegPath, readRegistryPath, refreshSearchEnv, registryPathRefresh } from '../src/onboarding/searchPath';

test('expands %VARS% case-insensitively and rejects unknown ones', () => {
  const env = { UserProfile: 'C:\\Users\\sample', SystemRoot: 'C:\\Windows' };
  expect(expandWindowsVars('%USERPROFILE%\\bin', env)).toBe('C:\\Users\\sample\\bin');
  expect(expandWindowsVars('%systemroot%\\System32;%SystemRoot%', env)).toBe('C:\\Windows\\System32;C:\\Windows');
  expect(expandWindowsVars('%MISSING%\\bin', env)).toBeNull();
  expect(expandWindowsVars('C:\\plain', env)).toBe('C:\\plain');
});

test('parses the Path value from reg query output', () => {
  const out = '\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    C:\\a;%USERPROFILE%\\b\r\n\r\n';
  expect(parseRegPath(out)).toBe('C:\\a;%USERPROFILE%\\b');
  expect(parseRegPath('\r\nHKEY_LOCAL_MACHINE\\x\r\n    Path    REG_SZ    C:\\c\r\n')).toBe('C:\\c');
  expect(parseRegPath('ERROR: The system was unable to find the specified registry key or value.')).toBeNull();
});

test('registry PATH entries are merged after the process PATH, absolute and deduplicated', async () => {
  const env = { Path: 'C:\\Old;C:\\Shared', USERPROFILE: 'C:\\Users\\sample', OTHER: 'x' };
  const read = vi.fn(async () => ['C:\\System;c:\\shared', '%USERPROFILE%\\.local\\bin;relative\\dir;%NOPE%\\x;"C:\\Quoted"']);
  const merged = await refreshSearchEnv(env, read, undefined, 'win32');
  expect(binarySearchPath(merged, 'win32')).toEqual(['C:\\Old;C:\\Shared;C:\\System;C:\\Users\\sample\\.local\\bin;C:\\Quoted']);
  expect(merged.OTHER).toBe('x');
  expect(env.Path).toBe('C:\\Old;C:\\Shared');
});

test('a failing registry reader leaves the environment unchanged', async () => {
  const env = { PATH: 'C:\\Old' };
  expect(await refreshSearchEnv(env, async () => { throw new Error('denied'); }, undefined, 'win32')).toBe(env);
  expect(await refreshSearchEnv(env, async () => [], undefined, 'win32')).toBe(env);
});

test('readRegistryPath queries both keys with an absolute reg.exe, no shell and a timeout', async () => {
  const exec = vi.fn((_file: string, args: string[], _opts: object, cb: (error: Error | null, stdout: string) => void) => {
    if (args[1].startsWith('HKCU')) cb(null, '\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %USERPROFILE%\\bin\r\n');
    else cb(new Error('exit 1'), '');
  });
  const signal = new AbortController().signal;
  expect(await readRegistryPath({ SystemRoot: 'C:\\Windows' }, signal, 'win32', exec)).toEqual(['%USERPROFILE%\\bin']);
  expect(exec.mock.calls.map(call => call[0])).toEqual(['C:\\Windows\\System32\\reg.exe', 'C:\\Windows\\System32\\reg.exe']);
  expect(exec.mock.calls.map(call => call[1])).toEqual([
    ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment', '/v', 'Path'],
    ['query', 'HKCU\\Environment', '/v', 'Path'],
  ]);
  expect(exec.mock.calls[0][2]).toMatchObject({ shell: false, windowsHide: true, timeout: 3000, signal });
});

test('readRegistryPath reads nothing off Windows or without an absolute SystemRoot', async () => {
  const exec = vi.fn();
  expect(await readRegistryPath({ SystemRoot: 'C:\\Windows' }, undefined, 'linux', exec)).toEqual([]);
  expect(await readRegistryPath({ SystemRoot: 'Windows' }, undefined, 'win32', exec)).toEqual([]);
  expect(await readRegistryPath({}, undefined, 'win32', exec)).toEqual([]);
  expect(exec).not.toHaveBeenCalled();
});

test('E2E mode disables the registry PATH refresh', () => {
  expect(registryPathRefresh({ AD_E2E: '1' })).toBe(false);
  expect(registryPathRefresh({})).toBe(true);
  expect(registryPathRefresh({ AD_E2E: '0' })).toBe(true);
});
