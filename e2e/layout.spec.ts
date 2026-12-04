import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import type { SerializedDockview } from 'dockview';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ServerMsg } from '../shared/types';
import { makeEmptyHome, makeUserData } from './fixtureHome';

const root = path.join(import.meta.dirname, '..');
const mainEntry = path.join(root, 'out', 'main', 'index.js');
const approvalCommand = JSON.stringify([
  process.execPath, path.join(root, 'core', 'test', 'helpers', 'fakeClaude.mjs'), '--fixture',
  path.join(root, 'core', 'test', 'fixtures', 'claude-stream', 'approval-allow.ndjson'),
]);

interface Profile { home: string; userData: string }
const dirs: string[] = [];
const apps = new Set<ElectronApplication>();

async function setup(): Promise<Profile> {
  const home = await makeEmptyHome();
  dirs.push(home);
  const userData = await makeUserData();
  dirs.push(userData);
  await writeFile(path.join(home, 'gitconfig'), '');
  return { home, userData };
}

async function launch({ home, userData }: Profile) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /^(?:GIT_.*|AD_E2E_.*_COMMAND|ELECTRON_RENDERER_URL|PATH|HOME|USERPROFILE|CODEX_HOME|CLAUDE_CONFIG_DIR|GEMINI_CLI_HOME)$/i.test(key)) continue;
    env[key] = value;
  }
  const app = await electron.launch({
    args: [mainEntry],
    env: { ...env, HOME: home, USERPROFILE: home, PATH: home,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'),
      AD_E2E: '1', AD_E2E_HOME: home, AGENT_DASHBOARD_USER_DATA: userData,
      AD_E2E_CLAUDE_COMMAND: approvalCommand },
  });
  apps.add(app);
  return { app, page: await app.firstWindow() };
}

async function relaunch(app: ElectronApplication, profile: Profile) {
  await app.close();
  apps.delete(app);
  return launch(profile);
}

type Snapshot = Extract<ServerMsg, { type: 'snapshot' }>;

function snapshot(app: ElectronApplication): Promise<Snapshot> {
  return app.evaluate(() => (globalThis as { __coreSnapshot?: () => Promise<Snapshot> }).__coreSnapshot!());
}

async function persistedGrid(app: ElectronApplication) {
  const { currentLayout } = await snapshot(app);
  return currentLayout && 'doc' in currentLayout
    ? (currentLayout.doc.dock as unknown as SerializedDockview).grid
    : undefined;
}

const button = (page: Page | Locator, name: string) => page.getByRole('button', { name, exact: true });
const panel = (page: Page, id: string) => page.locator(`[data-panel="${id}"]`);
const tab = (page: Page | Locator, name: string) => page.getByRole('tab', { name, exact: true });
const chatTabs = (page: Page) => page.getByRole('tablist').filter({ has: tab(page, 'Chat') });

async function chooseTemplate(page: Page, name: 'Mixed' | 'Simple') {
  await button(page, 'Layout').click();
  await button(page, name).click();
}

function splitter(page: Page) {
  // Dockview 8 does not give its sashes a separator role or a data attribute.
  return page.locator('.dv-sash');
}

async function bounds(locator: Locator) {
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  if (!box) throw new Error(`No bounding box for ${locator}`);
  return box;
}

async function splitRatio(page: Page) {
  const [chat, agents] = await Promise.all([bounds(panel(page, 'chat')), bounds(panel(page, 'agents'))]);
  return chat.width / (chat.width + agents.width);
}

// Dockview may wrap the root in single-child branches; find the two-way split that holds Chat.
function chatSplit(node: SerializedDockview['grid']['root']): number | undefined {
  if (!Array.isArray(node.data)) return undefined;
  if (node.data.length === 1) return chatSplit(node.data[0]);
  if (node.data.length !== 2) return undefined;
  const [left, right] = node.data;
  if (!left.size || !right.size || Array.isArray(left.data) || !left.data.views.includes('chat')) return undefined;
  return left.size / (left.size + right.size);
}

function hasChatAndDiff(node: SerializedDockview['grid']['root']): boolean {
  return Array.isArray(node.data) ? node.data.some(hasChatAndDiff)
    : node.data.views.includes('chat') && node.data.views.includes('diff');
}

test.afterEach(async () => {
  for (const app of apps) await app.close().catch(() => {});
  apps.clear();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
});

test('template switch and relaunch restore the layout', async () => {
  const profile = await setup();
  const { app, page } = await launch(profile);
  await expect(panel(page, 'office')).toBeVisible();
  await chooseTemplate(page, 'Simple');
  await expect(tab(page, 'Office')).toHaveCount(0);
  const beforeResize = await splitRatio(page);
  const sash = await bounds(splitter(page));
  const x = sash.x + sash.width / 2;
  const y = sash.y + sash.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 120, y, { steps: 12 });
  await page.mouse.up();
  const resized = await splitRatio(page);
  expect(beforeResize - resized).toBeGreaterThan(0.02);

  await expect.poll(async () => {
    const grid = await persistedGrid(app);
    const split = grid && chatSplit(grid.root);
    if (!split) return Infinity;
    return Math.abs(split - resized);
  }).toBeLessThanOrEqual(0.02);

  const restored = await relaunch(app, profile);
  // The restored dock mounts after the first snapshot; until then the panels have no box.
  await expect.poll(async () => Math.abs(await splitRatio(restored.page).catch(() => Infinity) - resized)).toBeLessThanOrEqual(0.02);
  await expect(tab(restored.page, 'Office')).toHaveCount(0);
  await expect(panel(restored.page, 'office')).toHaveCount(0);
});

test('saved layout survives renderer reload', async () => {
  const { app, page } = await launch(await setup());
  await chooseTemplate(page, 'Simple');
  await expect(tab(page, 'Office')).toHaveCount(0);
  await button(page, 'Layout').click();
  await button(page, 'Save as…').click();
  const dialog = page.getByRole('dialog', { name: 'Save as…', exact: true });
  await dialog.getByRole('textbox', { name: 'Layout name', exact: true }).fill('Focus');
  await button(dialog, 'Save').click();
  await expect(dialog).toHaveCount(0);

  await chooseTemplate(page, 'Mixed');
  await expect.poll(async () => (await snapshot(app)).currentLayout).toEqual({ template: 'mixed' });
  await page.reload();
  await expect(panel(page, 'office')).toBeVisible();
  await button(page, 'Layout').click();
  const focus = button(page.getByRole('group', { name: 'Focus', exact: true }), 'Focus');
  await focus.click();
  await expect(button(page, 'Layout')).toHaveAttribute('aria-expanded', 'false');
  await expect(tab(page, 'Office')).toHaveCount(0);

  await button(page, 'Layout').click();
  await expect(focus).toHaveAttribute('aria-current', 'true');
  await button(page, 'Reopen Office').click();
  await expect(panel(page, 'office')).toBeVisible();
});

for (const action of ['reload', 'quit'] as const) {
  test(`the final debounced layout survives ${action}`, async () => {
    const profile = await setup();
    const { app, page } = await launch(profile);
    await chooseTemplate(page, 'Simple');
    await expect.poll(async () => (await snapshot(app)).currentLayout).toEqual({ template: 'simple' });

    // Freeze renderer timers before the edit so the debounce cannot win the race.
    await page.clock.install();
    const now = await page.evaluate(() => Date.now());
    await page.clock.pauseAt(now + 1000);
    await button(tab(page, 'Chat'), 'Close Chat').evaluate((close: HTMLButtonElement) => close.click());
    await expect(tab(page, 'Chat')).toHaveCount(0);
    expect((await snapshot(app)).currentLayout).toEqual({ template: 'simple' });

    const reopened = action === 'quit' ? (await relaunch(app, profile)).page : page;
    if (action === 'reload') {
      await page.reload();
      await page.clock.resume();
    }
    await expect(panel(reopened, 'agents')).toBeVisible();
    await expect(tab(reopened, 'Chat')).toHaveCount(0);
    await expect(tab(reopened, 'Office')).toHaveCount(0);
  });
}

test('closed chat panel cannot hide an approval', async () => {
  const profile = await setup();
  const { app, page } = await launch(profile);
  await button(page, 'New session').click();
  const dialog = page.getByRole('dialog', { name: 'New session', exact: true });
  await dialog.getByLabel('Folder', { exact: true }).fill(profile.home);
  await button(dialog, 'Start session').click();
  await expect(dialog).toHaveCount(0);
  await expect(panel(page, 'chat').getByRole('textbox', { name: 'Message', exact: true })).toBeVisible();
  const [session] = (await snapshot(app)).controlled;

  await button(tab(page, 'Chat'), 'Close Chat').click();
  await expect(tab(page, 'Chat')).toHaveCount(0);
  await expect(panel(page, 'chat')).toHaveCount(0);
  // The composer is gone. Submit through its normal core command while Chat is closed.
  await page.evaluate(sessionId => window.core!.send({ type: 'ctlSend', sessionId, text: 'make a file' }), session.id);

  const badge = button(page, '1 pending approval');
  await expect(badge).toBeVisible();
  await expect(panel(page, 'chat')).toHaveCount(0);
  await badge.click();
  const chat = panel(page, 'chat');
  const card = chat.getByRole('group', { name: /Approval needed/ });
  await expect(card).toBeVisible();
  await button(card, 'Allow').click();
  await expect(card).toHaveCount(0);
  await expect(badge).toHaveCount(0);
  await expect(chat.getByText(/Turn finished/)).toBeVisible();
});

test('drag a panel into another group', async () => {
  const profile = await setup();
  const { app, page } = await launch(profile);
  await chooseTemplate(page, 'Mixed');
  await expect(tab(chatTabs(page), 'Diff')).toHaveCount(0);
  const sourceTab = tab(page, 'Diff');
  await sourceTab.scrollIntoViewIfNeeded();
  const source = await bounds(sourceTab);
  const target = await bounds(panel(page, 'chat'));
  const x = target.x + target.width / 2;
  const y = target.y + target.height / 2;
  const point = { x: source.x + source.width / 4, y: source.y + source.height / 2 };
  expect(await sourceTab.evaluate((el, { x, y }) => el.contains(document.elementFromPoint(x, y)), point)).toBe(true);
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  await page.mouse.move(x, y, { steps: 20 });
  // Chromium can require a second move over the drop target to deliver dragover.
  await page.mouse.move(x + 1, y);
  await page.mouse.up();
  await expect(tab(chatTabs(page), 'Diff')).toBeVisible();
  await expect.poll(async () => {
    const grid = await persistedGrid(app);
    return grid !== undefined && hasChatAndDiff(grid.root);
  }).toBe(true);

  const restored = await relaunch(app, profile);
  await expect(tab(chatTabs(restored.page), 'Diff')).toBeVisible();
});
