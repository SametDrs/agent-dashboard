import * as childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { win32 } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, expect, test, vi } from 'vitest';
import { classifyExternalLiveness, EXTERNAL_FRESH_MS, hasForeignSessionProcess } from '../src/sessions/external';

test('liveness classifies Claude PID and freshness and marks idle Codex and agy uncertain', () => {
  const now = 1_000_000;
  const old = now - EXTERNAL_FRESH_MS;
  expect(classifyExternalLiveness({ provider: 'claude', now, mtime: old, livePid: true })).toBe('live');
  expect(classifyExternalLiveness({ provider: 'claude', now, mtime: old, livePid: false })).toBe('stopped');
  expect(classifyExternalLiveness({ provider: 'claude', now, mtime: old + 1 })).toBe('uncertain');
  expect(classifyExternalLiveness({ provider: 'codex', now, mtime: old, finished: 'done', openToolCall: false })).toBe('uncertain');
  expect(classifyExternalLiveness({ provider: 'agy', now, mtime: now - 10_000 })).toBe('live');
  expect(classifyExternalLiveness({ provider: 'codex', now, mtime: old, openToolCall: true })).toBe('live');
  expect(classifyExternalLiveness({ provider: 'agy', now, mtime: now - 600_000, openToolCall: true })).toBe('uncertain');
  expect(classifyExternalLiveness({ provider: 'claude', now, mtime: old, foreignProcess: true })).toBe('live');
});

test('foreign process matching excludes own processes and checks a whole native id', async () => {
  const nativeId = 'fixture-native-id';
  const listProcesses = vi.fn(async () => [
    { pid: process.pid, cmd: 'cli ' + nativeId }, { pid: Number.MAX_SAFE_INTEGER, cmd: 'cli --resume=' + nativeId },
    { pid: Number.MAX_SAFE_INTEGER - 1, cmd: 'cli ' + nativeId + '-extra' },
  ]);
  expect(await hasForeignSessionProcess(nativeId, { listProcesses })).toBe(true);
  expect(await hasForeignSessionProcess(nativeId, { listProcesses, excludePids: new Set([Number.MAX_SAFE_INTEGER]) })).toBe(false);
  expect(await hasForeignSessionProcess('short', { listProcesses })).toBeNull();
  expect(listProcesses).toHaveBeenCalledTimes(2);
});

test('a process listing rejection or timeout is unknown', async () => {
  expect(await hasForeignSessionProcess('fixture-native-id', { listProcesses: async () => { throw new Error('fixture'); } })).toBeNull();
  expect(await hasForeignSessionProcess('fixture-native-id', { timeoutMs: 5, listProcesses: () => new Promise(() => {}) })).toBeNull();
});

test('unreadable non-provider process command lines are skipped', async () => {
  const listProcesses = async () => [
    { pid: 9001, name: 'Registry', cmd: null },
    { pid: 9002, name: 'csrss.exe', cmd: '' },
    { pid: 9003, name: 'node-helper.exe', cmd: ' ' },
  ];
  expect(await hasForeignSessionProcess('fixture-native-id', { listProcesses })).toBe(false);
});

test.each(['Claude', 'NODE.EXE', 'codex.cmd', 'Agy.exe'])('an unreadable %s command line is unknown', async name => {
  const listProcesses = async () => [{ pid: 9001, name, cmd: null }];
  expect(await hasForeignSessionProcess('fixture-native-id', { listProcesses })).toBeNull();
});

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: vi.fn(),
  execFile: vi.fn((_file, _args, _opts, callback) => callback(new Error('fixture listing unavailable'))),
}));

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
function setPlatform(platform: NodeJS.Platform) {
  Object.defineProperty(process, 'platform', { ...originalPlatform, value: platform });
}

class ListingChild extends EventEmitter {
  stdout = new PassThrough();
  kill = vi.fn();
  close(output: string | Buffer, code = 0) {
    this.stdout.end(output);
    this.emit('close', code);
  }
}

function fixtureListing(output: string | Buffer, code = 0) {
  const child = new ListingChild();
  vi.mocked(childProcess.spawn).mockImplementationOnce(() => {
    queueMicrotask(() => child.close(output, code));
    return child as unknown as ReturnType<typeof childProcess.spawn>;
  });
  return child;
}

afterEach(() => {
  Object.defineProperty(process, 'platform', originalPlatform);
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

test('wide POSIX process listings exclude the app process tree including closing wrappers', async () => {
  setPlatform('darwin');
  const id = 'fixture-native-id';
  const cmd = '/opt/fixture/' + 'long-prefix/'.repeat(10) + 'cli --resume ' + id;
  const owned = '\n9002 9001 ' + cmd + '\n9001 ' + process.pid + ' wrapper\n';
  fixtureListing(owned);
  expect(await hasForeignSessionProcess(id)).toBe(false);
  expect(childProcess.spawn).toHaveBeenCalledWith('ps', ['-ww', '-eo', 'pid=,ppid=,args='],
    expect.objectContaining({ shell: false }));
  fixtureListing(owned + '9003 1 ' + cmd + '\n');
  expect(await hasForeignSessionProcess(id)).toBe(true);
});

test.each([['linux', '[node]'], ['darwin', '(claude)']] as const)(
  '%s treats a provider name reported in place of process arguments as unknown', async (platform, provider) => {
    setPlatform(platform);
    const id = 'fixture-native-id';
    fixtureListing('9001 1 [kworker]\n');
    expect(await hasForeignSessionProcess(id)).toBe(false);
    fixtureListing(`9001 1 [kworker]\n9002 1 ${provider}\n`);
    expect(await hasForeignSessionProcess(id)).toBeNull();
  },
);

test('Windows uses only absolute, non-interactive PowerShell for process listings', async () => {
  setPlatform('win32');
  vi.stubEnv('SystemRoot', 'C:/fixture/Windows');
  const id = 'fixture-native-id';
  const rows = [{ ProcessId: 9003, ParentProcessId: 1, Name: 'claude.exe', CommandLine: 'cli --model a,b --resume ' + id }];
  fixtureListing(Buffer.from('\ufeff' + JSON.stringify(rows), 'utf16le'));
  expect(await hasForeignSessionProcess(id)).toBe(true);
  expect(childProcess.spawn).toHaveBeenCalledExactlyOnceWith(
    win32.join('C:/fixture/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', expect.stringMatching(/Get-CimInstance Win32_Process.*\bName\b/)],
    expect.objectContaining({ shell: false }),
  );
  fixtureListing('', 1);
  expect(await hasForeignSessionProcess(id)).toBeNull();
  expect(childProcess.spawn).toHaveBeenCalledTimes(2);
  expect(childProcess.execFile).not.toHaveBeenCalled();
});

test('Windows process names distinguish unreadable system and provider command lines', async () => {
  setPlatform('win32');
  vi.stubEnv('SystemRoot', 'C:/fixture/Windows');
  const id = 'fixture-native-id';
  const system = { ProcessId: 9003, ParentProcessId: 1, Name: 'services.exe', CommandLine: null };
  fixtureListing(JSON.stringify(system));
  expect(await hasForeignSessionProcess(id)).toBe(false);
  fixtureListing(JSON.stringify([system, { ...system, ProcessId: 9004, Name: 'Node.EXE', CommandLine: ' ' }]));
  expect(await hasForeignSessionProcess(id)).toBeNull();
});

test('missing Windows SystemRoot leaves process state unknown without spawning', async () => {
  setPlatform('win32');
  vi.stubEnv('SystemRoot', undefined);
  expect(await hasForeignSessionProcess('fixture-native-id')).toBeNull();
  expect(childProcess.spawn).not.toHaveBeenCalled();
  expect(childProcess.execFile).not.toHaveBeenCalled();
});

test.each(['ENOENT', 'EACCES'])('a process listing spawn error (%s) settles before close', async code => {
  setPlatform('linux');
  const child = new ListingChild();
  vi.mocked(childProcess.spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof childProcess.spawn>);
  const settled = vi.fn();
  const pending = hasForeignSessionProcess('fixture-native-id').then(settled);
  try {
    child.emit('error', Object.assign(new Error('fixture spawn failure'), { code }));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(settled).toHaveBeenCalledExactlyOnceWith(null);
    expect(child.kill).not.toHaveBeenCalled();
  } finally {
    child.close('');
    await pending;
  }
});

test('the overall process listing deadline settles even if the child does not close', async () => {
  setPlatform('linux');
  vi.useFakeTimers();
  const child = new ListingChild();
  vi.mocked(childProcess.spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof childProcess.spawn>);
  const settled = vi.fn();
  const pending = hasForeignSessionProcess('fixture-native-id', { timeoutMs: 25 }).then(settled);
  try {
    await vi.advanceTimersByTimeAsync(24);
    expect(settled).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(settled).toHaveBeenCalledExactlyOnceWith(null);
  } finally {
    child.close('');
    vi.useRealTimers();
    await pending;
  }
});

test('aborting a process listing kills the child and settles before its close event', async () => {
  setPlatform('linux');
  const child = new ListingChild();
  vi.mocked(childProcess.spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof childProcess.spawn>);
  const abort = new AbortController();
  const settled = vi.fn();
  const options = { signal: abort.signal };
  const pending = hasForeignSessionProcess('fixture-native-id', options).then(settled);
  try {
    abort.abort();
    expect(child.kill).toHaveBeenCalledTimes(1);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(settled).toHaveBeenCalledExactlyOnceWith(null);
  } finally {
    child.close('');
    await pending;
  }
  expect(settled).toHaveBeenCalledExactlyOnceWith(null);
});
