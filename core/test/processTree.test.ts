import { execFile } from 'node:child_process';
import { expect, test, vi } from 'vitest';
import { killPidTree } from '../src/providers/processTree';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));

test.skipIf(process.platform !== 'win32')('propagates taskkill errors including timeout', async () => {
  for (const message of ['access denied', 'timeout']) {
    vi.mocked(execFile).mockImplementationOnce((...args: unknown[]) => {
      (args.at(-1) as (error: Error) => void)(new Error(message));
      return {} as ReturnType<typeof execFile>;
    });
    await expect(killPidTree(123)).rejects.toThrow(message);
  }
});

test('POSIX group lookup never signals an exited leader or hides permission errors', async () => {
  const kill = vi.fn().mockImplementationOnce(() => { throw Object.assign(new Error(), { code: 'ESRCH' }); })
    .mockImplementationOnce(() => { throw Object.assign(new Error('permission denied'), { code: 'EPERM' }); });
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' }, kill: { value: kill } }));
  try {
    await killPidTree(123, false);
    await expect(killPidTree(123)).rejects.toThrow('permission denied');
    expect(kill.mock.calls).toEqual([[-123, 'SIGKILL'], [-123, 'SIGKILL']]);
  } finally { vi.unstubAllGlobals(); }
});
