import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeEmptyHome, makeUserData } from './fixtureHome';

const root = path.join(import.meta.dirname, '..');
const mainEntry = path.join(root, 'out', 'main', 'index.js');
const fake = path.join(root, 'core', 'test', 'helpers', 'fakeClaude.mjs');
const fixture = (name: string) => path.join(root, 'core', 'test', 'fixtures', 'claude-stream', `${name}.ndjson`);

interface Profile { home: string; userData: string; cwd: string }
const dirs: string[] = [];
const apps: ElectronApplication[] = [];

async function setup(): Promise<Profile> {
  const home = await makeEmptyHome();
  const userData = await makeUserData();
  const cwd = await mkdtemp(path.join(tmpdir(), 'ad-e2e-design-'));
  dirs.push(home, userData, cwd);
  return { home, userData, cwd };
}

/** Launches the built app with the fake Claude CLI replaying `fixtureName`. */
async function launch({ home, userData }: Profile, fixtureName = 'new-session'): Promise<{ app: ElectronApplication; page: Page }> {
  const command = JSON.stringify([process.execPath, fake, '--fixture', fixture(fixtureName)]);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  delete env['ELECTRON_RENDERER_URL'];
  const app = await electron.launch({
    args: [mainEntry],
    env: { ...env, AD_E2E: '1', AD_E2E_HOME: home, AGENT_DASHBOARD_USER_DATA: userData, AD_E2E_CLAUDE_COMMAND: command },
  });
  apps.push(app);
  const page = await app.firstWindow();
  await expect(page.locator('.ws')).toHaveText('connected');
  return { app, page };
}

async function pickTheme(page: Page, theme: 'system' | 'dark' | 'light') {
  await page.getByRole('button', { name: /Settings/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Theme', { exact: true }).selectOption(theme);
  await expect(dialog.getByLabel('Theme', { exact: true })).toHaveValue(theme);
  if (theme !== 'system') await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

async function newSession(page: Page, cwd: string) {
  await page.getByRole('button', { name: 'New session', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New session' });
  await dialog.getByLabel('Folder').fill(cwd);
  await dialog.getByRole('button', { name: 'Start session' }).click();
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeVisible();
}

/** Tabs from the document start until `name` is focused (keyboard modality, so `:focus-visible` applies). */
async function tabTo(page: Page, name: string) {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  for (let i = 0; i < 80; i += 1) {
    await page.keyboard.press('Tab');
    const label = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      return el?.getAttribute('aria-label') ?? el?.textContent?.trim() ?? '';
    });
    if (label === name) return;
  }
  throw new Error(`Tab never reached ${name}`);
}

async function focusRing(page: Page) {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement;
    const probe = document.createElement('i');
    probe.style.color = 'var(--color-focus)';
    document.body.append(probe);
    const token = getComputedStyle(probe).color;
    probe.remove();
    const style = getComputedStyle(el);
    return { matches: el.matches(':focus-visible'), style: style.outlineStyle, color: style.outlineColor, width: style.outlineWidth, token };
  });
}

test.afterEach(async () => {
  for (const app of apps.splice(0)) await app.close().catch(() => {});
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
});

test('theme survives relaunch', async () => {
  const profile = await setup();
  const first = await launch(profile);
  await expect(first.page.locator('html')).toHaveAttribute('data-theme', /^(dark|light)$/);
  await pickTheme(first.page, 'light');
  await expect(first.page.locator('html')).toHaveAttribute('data-theme', 'light');
  await first.app.close();
  apps.splice(apps.indexOf(first.app), 1);

  const second = await launch(profile);
  await expect(second.page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(second.page.locator('html')).toHaveCSS('color-scheme', 'light');
  await second.page.getByRole('button', { name: /Settings/ }).click();
  await expect(second.page.getByRole('dialog', { name: 'Settings', exact: true }).getByLabel('Theme', { exact: true })).toHaveValue('light');
});

test('system theme follows nativeTheme', async () => {
  const profile = await setup();
  const { app, page } = await launch(profile);
  // Playwright emulates prefers-color-scheme: light by default; drop it so the renderer sees nativeTheme.
  await page.emulateMedia({ colorScheme: null });
  await pickTheme(page, 'system');
  await expect.poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe('system');
  await app.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = 'light'; });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await app.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = 'dark'; });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await app.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = 'light'; });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
});

test('pending approval stays visible with the rail at 760x500', async () => {
  const profile = await setup();
  const { page } = await launch(profile, 'approval-allow');
  await newSession(page, profile.cwd);
  await page.setViewportSize({ width: 760, height: 500 });
  await expect(page.getByRole('complementary', { name: 'Sidebar rail' })).toBeVisible();
  const box = page.getByRole('textbox', { name: 'Message' });
  await box.fill('make a file');
  await box.press('Enter');
  const card = page.getByRole('group', { name: /Approval needed/ });
  const badge = page.getByRole('button', { name: '1 pending approval' });
  await expect(card).toBeVisible();
  await expect(badge).toHaveCount(1);
  await expect(badge).toBeInViewport();
  await expect(card).toBeInViewport();
  const allow = card.getByRole('button', { name: 'Allow', exact: true });
  // At 760x500 the approval list is a short scroller; the actions are reachable inside it and the page does not move.
  await allow.scrollIntoViewIfNeeded();
  await expect(allow).toBeInViewport();
  await expect(badge).toBeInViewport();
  await allow.click();
  await expect(card).toHaveCount(0);
  await expect(page.getByRole('button', { name: /pending approval/ })).toHaveCount(0);
  await expect(page.getByText(/Turn finished/)).toBeVisible();
});

test('focus ring is visible on top bar controls', async () => {
  const profile = await setup();
  const { page } = await launch(profile);
  for (const theme of ['dark', 'light'] as const) {
    await pickTheme(page, theme);
    await tabTo(page, 'New session');
    const ring = await focusRing(page);
    expect(ring.matches, theme).toBe(true);
    expect(ring.style, theme).not.toBe('none');
    expect(ring.width, theme).toBe('2px');
    expect(ring.color, theme).toBe(ring.token);
  }
});

test('workspace menu reaches History and Rename', async () => {
  const profile = await setup();
  const { page } = await launch(profile);
  await newSession(page, profile.cwd);
  const name = path.basename(profile.cwd);
  const menuButton = page.getByRole('button', { name: 'Workspace', exact: true });
  const menu = page.getByRole('menu');

  await menuButton.focus();
  await page.keyboard.press('ArrowDown');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Recent folders', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitem', { name: 'History', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  const history = page.getByRole('dialog', { name: `${name} history`, exact: true });
  await expect(history).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(history).toHaveCount(0);

  await menuButton.focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitem', { name: 'Rename workspace', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  const field = page.getByRole('form', { name: 'Rename workspace' }).getByRole('textbox');
  await expect(field).toBeFocused();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Design check');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('tablist', { name: 'Workspaces' }).getByRole('tab', { selected: true })).toHaveText('Design check');
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
});
