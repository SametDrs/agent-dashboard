import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { installBridge, uninstallBridge } from '../src/bridge/statusline';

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
  await fs.rm(dir, { recursive: true, force: true });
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
  await install();
  const installed = await fs.readFile(ps1);
  const rename = vi.spyOn(fs, 'rename');
  await install();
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

test('restart detects a removed assignment even if the bridge is already present', async () => {
  await install();
  const edited = (await fs.readFile(ps1, 'utf8')).replace(raw, '# removed');
  await fs.writeFile(ps1, edited);
  await expect(install()).rejects.toThrow(/\$raw/);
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
