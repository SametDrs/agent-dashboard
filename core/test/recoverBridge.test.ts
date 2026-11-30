import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { installBridge } from '../src/bridge/statusline';
import { paths } from '../src/paths';
import { bridgeBackupPath, recoverBridge } from '../src/process/recoverBridge';

let home: string;
let dataDir: string;
const original = Buffer.from('$raw = [Console]::In.ReadToEnd()\r\nWrite-Output $raw\r\n');

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'dashboard-recover-'));
  dataDir = join(home, 'data');
  await mkdir(dirname(paths(home).statuslinePs1), { recursive: true });
  await writeFile(paths(home).statuslinePs1, original);
});
afterEach(async () => { await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

async function deadPid() {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await once(child, 'exit');
  return child.pid!;
}

test('without a lock nothing is touched and no lock is created', async () => {
  expect(await recoverBridge(home, dataDir)).toBe('no-lock');
  expect(await readFile(paths(home).statuslinePs1)).toEqual(original);
  expect(existsSync(bridgeBackupPath(dataDir) + '.lock')).toBe(false);
});

test('a bridge left behind by a dead core is restored byte-identically', async () => {
  const roots = paths(home);
  expect((await installBridge(roots.statuslinePs1, roots.claudeStatuslineDir, bridgeBackupPath(dataDir))).owner).toBe(true);
  expect(await readFile(roots.statuslinePs1)).not.toEqual(original);
  await writeFile(bridgeBackupPath(dataDir) + '.lock', JSON.stringify({ pid: await deadPid(), startedAt: 1 }));
  expect(await recoverBridge(home, dataDir)).toBe('restored');
  expect(await readFile(roots.statuslinePs1)).toEqual(original);
  expect(existsSync(bridgeBackupPath(dataDir) + '.lock')).toBe(false);
});

test('a lock held by a live process is left alone', async () => {
  const roots = paths(home);
  await installBridge(roots.statuslinePs1, roots.claudeStatuslineDir, bridgeBackupPath(dataDir));
  const bridged = await readFile(roots.statuslinePs1);
  const live = spawn(process.execPath, ['-e', 'setInterval(()=>{},1e3)'], { stdio: 'ignore' });
  try {
    await once(live, 'spawn');
    await writeFile(bridgeBackupPath(dataDir) + '.lock', JSON.stringify({ pid: live.pid, startedAt: 1 }));
    expect(await recoverBridge(home, dataDir)).toBe('not-owner');
    expect(await readFile(roots.statuslinePs1)).toEqual(bridged);
  } finally { live.kill(); }
});
