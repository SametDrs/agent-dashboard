import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { installBridge, isStatuslineSnapshot, runUnbridge, uninstallBridge } from '../src/bridge/statusline';

const raw = '$raw = [Console]::In.ReadToEnd()';
const parse = '$j = $raw | ConvertFrom-Json';
const start = '# >>> agent-dashboard (otomatik eklendi, dashboard kapanınca silinir)';
const end = '# <<< agent-dashboard';
const original = Buffer.from(['\uFEFF# örnek', '', '# three', '# four', raw, parse, ''].join('\r\n'));
let dir: string, ps1: string, outDir: string, backup: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-'));
  ps1 = path.join(dir, 'statusline.ps1');
  outDir = path.join(dir, "dashboard's [output]");
  backup = path.join(dir, 'data', 'statusline.ps1.bak');
  await fs.writeFile(ps1, original);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); // Windows ENOTEMPTY under load
});

const install = () => installBridge(ps1, outDir, backup);
const uninstall = () => uninstallBridge(ps1, backup);

test('install inserts one block immediately after stdin, keeping BOM, CRLF and original backup', async () => {
  await install();
  const script = await fs.readFile(ps1, 'utf8');
  expect(script.split(start)).toHaveLength(2);
  expect(script).toContain(raw + '\r\n' + start + '\r\n');
  expect(script).toContain(end + '\r\n' + parse);
  expect(script.startsWith('\uFEFF')).toBe(true);
  expect(script).not.toMatch(/(?<!\r)\n/);
  expect(await fs.readFile(backup)).toEqual(original);
});

test('restart after install leaves the single block and good backup untouched', async () => {
  await expect(install()).resolves.toEqual({ installed: true, owner: true });
  const installed = await fs.readFile(ps1);
  const rename = vi.spyOn(fs, 'rename');
  await expect(install()).resolves.toEqual({ installed: false, owner: true });
  expect(rename).not.toHaveBeenCalled();
  expect(await fs.readFile(ps1)).toEqual(installed);
  expect(await fs.readFile(backup)).toEqual(original);
  expect(await uninstall()).toBe('restored');
  expect(await fs.readFile(ps1)).toEqual(original);
});

test.each([raw, raw + '\n' + parse, '\uFEFF' + raw + '\r\n'])(
  'without a backup, reinstall and uninstall preserve original bytes (%#)', async (clean) => {
    await fs.writeFile(ps1, clean);
    await install();
    if (!clean.includes('\r')) expect(await fs.readFile(ps1, 'utf8')).not.toContain('\r');
    const missingBackup = path.join(dir, 'missing.bak');
    await installBridge(ps1, outDir, missingBackup);
    await expect(fs.stat(missingBackup)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await uninstallBridge(ps1, missingBackup)).toBe('removed-block');
    expect(await fs.readFile(ps1)).toEqual(Buffer.from(clean));
  },
);

test('uninstall retains edits on either side of the block and keeps the original backup', async () => {
  await install();
  const edit = (s: string) => s.replace('örnek', 'değişti').replace(parse, parse + '\r\n# new line');
  await fs.writeFile(ps1, edit(await fs.readFile(ps1, 'utf8')));
  expect(await uninstall()).toBe('removed-block');
  expect(await fs.readFile(ps1)).toEqual(Buffer.from(edit(original.toString())));
  expect(await fs.readFile(backup)).toEqual(original);
});

test('uninstall on a clean file with an older backup returns absent without writing', async () => {
  await fs.mkdir(path.dirname(backup));
  await fs.writeFile(backup, 'stale');
  const rename = vi.spyOn(fs, 'rename');
  expect(await uninstall()).toBe('absent');
  expect(rename).not.toHaveBeenCalled();
  expect(await fs.readFile(ps1)).toEqual(original);
  expect(await fs.readFile(backup, 'utf8')).toBe('stale');
});

test.each(['install', 'uninstall'] as const)('%s publishes a complete sibling temp by rename and survives failure', async (op) => {
  if (op === 'uninstall') await install();
  const before = await fs.readFile(ps1);
  const rename = fs.rename.bind(fs);
  let staged: string | undefined;
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (to !== ps1) return rename(from, to);
    expect(path.dirname(String(from))).toBe(dir);
    expect(from).not.toBe(to);
    expect(await fs.readFile(ps1)).toEqual(before);
    staged = await fs.readFile(from, 'utf8');
    throw new Error('interrupted before rename');
  });
  await expect(op === 'install' ? install() : uninstall()).rejects.toThrow('interrupted before rename');
  if (op === 'install') expect(staged).toContain(end + '\r\n' + parse);
  else expect(staged).toBe(original.toString());
  expect(await fs.readFile(ps1)).toEqual(before);
  expect(await fs.readFile(backup)).toEqual(original);
});

test('missing stdin assignment does not change script or existing backup', async () => {
  await fs.mkdir(path.dirname(backup));
  await fs.writeFile(backup, original);
  const clean = Buffer.from('# ' + raw + '\r\n' + parse);
  await fs.writeFile(ps1, clean);
  await expect(install()).rejects.toThrow(/\$raw/);
  expect(await fs.readFile(ps1)).toEqual(clean);
  expect(await fs.readFile(backup)).toEqual(original);
});

test('restart with an already bridged file is a no-op even if the assignment was rewritten', async () => {
  await install();
  const edited = (await fs.readFile(ps1, 'utf8')).replace(raw, '# removed');
  await fs.writeFile(ps1, edited);
  const rename = vi.spyOn(fs, 'rename');
  await expect(install()).resolves.toEqual({ installed: false, owner: true });
  expect(rename).not.toHaveBeenCalled();
  expect(await fs.readFile(ps1, 'utf8')).toBe(edited);
  expect(await fs.readFile(backup)).toEqual(original);
});

test('failed backup publication leaves both previous files intact and install can retry', async () => {
  await fs.mkdir(path.dirname(backup));
  await fs.writeFile(backup, 'older backup');
  vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('backup unavailable'));
  await expect(install()).rejects.toThrow('backup unavailable');
  expect(await fs.readFile(ps1)).toEqual(original);
  expect(await fs.readFile(backup, 'utf8')).toBe('older backup');
  await install();
  expect(await fs.readFile(backup)).toEqual(original);
  expect(await uninstall()).toBe('restored');
});

test('an incomplete marker pair cannot replace the backup or remove user code', async () => {
  await install();
  const damaged = (await fs.readFile(ps1, 'utf8')).replace(end, '# missing end');
  await fs.writeFile(ps1, damaged);
  await expect(install()).rejects.toThrow(/marker/i);
  await expect(uninstall()).rejects.toThrow(/marker/i);
  expect(await fs.readFile(ps1, 'utf8')).toBe(damaged);
  expect(await fs.readFile(backup)).toEqual(original);
});

test.runIf(process.platform === 'win32')('PowerShell publishes and replaces JSON in a quoted path and stays silent on failure', async () => {
  // A handle with write sharing but no delete sharing rejects replacement, while permitting direct writes.
  const target = path.join(outDir, 'fixture.json');
  const script = [
    '\uFEFFparam([string]$holdOpen, [string]$probe)',
    'if ($holdOpen) { $held = [IO.File]::Open($holdOpen, "Open", "Read", "ReadWrite") }',
    'if ($probe) {',
    '  function Move-Item($LiteralPath, $Destination, [switch]$Force) {',
    '    if ($Force -and $LiteralPath -ne $Destination -and ([IO.Path]::GetDirectoryName($LiteralPath) -eq [IO.Path]::GetDirectoryName($Destination))) {',
    '      [IO.File]::WriteAllText($probe, [IO.File]::ReadAllText($LiteralPath))',
    '    }',
    '    throw "interrupted before first publication"',
    '  }',
    '}',
    raw, '[Console]::Write("statusline")',
    'if ($held) { $held.Dispose() }',
  ].join('\r\n');
  await fs.writeFile(ps1, script);
  await install();
  function tick(input: string, ...args: string[]) {
    const proc = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1, ...args],
      { cwd: dir, input, encoding: 'utf8', timeout: 10000, windowsHide: true });
    expect(proc.error).toBeUndefined();
    expect(proc.stderr).toBe('');
    expect(proc.status).toBe(0);
    expect(proc.stdout).toBe('statusline');
  }
  const first = '{"session_id":"fixture","value":1}';
  const next = '{"session_id":"fixture","value":2}';
  const probe = path.join(dir, 'staged.txt');
  tick(first, '-probe', probe);
  expect(await fs.readFile(probe, 'utf8')).toBe(first);
  expect(await fs.readdir(outDir)).toEqual([]);
  tick(first);
  expect(await fs.readFile(target, 'utf8')).toBe(first);
  tick(next, target);
  expect(await fs.readFile(target, 'utf8')).toBe(first);
  tick(next);
  tick('{invalid');
  tick('{"session_id":"../escaped"}');
  expect(await fs.readFile(target, 'utf8')).toBe(next);
  expect(await fs.readdir(outDir)).toEqual(['fixture.json']);
  await expect(fs.stat(path.join(dir, 'escaped.json'))).rejects.toMatchObject({ code: 'ENOENT' });
}, 60000);

// ---- review findings ----

const lock = () => backup + '.lock';
const errno = (code: string) => Object.assign(new Error(`${code}: file in use`), { code });
const tempsIn = async (d: string) => (await fs.readdir(d)).filter(n => n.endsWith('.tmp'));

/** Fails renames onto ps1 with `code` `failures` times (Infinity = always), then delegates. */
function failRenames(code: string, failures: number) {
  const rename = fs.rename.bind(fs);
  let calls = 0;
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (to !== ps1) return rename(from, to);
    calls++;
    if (calls <= failures) throw errno(code);
    return rename(from, to);
  });
  return { calls: () => calls };
}

test.each(['EPERM', 'EBUSY', 'EACCES'])('install and uninstall retry a %s rename until it succeeds', async (code) => {
  let fail = failRenames(code, 3);
  await expect(install()).resolves.toEqual({ installed: true, owner: true });
  expect(fail.calls()).toBe(4);
  expect(await fs.readFile(ps1, 'utf8')).toContain(start);
  vi.restoreAllMocks();
  fail = failRenames(code, 2);
  expect(await uninstall()).toBe('restored');
  expect(fail.calls()).toBe(3);
  expect(await fs.readFile(ps1)).toEqual(original);
  expect(await tempsIn(dir)).toEqual([]);
});

test('install gives up after bounded retries, leaving script intact, no temp and no lock', async () => {
  const fail = failRenames('EBUSY', Infinity);
  const began = Date.now();
  await expect(install()).rejects.toMatchObject({ code: 'EBUSY' });
  const elapsed = Date.now() - began;
  expect(elapsed).toBeGreaterThan(2000);
  expect(elapsed).toBeLessThan(6000);
  expect(fail.calls()).toBe(9);
  expect(await fs.readFile(ps1)).toEqual(original);
  expect(await tempsIn(dir)).toEqual([]);
  expect(await tempsIn(path.dirname(backup))).toEqual([]);
  await expect(fs.stat(lock())).rejects.toMatchObject({ code: 'ENOENT' });
}, 10000);

test('a retry re-checks the script and aborts if it changed while waiting', async () => {
  const rename = fs.rename.bind(fs);
  let calls = 0;
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (to !== ps1) return rename(from, to);
    if (++calls === 1) {
      await fs.writeFile(ps1, Buffer.concat([original, Buffer.from('# user edit\r\n')]));
      throw errno('EPERM');
    }
    return rename(from, to);
  });
  await expect(install()).rejects.toThrow(/changed during bridge update/);
  expect(calls).toBe(1);
  expect(await fs.readFile(ps1, 'utf8')).toBe(original.toString() + '# user edit\r\n');
});

test('unbridge reports exhausted retries with exit code 1 and keeps the bridge', async () => {
  await install();
  const bridged = await fs.readFile(ps1);
  failRenames('EPERM', Infinity);
  const result = await runUnbridge(ps1, backup);
  expect(result.code).toBe(1);
  expect(result.message).toMatch(/could not be removed/);
  expect(result.message).toMatch(/npm run unbridge/);
  expect(await fs.readFile(ps1)).toEqual(bridged);
  vi.restoreAllMocks();
  expect(await runUnbridge(ps1, backup)).toEqual({ code: 0, message: expect.stringMatching(/restored byte for byte from the backup/) });
  expect(await fs.readFile(ps1)).toEqual(original);
}, 10000);

test('a marker line with surrounding whitespace is still recognised as the installed block', async () => {
  await install();
  const padded = (await fs.readFile(ps1, 'utf8')).replace(start, start + ' \t').replace(end, '  ' + end + ' ');
  await fs.writeFile(ps1, padded);
  const rename = vi.spyOn(fs, 'rename');
  await expect(install()).resolves.toEqual({ installed: false, owner: true });
  expect(rename).not.toHaveBeenCalled();
  expect(await fs.readFile(ps1, 'utf8')).toBe(padded);
  expect(await fs.readFile(backup)).toEqual(original);
  rename.mockRestore();
  expect(await uninstall()).toBe('restored');
  expect(await fs.readFile(ps1)).toEqual(original);
});

test.each([
  ['an edited start marker', (s: string) => s.replace(start, '# >>> agent-dashboard (edited)')],
  ['an edited end marker', (s: string) => s.replace(end, '#<<< agent-dashboard!')],
  ['a duplicated block', (s: string) => s + '\r\n' + start + '\r\n' + end],
  ['swapped markers', (s: string) => s.replace(start, '@@').replace(end, start).replace('@@', end)],
])('%s fails closed: install and uninstall write nothing', async (_name, damage) => {
  await install();
  const damaged = damage(await fs.readFile(ps1, 'utf8'));
  await fs.writeFile(ps1, damaged);
  const rename = vi.spyOn(fs, 'rename');
  await expect(install()).rejects.toThrow(/marker/i);
  await expect(uninstall()).rejects.toThrow(/marker/i);
  expect(rename).not.toHaveBeenCalled();
  expect(await fs.readFile(ps1, 'utf8')).toBe(damaged);
  expect(await fs.readFile(backup)).toEqual(original);
});

test('a stray marker in an unbridged file creates neither a backup nor a block', async () => {
  const stray = Buffer.from(original.toString() + '  #>>> agent-dashboard leftover\r\n');
  await fs.writeFile(ps1, stray);
  await expect(install()).rejects.toThrow(/marker/i);
  expect(await fs.readFile(ps1)).toEqual(stray);
  await expect(fs.stat(backup)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.stat(lock())).rejects.toMatchObject({ code: 'ENOENT' });
});

test('a live foreign owner keeps the bridge: install writes nothing, uninstall refuses', async () => {
  await fs.mkdir(path.dirname(backup), { recursive: true });
  const foreign = JSON.stringify({ pid: process.ppid, startedAt: 1 });
  await fs.writeFile(lock(), foreign);
  await expect(install()).resolves.toEqual({ installed: false, owner: false });
  expect(await fs.readFile(ps1)).toEqual(original);
  await expect(fs.stat(backup)).rejects.toMatchObject({ code: 'ENOENT' });
  // Bridge installed by the foreign owner.
  await fs.rm(lock());
  await install();
  const bridged = await fs.readFile(ps1);
  await fs.writeFile(lock(), foreign);
  await expect(install()).resolves.toEqual({ installed: false, owner: false });
  expect(await uninstall()).toBe('not-owner');
  const unbridge = await runUnbridge(ps1, backup);
  expect(unbridge.code).toBe(1);
  expect(unbridge.message).toMatch(/dashboard/);
  expect(await fs.readFile(ps1)).toEqual(bridged);
  expect(await fs.readFile(lock(), 'utf8')).toBe(foreign);
});

test('a stale lock is taken over with the block its dead owner left behind, then released', async () => {
  const dead = spawnSync(process.execPath, ['-e', '']).pid!;
  expect(dead).toBeGreaterThan(0);
  await install();
  await fs.writeFile(lock(), JSON.stringify({ pid: dead, startedAt: 1 }));
  await expect(install()).resolves.toEqual({ installed: false, owner: true });
  expect(JSON.parse(await fs.readFile(lock(), 'utf8'))).toMatchObject({ pid: process.pid });
  expect(await uninstall()).toBe('restored');
  expect(await fs.readFile(ps1)).toEqual(original);
  await expect(fs.stat(lock())).rejects.toMatchObject({ code: 'ENOENT' });
});

test('a garbage lock counts as live while young and stale once old', async () => {
  await fs.mkdir(path.dirname(backup), { recursive: true });
  await fs.writeFile(lock(), '');
  await expect(install()).resolves.toEqual({ installed: false, owner: false });
  const old = new Date(Date.now() - 60_000);
  await fs.utimes(lock(), old, old);
  await expect(install()).resolves.toEqual({ installed: true, owner: true });
});

test('a failed install releases a lock it just acquired', async () => {
  await fs.writeFile(ps1, '# no assignment');
  await expect(install()).rejects.toThrow(/\$raw/);
  await expect(fs.stat(lock())).rejects.toMatchObject({ code: 'ENOENT' });
});

test('a symbolic link is refused without changing the link or its target', async (ctx) => {
  const target = path.join(dir, 'real.ps1');
  await fs.rename(ps1, target);
  try {
    await fs.symlink(target, ps1, 'file');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return ctx.skip();
    throw error;
  }
  await expect(install()).rejects.toThrow(/symbolic link/);
  expect((await fs.lstat(ps1)).isSymbolicLink()).toBe(true);
  expect(await fs.readFile(target)).toEqual(original);
  await expect(fs.stat(backup)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('a script reported as a symbolic link is refused by install and uninstall (no symlink privilege needed)', async () => {
  await install();
  const bridged = await fs.readFile(ps1);
  const lstat = fs.lstat.bind(fs);
  vi.spyOn(fs, 'lstat').mockImplementation(async (file, ...rest) => {
    const stat = await lstat(file, ...rest as []);
    return file === ps1 ? Object.assign(stat, { isSymbolicLink: () => true }) : stat;
  });
  const rename = vi.spyOn(fs, 'rename');
  await fs.writeFile(ps1, original);
  await fs.rm(backup);
  await expect(install()).rejects.toThrow(/symbolic link/);
  await fs.writeFile(ps1, bridged);
  await expect(uninstall()).rejects.toThrow(/symbolic link/);
  expect(rename).not.toHaveBeenCalled();
  expect(await fs.readFile(ps1)).toEqual(bridged);
  await expect(fs.stat(backup)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('a hard-linked script is refused without changing either name', async () => {
  const other = path.join(dir, 'other.ps1');
  await fs.link(ps1, other);
  await expect(install()).rejects.toThrow(/hard link/);
  expect(await fs.readFile(ps1)).toEqual(original);
  expect(await fs.readFile(other)).toEqual(original);
  await expect(fs.stat(backup)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('the bridge waits at most 20 ms for the per-session mutex', async () => {
  await install();
  const script = await fs.readFile(ps1, 'utf8');
  expect(script).toContain('$mutex.WaitOne(20)');
  expect(script).not.toContain('WaitOne(250)');
});

test('install removes only stale bridge temps from outDir; readers accept only JSON', async () => {
  const guid = (n: number) => `0000000${n}-aaaa-bbbb-cccc-dddddddddddd.tmp`;
  const old = new Date(Date.now() - 120_000);
  await fs.mkdir(outDir, { recursive: true });
  const files = { staleGuid: guid(1), freshGuid: guid(2), staleOther: 'notes.tmp', snapshot: 'session.json' };
  for (const name of Object.values(files)) await fs.writeFile(path.join(outDir, name), '{}');
  for (const name of [files.staleGuid, files.staleOther, files.snapshot]) await fs.utimes(path.join(outDir, name), old, old);
  await fs.writeFile(path.join(dir, guid(3)), '{}');
  await fs.utimes(path.join(dir, guid(3)), old, old);
  await install();
  expect((await fs.readdir(outDir)).sort()).toEqual([files.freshGuid, files.staleOther, files.snapshot].sort());
  expect(await fs.readdir(dir)).toContain(guid(3));
  expect(isStatuslineSnapshot('session.json')).toBe(true);
  expect(isStatuslineSnapshot(guid(1))).toBe(false);
});

// ---- review findings: lock takeover and uninstall races ----

type BridgeModule = typeof import('../src/bridge/statusline');

/** A second module instance with its own owner identity: same live pid, later start (like another isolate). */
async function otherInstance(): Promise<BridgeModule> {
  vi.resetModules();
  Object.defineProperty(performance, 'timeOrigin', { value: performance.timeOrigin + 10_000, configurable: true });
  try {
    return await import('../src/bridge/statusline');
  } finally {
    Reflect.deleteProperty(performance, 'timeOrigin');
  }
}

/** Pauses the first call of `method` on `file` until `resume()`; `reached` resolves when it is paused. */
function pauseFirst(method: 'rm' | 'unlink' | 'readFile', file: string) {
  let reachedResolve!: () => void, resume!: () => void;
  const reached = new Promise<void>(r => (reachedResolve = r));
  const gate = new Promise<void>(r => (resume = r));
  const real = (fs[method] as (...args: unknown[]) => Promise<unknown>).bind(fs);
  let first = true;
  vi.spyOn(fs, method).mockImplementation((async (target: unknown, ...rest: unknown[]) => {
    if (first && target === file) {
      first = false;
      reachedResolve();
      await gate;
    }
    return real(target, ...rest);
  }) as never);
  return { reached, resume };
}

const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid!;
const claimsIn = async (d: string) => (await fs.readdir(d)).filter(n => n !== path.basename(lock()) && n.startsWith(path.basename(lock())));

test('two contenders that both judged one lock stale cannot both take it over', async () => {
  const other = await otherInstance();
  await fs.mkdir(path.dirname(backup), { recursive: true });
  await fs.writeFile(lock(), JSON.stringify({ pid: deadPid(), startedAt: 1 }));
  // The slow contender is held right before it deletes the stale lock.
  const rm = pauseFirst('rm', lock());
  const unlink = pauseFirst('unlink', lock());
  const slow = other.installBridge(ps1, outDir, backup);
  await Promise.race([rm.reached, unlink.reached]);
  const fast = await install();
  rm.resume();
  unlink.resume();
  const results = [fast, await slow];
  expect(results.filter(r => r.owner)).toHaveLength(1);
  const holder = JSON.parse(await fs.readFile(lock(), 'utf8'));
  expect(holder.startedAt === Math.round(performance.timeOrigin)).toBe(fast.owner);
  expect((await fs.readFile(ps1, 'utf8')).split(start)).toHaveLength(2);
  expect(await claimsIn(path.dirname(backup))).toEqual([]);
});

test('unbridge holds the lock while removing an orphaned block, so a starting dashboard cannot claim it', async () => {
  await install();
  await fs.rm(lock()); // the owner vanished without its lock
  const dashboard = await otherInstance();
  const read = pauseFirst('readFile', ps1);
  const unbridging = uninstall();
  await read.reached;
  const started = await dashboard.installBridge(ps1, outDir, backup);
  read.resume();
  expect(await unbridging).toBe('restored');
  expect(started).toEqual({ installed: false, owner: false });
  expect(await fs.readFile(ps1)).toEqual(original);
  await expect(fs.stat(lock())).rejects.toMatchObject({ code: 'ENOENT' });
  // A stale lock is taken over by uninstall itself, then released.
  vi.restoreAllMocks();
  await install();
  await fs.writeFile(lock(), JSON.stringify({ pid: deadPid(), startedAt: 1 }));
  expect(await uninstall()).toBe('restored');
  expect(await fs.readFile(ps1)).toEqual(original);
  expect(await claimsIn(path.dirname(backup))).toEqual([]);
  await expect(fs.stat(lock())).rejects.toMatchObject({ code: 'ENOENT' });
});

test('unbridge messages are English', async () => {
  const absent = await runUnbridge(ps1, backup);
  expect(absent).toEqual({ code: 0, message: expect.stringMatching(/^The statusline bridge is not installed;/) });
  await install();
  const removed = await runUnbridge(ps1, backup);
  expect(removed.code).toBe(0);
  for (const { message } of [absent, removed]) expect(message).not.toMatch(/[çğıöşüÇĞİÖŞÜ]|köprü/i);
});
