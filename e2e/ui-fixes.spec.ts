import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { paths } from '../core/src/paths';
import type { ServerMsg } from '../shared/types';
import { makeEmptyHome, makeUserData } from './fixtureHome';

const root = path.join(import.meta.dirname, '..');
const mainEntry = path.join(root, 'out', 'main', 'index.js');
const codexReplay = path.join(import.meta.dirname, 'fixtures', 'codex-model-list.ndjson');
type Snapshot = Extract<ServerMsg, { type: 'snapshot' }>;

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

async function launch({ home, userData }: Profile, codexFixture?: string) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /^(?:GIT_.*|AD_E2E_.*_COMMAND|ELECTRON_RENDERER_URL|ELECTRON_RUN_AS_NODE|PATH|HOME|USERPROFILE|CODEX_HOME|CLAUDE_CONFIG_DIR|GEMINI_CLI_HOME)$/i.test(key)) continue;
    env[key] = value;
  }
  if (codexFixture) {
    env.AD_E2E_CODEX_COMMAND = JSON.stringify([
      process.execPath, path.join(root, 'core', 'test', 'helpers', 'fakeJsonRpc.mjs'), '--fixture', codexFixture,
    ]);
  }
  const app = await electron.launch({
    args: [mainEntry],
    env: { ...env, HOME: home, USERPROFILE: home, PATH: home,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'),
      AD_E2E: '1', AD_E2E_HOME: home, AGENT_DASHBOARD_USER_DATA: userData },
  });
  apps.add(app);
  const page = await app.firstWindow();
  await expect(page.getByRole('img', { name: 'connected', exact: true })).toBeVisible();
  return { app, page };
}

function snapshot(app: ElectronApplication): Promise<Snapshot> {
  return app.evaluate(() => (globalThis as { __coreSnapshot?: () => Promise<Snapshot> }).__coreSnapshot!());
}

test.afterEach(async () => {
  for (const app of apps) await app.close().catch(() => {});
  apps.clear();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

test('new session lists codex models from the CLI and starts with a picked one', async () => {
  const profile = await setup();
  const model = 'test-codex-mini';
  const nativeId = 'ui-fixes-thread';
  const fixture = path.join(profile.home, 'codex-start.ndjson');
  const modelList = await readFile(codexReplay, 'utf8');
  // The probe stops at model/list; the session uses the same replay and opens a thread.
  const threadStart = [
    { dir: 'in', msg: { id: 3, method: 'thread/start' } },
    { dir: 'out', msg: { id: 3, result: { thread: { id: nativeId }, model } } },
  ];
  await writeFile(fixture, `${modelList.trimEnd()}\n${threadStart.map(step => JSON.stringify(step)).join('\n')}\n`);

  const { app, page } = await launch(profile, fixture);
  await page.getByRole('button', { name: 'New session', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New session', exact: true });
  await dialog.getByRole('button', { name: 'Codex', exact: true }).click();
  await dialog.getByLabel('Folder', { exact: true }).fill(profile.home);
  await expect(dialog.getByRole('status')).toHaveText('From the CLI');
  await dialog.getByRole('button', { name: 'Show model options', exact: true }).click();
  const options = dialog.getByRole('listbox', { name: 'Model', exact: true }).getByRole('option');
  await expect(options).toHaveCount(3);
  await options.filter({ hasText: 'Test Codex Mini' }).click();
  await expect(dialog.getByRole('combobox', { name: 'Model', exact: true })).toHaveValue(model);
  await dialog.getByRole('button', { name: 'Start session', exact: true }).click();

  await expect(dialog).toHaveCount(0);
  await expect.poll(async () => (await snapshot(app)).controlled).toMatchObject([
    { provider: 'codex', nativeId, model, status: 'idle' },
  ]);
});

test('limits sit in the sidebar and the header stays one row at 1000x700', async () => {
  const { page } = await launch(await setup());
  await page.setViewportSize({ width: 1000, height: 700 });
  const limits = page.getByRole('complementary').getByRole('region', { name: 'Usage limits', exact: true });
  await expect(limits).toBeInViewport();
  for (const provider of ['Claude', 'Codex', 'agy']) {
    await expect(limits.getByRole('heading', { name: provider, exact: true })).toBeInViewport();
  }

  const header = page.locator('.dashboard-header');
  await expect(header.getByRole('heading', { name: /^(Claude|Codex|agy)(\s|$)/ })).toHaveCount(0);
  const geometry = await header.evaluate(async element => {
    await document.fonts.ready;
    const rows = new Set(Array.from(element.children, child => child.getBoundingClientRect().top));
    return { height: element.getBoundingClientRect().height, rows: rows.size };
  });
  expect(geometry.rows).toBe(1);
  expect(geometry.height).toBeLessThanOrEqual(0.15 * 700);
});

test('sidebar folder filter survives relaunch', async () => {
  const profile = await setup();
  const included = 'included-project';
  const excluded = 'excluded-project';
  const liveDir = paths(profile.home).claudeSessions;
  await mkdir(liveDir, { recursive: true });
  for (const [index, project] of [included, excluded].entries()) {
    const cwd = path.join(profile.home, project);
    await mkdir(cwd);
    // Both synthetic reader sessions use the test worker as their live PID.
    await writeFile(path.join(liveDir, `${index + 1}.json`), JSON.stringify({
      pid: process.pid, sessionId: project, cwd, startedAt: Date.now(),
    }));
  }

  const { app, page } = await launch(profile);
  const sidebar = page.getByRole('complementary');
  const allFolders = sidebar.getByRole('button', { name: 'All folders', exact: true });
  await expect(sidebar.getByRole('button', { name: /^included-project Claude/ })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: /^excluded-project Claude/ })).toBeVisible();
  await allFolders.click();

  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
  const folders = dialog.getByRole('region', { name: 'Sidebar folders', exact: true });
  const selectedFolder = path.join(profile.home, included);
  await folders.getByLabel('Folder path', { exact: true }).fill(selectedFolder);
  await folders.getByRole('button', { name: 'Add', exact: true }).click();
  await expect.poll(async () => (await snapshot(app)).settings.sidebarFolders).toEqual([selectedFolder]);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(sidebar.getByRole('button', { name: '1 folders · 1 hidden', exact: true })).toBeVisible();

  await app.close();
  apps.delete(app);
  const restored = (await launch(profile)).page.getByRole('complementary');
  await expect(restored.getByRole('button', { name: '1 folders · 1 hidden', exact: true })).toBeVisible();
  await expect(restored.getByRole('button', { name: /^included-project Claude/ })).toBeVisible();
  await expect(restored.getByRole('button', { name: /^excluded-project Claude/ })).toHaveCount(0);
});
