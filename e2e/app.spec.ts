import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { makeEmptyHome, makeFixtureHome, makeUserData } from './fixtureHome';

const root = path.join(import.meta.dirname, '..');
const mainEntry = path.join(root, 'out', 'main', 'index.js');

interface Launched { app: ElectronApplication; page: Page; home: string; userData: string; errors: string[] }
const dirs: string[] = [];
const apps: ElectronApplication[] = [];

function env(home: string, userData: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) out[key] = value;
  // The suite runs the built app; a dev server URL from the parent shell must not leak in.
  delete out['ELECTRON_RENDERER_URL'];
  return { ...out, AD_E2E: '1', AD_E2E_HOME: home, AGENT_DASHBOARD_USER_DATA: userData };
}

async function launch(home: string): Promise<Launched> {
  const userData = await makeUserData();
  dirs.push(home, userData);
  const app = await electron.launch({ args: [mainEntry], env: env(home, userData) });
  apps.push(app);
  const errors: string[] = [];
  // Attached before the first window resolves, so synchronous startup errors are caught too.
  const watch = (page: Page) => {
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', e => errors.push(String(e)));
  };
  app.on('window', watch);
  for (const existing of app.windows()) watch(existing);
  const page = await app.firstWindow();
  return { app, page, home, userData, errors };
}

const corePid = (app: ElectronApplication) =>
  app.evaluate(() => (globalThis as { __corePid?: number }).__corePid);

async function waitCorePid(app: ElectronApplication): Promise<number> {
  await expect.poll(() => corePid(app)).toBeGreaterThan(0);
  return (await corePid(app))!;
}

async function snapshot(app: ElectronApplication) {
  return app.evaluate(() => (globalThis as { __coreSnapshot?: () => Promise<unknown> }).__coreSnapshot!()) as Promise<{
    type: string; sessions: { id: string }[]; agents: { id: string; provider: string }[];
  }>;
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

test.afterEach(async () => {
  for (const app of apps.splice(0)) await app.close().catch(() => {});
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
});

test('window opens and shows sidebar usage limits plus the three fixture sessions', async () => {
  const { app, page } = await launch(await makeFixtureHome());
  const limits = page.getByRole('complementary').getByRole('region', { name: 'Usage limits' });
  await expect(limits.getByRole('heading')).toHaveCount(3);
  await expect(page.locator('.card')).toHaveCount(3);
  await expect(page.locator('.card.claude')).toHaveCount(1);
  await expect(page.locator('.card.agy')).toHaveCount(1);
  await expect(page.locator('.card.codex')).toHaveCount(1);
  await waitCorePid(app);
  const snap = await snapshot(app);
  expect(snap.type).toBe('snapshot');
  expect(snap.sessions.map(x => x.id).sort()).toEqual(['agy:cascade', 'claude:main']);
  expect(snap.agents.filter(x => x.provider === 'codex')).toHaveLength(1);
  await expect(limits.locator('.lim.codex')).toContainText('22%');
});

test('empty home shows no usage data for any provider', async () => {
  const { page } = await launch(await makeEmptyHome());
  await expect(page.locator('.live-pill')).toBeVisible();
  await expect(page.locator('.ws')).toHaveText(/connected/i);
  const limits = page.getByRole('complementary').getByRole('region', { name: 'Usage limits' });
  for (const provider of ['claude', 'codex', 'agy']) {
    await expect(limits.locator(`.lim.${provider}`)).toContainText('No data yet');
  }
  await expect(limits.locator('.row')).toHaveCount(0);
  await expect(page.locator('.card')).toHaveCount(0);
});

test('reload keeps the same core pid and shows a snapshot again', async () => {
  const { app, page } = await launch(await makeFixtureHome());
  const pid = await waitCorePid(app);
  await expect(page.locator('.card')).toHaveCount(3);
  await page.evaluate(() => { document.body.dataset['beforeReload'] = '1'; });
  await page.reload();
  await expect(page.locator('body[data-before-reload]')).toHaveCount(0);
  await expect(page.locator('.card')).toHaveCount(3);
  expect(await corePid(app)).toBe(pid);
});

test('killing core restarts it and the window reconnects', async () => {
  const { app, page, errors } = await launch(await makeFixtureHome());
  const pid = await waitCorePid(app);
  await expect(page.locator('.card')).toHaveCount(3);
  await expect(page.locator('.ws')).toHaveText('connected');
  // Record every status text the page shows; the page must reconnect without a reload.
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __wsSeen: string[] }).__wsSeen = seen;
    document.body.dataset['beforeCrash'] = '1';
    const record = () => {
      const text = document.querySelector('.ws')?.textContent ?? '';
      if (seen.at(-1) !== text) seen.push(text);
    };
    record();
    new MutationObserver(record).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  process.kill(pid);
  await expect.poll(async () => { const p = await corePid(app); return p !== undefined && p !== pid; }).toBe(true);
  const next = (await corePid(app))!;
  await expect.poll(() => alive(pid)).toBe(false);
  expect(alive(next)).toBe(true);
  await expect.poll(() => page.evaluate(() => (window as unknown as { __wsSeen: string[] }).__wsSeen))
    .toEqual(['connected', 'disconnected', 'connected']);
  await expect(page.locator('.ws')).toHaveText('connected');
  await expect(page.locator('body[data-before-crash]')).toHaveCount(1);
  await expect(page.locator('.card')).toHaveCount(3);
  expect(errors).toEqual([]);
});

test('closing the app leaves no core process', async () => {
  const { app } = await launch(await makeFixtureHome());
  const pid = await waitCorePid(app);
  await app.close();
  await expect.poll(() => alive(pid), { timeout: 15_000 }).toBe(false);
});

test('second instance does not start a second core', async () => {
  const { app, home, userData } = await launch(await makeFixtureHome());
  const pid = await waitCorePid(app);
  const exe = (await import('electron')).default as unknown as string;
  const second = spawn(exe, [mainEntry], { env: env(home, userData), stdio: 'pipe', windowsHide: true });
  let out = '';
  second.stdout.on('data', d => { out += d; });
  second.stderr.on('data', d => { out += d; });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('second instance did not exit')), 20_000);
      second.once('exit', c => { clearTimeout(timer); resolve(c); });
    });
    expect(code).toBe(0);
    expect(out).not.toContain('core ready');
  } finally {
    if (second.exitCode === null && second.pid) { try { process.kill(second.pid); } catch { /* already gone */ } }
  }
  expect(await corePid(app)).toBe(pid);
  expect(alive(pid)).toBe(true);
});

test('no console errors on startup', async () => {
  const { page, errors } = await launch(await makeFixtureHome());
  await expect(page.locator('.card')).toHaveCount(3);
  expect(errors).toEqual([]);
});
