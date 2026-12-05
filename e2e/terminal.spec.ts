import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { execFile } from 'node:child_process';
import path from 'node:path';
import type { TerminalView } from '../shared/types';
import { launchApp } from './shots/launch';
import { echoInTerminal, seedOffice } from './shots/scenes';

test.skip(process.platform !== 'win32', 'The shell process checks use Win32_Process');

const closers: (() => Promise<void>)[] = [];
test.afterEach(async () => {
  await Promise.all(closers.splice(0).map(close => close().catch(() => {})));
});

async function launch() {
  const launched = await launchApp({ fixture: 'office' });
  closers.push(launched.close);
  await seedOffice(launched.page, { role: false });
  return launched;
}

function powershell(script: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

/** Shell processes (pwsh, powershell, cmd) anywhere below the Electron main process. */
async function shellPids(app: ElectronApplication): Promise<number[]> {
  const root = app.process().pid;
  const script = `$all = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name)
$ids = New-Object System.Collections.Generic.HashSet[int]
[void]$ids.Add(${root})
do { $n = $ids.Count; foreach ($p in $all) { if ($ids.Contains([int]$p.ParentProcessId)) { [void]$ids.Add([int]$p.ProcessId) } } } while ($ids.Count -ne $n)
$all | Where-Object { $ids.Contains([int]$_.ProcessId) -and $_.Name -match '^(pwsh|powershell|cmd)\\.exe$' } | ForEach-Object { $_.ProcessId }`;
  return (await powershell(script)).split(/\s+/).filter(Boolean).map(Number);
}

async function alive(pids: number[]): Promise<number[]> {
  if (!pids.length) return [];
  const out = await powershell(`@(Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue) | ForEach-Object { $_.Id }`);
  return out.split(/\s+/).filter(Boolean).map(Number);
}

async function terminals(app: ElectronApplication): Promise<TerminalView[]> {
  const snapshot = await app.evaluate(() => (globalThis as unknown as { __coreSnapshot: () => Promise<{ terminals: TerminalView[] }> }).__coreSnapshot());
  return snapshot.terminals;
}

const samePath = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const row = (page: Page, text: RegExp) => page.locator('.pty-host:visible .xterm-rows > div').filter({ hasText: text });

async function typeLine(page: Page, line: string) {
  await page.locator('.pty-host:visible .xterm-helper-textarea').focus();
  await page.keyboard.type(line);
  await page.keyboard.press('Enter');
}

async function openPanelTerminal(page: Page) {
  await page.locator('.dv-tab').filter({ hasText: /^Terminal$/ }).click();
  await page.getByRole('button', { name: 'New terminal' }).click();
  await expect(page.locator('.pty-tabs [role="tab"]')).toHaveCount(1);
}

test('opens a shell in the workspace folder and echoes input', async () => {
  const { app, page, home } = await launch();
  await openPanelTerminal(page);
  await typeLine(page, 'echo ad-term-ok');
  await expect(row(page, /^ad-term-ok\s*$/)).toBeVisible();
  await typeLine(page, 'Split-Path -Leaf (Get-Location)');
  await expect(row(page, new RegExp(`^${path.basename(home)}\\s*$`))).toBeVisible();
  const [view] = await terminals(app);
  expect(view?.kind).toBe('shell');
  expect(samePath(view!.cwd, home)).toBe(true);
});

test('terminal output survives a renderer reload', async () => {
  const { app, page } = await launch();
  await openPanelTerminal(page);
  await typeLine(page, 'echo ad-term-reload');
  await expect(row(page, /^ad-term-reload\s*$/)).toBeVisible();
  await page.reload();
  await expect(page.locator('.ws')).toHaveText('connected');
  const tab = page.locator('.dv-tab').filter({ hasText: /^Terminal$/ });
  if (!await page.locator('.pty-host:visible').count()) await tab.click();
  await expect(page.locator('.pty-tabs [role="tab"]')).toHaveCount(1);
  await expect(row(page, /^ad-term-reload\s*$/)).toBeVisible();
  expect(await terminals(app)).toHaveLength(1);
});

test('closing the terminal ends the shell process', async () => {
  const { app, page } = await launch();
  const before = await shellPids(app);
  await openPanelTerminal(page);
  await echoInTerminal(page);
  // Only the shells this terminal started (core may run other short-lived shells).
  const pids = (await shellPids(app)).filter(pid => !before.includes(pid));
  expect(pids.length).toBeGreaterThan(0);
  await page.locator('.pty-tabs button.btn.sm').click();
  await expect(page.locator('.pty-tabs [role="tab"]')).toHaveCount(0);
  await expect.poll(() => terminals(app)).toEqual([]);
  await expect.poll(() => alive(pids), { timeout: 15_000 }).toEqual([]);
});

test('quitting leaves no shell process', async () => {
  const { app, page, close } = await launch();
  const before = await shellPids(app);
  await openPanelTerminal(page);
  await echoInTerminal(page);
  // Only the shells this terminal started (core may run other short-lived shells).
  const pids = (await shellPids(app)).filter(pid => !before.includes(pid));
  expect(pids.length).toBeGreaterThan(0);
  await close();
  await expect.poll(() => alive(pids), { timeout: 15_000 }).toEqual([]);
});

test("office drawer opens a terminal for the actor's workspace", async () => {
  const { app, page, home } = await launch();
  await page.getByRole('button', { name: 'Layout' }).click();
  await page.getByRole('button', { name: 'Office', exact: true }).click();
  const office = page.locator('[data-panel="office"]');
  const actor = office.getByRole('list').getByRole('button', { name: / · Claude$/ });
  await actor.focus();
  await actor.press('Enter');
  await office.getByRole('dialog').getByRole('button', { name: 'Terminal' }).click();
  await echoInTerminal(page);
  const [view] = await terminals(app);
  expect(view?.workspaceId).toBeTruthy();
  expect(samePath(view!.cwd, home)).toBe(true);
});
