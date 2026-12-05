import { expect, test, type ElectronApplication } from '@playwright/test';
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ServerSettings } from '../shared/types';
import { makeFixtureHome, makeUserData } from './fixtureHome';
import { launchApp, openSettings } from './shots/launch';

const closers: (() => Promise<void>)[] = [];
const dirs: string[] = [];
test.afterEach(async () => {
  await Promise.all(closers.splice(0).map(close => close().catch(() => {})));
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true, maxRetries: 5 })));
});

type Opts = Parameters<typeof launchApp>[0];
async function launch(opts: Opts) {
  const launched = await launchApp(opts);
  closers.push(launched.close);
  return launched;
}

/** Caller-owned home and userData, so a relaunch reuses the same profile. */
async function profile() {
  const home = await makeFixtureHome();
  const userData = await makeUserData();
  dirs.push(home, userData);
  return { home, userData };
}

async function settings(app: ElectronApplication): Promise<ServerSettings> {
  const snapshot = await app.evaluate(() => (globalThis as unknown as { __coreSnapshot: () => Promise<{ settings: ServerSettings }> }).__coreSnapshot());
  return snapshot.settings;
}

async function findDb(dir: string): Promise<string> {
  const entries = await readdir(dir, { recursive: true });
  const hit = entries.find(entry => path.basename(entry) === 'app.db');
  if (!hit) throw new Error('app.db not found in the e2e userData');
  return path.join(dir, hit);
}

test('first run shows the setup wizard with fake CLI versions', async () => {
  const { page } = await launch({ onboarding: true });
  await page.getByRole('dialog', { name: 'Agent Dashboard' }).getByRole('button', { name: 'Next' }).click();
  // The dialog is named after the current step, so later steps are found from the page.
  const wizard = page.getByRole('dialog');
  const claude = wizard.getByRole('region', { name: 'Claude' });
  await expect(claude).toContainText('Installed · v9.9.9');
  await expect(claude).toContainText('Signed in');
  // No agy command in the onboarding launch: it shows as missing with an install button.
  await expect(wizard.getByRole('button', { name: 'Install' })).toHaveCount(1);
});

test('finish saves the chosen providers and hides the wizard after relaunch', async () => {
  const { home, userData } = await profile();
  const first = await launch({ onboarding: true, home, userData });
  await first.page.getByRole('dialog', { name: 'Agent Dashboard' }).getByRole('button', { name: 'Next' }).click();
  const wizard = first.page.getByRole('dialog');
  const codex = wizard.getByRole('switch', { name: 'Use Codex' });
  await expect(codex).toBeChecked();
  await codex.locator('xpath=..').click();
  await expect(codex).not.toBeChecked();
  await wizard.getByRole('button', { name: 'Next' }).click();
  await wizard.getByRole('button', { name: 'Finish' }).click();
  await expect(wizard).toHaveCount(0);
  await expect.poll(async () => (await settings(first.app)).onboardingDone).toBe(true);
  await first.close();

  const second = await launch({ onboarding: true, wizard: false, home, userData });
  await expect(second.page.getByRole('dialog', { name: 'Agent Dashboard' })).toHaveCount(0);
  const saved = await settings(second.app);
  expect(saved.onboardingDone).toBe(true);
  expect(saved.enabledProviders.codex).toBe(false);
  expect(saved.enabledProviders.claude).toBe(true);
});

test('sign in opens the provider login command in a terminal', async () => {
  const { page } = await launch({ onboarding: true });
  await page.getByRole('dialog', { name: 'Agent Dashboard' }).getByRole('button', { name: 'Next' }).click();
  // The dialog is named after the current step, so later steps are found from the page.
  const wizard = page.getByRole('dialog');
  const claude = wizard.getByRole('region', { name: 'Claude' });
  await claude.getByRole('button', { name: 'Sign in' }).click();
  await expect(claude.locator('.xterm-rows > div').filter({ hasText: /ad-fake-login-ok/ })).toBeVisible();
  await expect(claude.getByText('Exited (0)')).toBeVisible();
});

test('run setup again from settings', async () => {
  const { page } = await launch({});
  const dialog = await openSettings(page);
  await dialog.getByRole('button', { name: 'Run setup again' }).click();
  await expect(page.getByRole('dialog', { name: 'Agent Dashboard' })).toBeVisible();
});

test('upgrade from a profile without onboardingDone skips the wizard', async () => {
  const { home, userData } = await profile();
  // The skip-onboarding launch saves a settings row (theme and language change); then drop the key.
  const first = await launch({ home, userData });
  await first.close();
  const db = new DatabaseSync(await findDb(userData));
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('server') as { value: string } | undefined;
    expect(row).toBeDefined();
    const value = JSON.parse(row!.value) as Record<string, unknown>;
    delete value['onboardingDone'];
    db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(JSON.stringify(value), 'server');
  } finally { db.close(); }

  const second = await launch({ onboarding: true, wizard: false, home, userData });
  await expect(second.page.getByRole('dialog', { name: 'Agent Dashboard' })).toHaveCount(0);
  expect((await settings(second.app)).onboardingDone).toBe(true);
});
