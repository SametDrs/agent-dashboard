import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeEmptyHome, makeUserData } from './fixtureHome';

const root = path.join(import.meta.dirname, '..');
const mainEntry = path.join(root, 'out', 'main', 'index.js');
const fake = path.join(root, 'core', 'test', 'helpers', 'fakeClaude.mjs');
const fixture = (name: string) => path.join(root, 'core', 'test', 'fixtures', 'claude-stream', `${name}.ndjson`);

interface Launched { app: ElectronApplication; page: Page; report: string; errors: string[] }
const dirs: string[] = [];
const apps: ElectronApplication[] = [];

/** Launches the built app with the fake Claude CLI replaying `fixtureName`; `--report` records argv and stdin. */
async function launch(fixtureName: string, home: string, userData: string): Promise<Launched> {
  const work = await mkdtemp(path.join(tmpdir(), 'ad-e2e-ctl-'));
  dirs.push(work);
  const report = path.join(work, `report-${fixtureName}.jsonl`);
  const command = JSON.stringify([process.execPath, fake, '--fixture', fixture(fixtureName), '--report', report]);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  delete env['ELECTRON_RENDERER_URL'];
  const app = await electron.launch({
    args: [mainEntry],
    env: { ...env, AD_E2E: '1', AD_E2E_HOME: home, AGENT_DASHBOARD_USER_DATA: userData, AD_E2E_CLAUDE_COMMAND: command },
  });
  apps.push(app);
  const errors: string[] = [];
  const watch = (page: Page) => {
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', e => errors.push(String(e)));
  };
  app.on('window', watch);
  const page = await app.firstWindow();
  watch(page);
  return { app, page, report, errors };
}

async function setup() {
  const home = await makeEmptyHome();
  const userData = await makeUserData();
  const cwd = await mkdtemp(path.join(tmpdir(), 'ad-e2e-cwd-'));
  dirs.push(home, userData, cwd);
  return { home, userData, cwd };
}

async function newSession(page: Page, cwd: string) {
  await expect(page.locator('.ws')).toHaveText('connected');
  await page.getByRole('button', { name: /New session/ }).click();
  const dialog = page.getByRole('dialog', { name: 'New session' });
  await expect(dialog.getByLabel('Folder')).toHaveValue('');
  await dialog.getByLabel('Folder').fill(cwd);
  await dialog.getByRole('button', { name: 'Start session' }).click();
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeVisible();
}

async function say(page: Page, text: string) {
  const box = page.getByRole('textbox', { name: 'Message' });
  await box.fill(text);
  await box.press('Enter');
}

async function reportLines(file: string): Promise<{ argv?: string[] }[]> {
  const raw = await readFile(file, 'utf8').catch(() => '');
  return raw.split('\n').filter(Boolean).map(line => JSON.parse(line) as { argv?: string[] });
}

/** Windows only: command lines of node processes that mention `marker`. */
function fakeProcesses(marker: string): Promise<number> {
  const script = `@(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*${marker.replaceAll("'", "''")}*' }).Count`;
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolve(Number(stdout.trim()) || 0);
    });
  });
}

test.afterEach(async () => {
  for (const app of apps.splice(0)) await app.close().catch(() => {});
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
});

test('new session, message, streamed reply', async () => {
  const { home, userData, cwd } = await setup();
  const { page, errors } = await launch('new-session', home, userData);
  await newSession(page, cwd);
  await expect(page.getByRole('tablist', { name: 'Workspaces' }).getByRole('tab', { selected: true })).toHaveText(path.basename(cwd));
  await expect(page.getByRole('tablist', { name: 'Controlled sessions' }).getByRole('tab', { selected: true })).toBeVisible();
  await say(page, 'hi');
  await expect(page.locator('.msg.user')).toHaveText('hi');
  await expect(page.locator('.msg.assistant')).toHaveText('ok');
  await expect(page.getByText(/Turn finished/)).toBeVisible();
  expect(errors).toEqual([]);
});

test('approval card allow clears the card and the badge', async () => {
  const { home, userData, cwd } = await setup();
  const { page } = await launch('approval-allow', home, userData);
  await newSession(page, cwd);
  await say(page, 'make a file');
  const card = page.getByRole('group', { name: /Approval needed/ });
  await expect(card).toBeVisible();
  await expect(page.getByRole('button', { name: '1 pending approval' })).toBeVisible();
  await expect.poll(() => page.title()).toMatch(/^\(1\) /);
  await card.getByRole('button', { name: 'Allow', exact: true }).click();
  await expect(card).toHaveCount(0);
  await expect(page.getByRole('button', { name: /pending approval/ })).toHaveCount(0);
  await expect(page.getByText(/Turn finished/)).toBeVisible();
});

test('reload keeps the pending approval and it can still be answered', async () => {
  const { home, userData, cwd } = await setup();
  const { page } = await launch('approval-allow', home, userData);
  await newSession(page, cwd);
  await say(page, 'make a file');
  await expect(page.getByRole('group', { name: /Approval needed/ })).toBeVisible();
  await page.reload();
  const badge = page.getByRole('button', { name: '1 pending approval' });
  await expect(badge).toBeVisible();
  const card = page.getByRole('group', { name: /Approval needed/ });
  await page.getByRole('button', { name: /All sessions/ }).click();
  await expect(card).toHaveCount(0);
  await badge.click();
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: 'Allow', exact: true }).click();
  await expect(page.getByRole('group', { name: /Approval needed/ })).toHaveCount(0);
  await expect(page.getByText(/Turn finished/)).toBeVisible();
});

test('stop interrupts the turn', async () => {
  const { home, userData, cwd } = await setup();
  const { page } = await launch('interrupt', home, userData);
  await newSession(page, cwd);
  await say(page, 'count');
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(page.getByText('Turn stopped')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
});

test('restart resumes the session as controlled', async () => {
  const { home, userData, cwd } = await setup();
  const first = await launch('new-session', home, userData);
  await newSession(first.page, cwd);
  await say(first.page, 'hi');
  await expect(first.page.locator('.msg.assistant')).toHaveText('ok');
  const created = (await reportLines(first.report)).find(line => line.argv?.includes('--session-id'))?.argv;
  const sessionId = created?.[created.indexOf('--session-id') + 1];
  expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
  await first.app.close();

  const second = await launch('resume', home, userData);
  await expect(second.page.locator('.ws')).toHaveText('connected');
  const workspace = second.page.getByRole('tablist', { name: 'Workspaces' }).getByRole('tab', { name: path.basename(cwd) });
  await expect(workspace).toHaveAttribute('aria-selected', 'true');
  const item = second.page.getByRole('tablist', { name: 'Controlled sessions' }).getByRole('tab');
  await expect(item).toHaveCount(1);
  await expect(item).toHaveAttribute('aria-selected', 'true');
  // History comes from app.db; nothing is spawned until the next send.
  await expect(second.page.locator('.msg.user')).toHaveText('hi');
  expect(await reportLines(second.report)).toEqual([]);
  await say(second.page, 'what did I ask?');
  // The history already holds one reply; the resumed run adds the second.
  await expect(second.page.locator('.msg.assistant')).toHaveCount(2);
  await expect(second.page.getByText('Session resumed')).toBeVisible();
  await expect.poll(async () => {
    const argv = (await reportLines(second.report)).find(line => line.argv?.includes('--resume'))?.argv;
    return argv?.[argv.indexOf('--resume') + 1];
  }).toBe(sessionId);
  expect(second.errors).toEqual([]);
});

test('no fake claude process is left after the app closes', async () => {
  test.skip(process.platform !== 'win32', 'Windows only');
  const { home, userData, cwd } = await setup();
  const { app, page, report } = await launch('approval-allow', home, userData);
  await newSession(page, cwd);
  await say(page, 'make a file');
  await expect(page.getByRole('group', { name: /Approval needed/ })).toBeVisible();
  const marker = path.basename(report);
  await expect.poll(() => fakeProcesses(marker)).toBeGreaterThan(0);
  await app.close();
  await expect.poll(() => fakeProcesses(marker), { timeout: 10_000 }).toBe(0);
});
