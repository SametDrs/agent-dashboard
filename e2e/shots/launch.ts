import { _electron as electron, expect, type ElectronApplication, type Page } from '@playwright/test';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_SETTINGS, type ThemePref } from '../../shared/types';
import { makeFixtureHome, makeUserData } from '../fixtureHome';

const root = path.resolve(import.meta.dirname, '../..');
const helpers = path.join(root, 'core', 'test', 'helpers');
const replays = path.join(root, 'e2e', 'fixtures');
const homes = new WeakMap<Page, string>();

function fakeCommand(helper: string, fixture: string) {
  return JSON.stringify([process.execPath, path.join(helpers, helper), '--fixture', fixture]);
}

export async function openSettings(page: Page) {
  await page.getByRole('button', { name: /Settings|Ayarlar/ }).click();
  const dialog = page.getByRole('dialog', { name: /^(Settings|Ayarlar)$/ });
  await expect(dialog).toBeVisible();
  return dialog;
}

export function fixtureHome(page: Page): string {
  const home = homes.get(page);
  if (!home) throw new Error('No fixture home for this screenshot window');
  return home;
}

/** `home` and `userData` reuse existing folders (a relaunch); the caller then owns and removes them. */
export async function launchApp(opts?: { lang?: 'en' | 'tr'; theme?: ThemePref; fixture?: 'office'; onboarding?: boolean; wizard?: boolean; home?: string; userData?: string }): Promise<{
  app: ElectronApplication; page: Page; home: string; userData: string; close(): Promise<void>;
}> {
  const home = opts?.home ?? await makeFixtureHome();
  let userData: string | undefined = opts?.userData;
  const owned = (dir: string | undefined) => dir !== opts?.home && dir !== opts?.userData ? dir : undefined;
  let app: ElectronApplication | undefined;
  let closing: Promise<void> | undefined;
  function close() {
    return closing ??= (async () => {
      try {
        await app?.close();
      } finally {
        await Promise.all([home, userData].map(owned).map(dir => dir && rm(dir, { recursive: true, force: true, maxRetries: 5 })));
      }
    })();
  }

  try {
    userData ??= await makeUserData();
    const gitConfig = path.join(home, 'gitconfig');
    await writeFile(gitConfig, '');
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined || /^(?:GIT_.*|AD_E2E_.*_COMMAND|ELECTRON_RENDERER_URL|ELECTRON_RUN_AS_NODE|PATH|HOME|USERPROFILE|CODEX_HOME|CLAUDE_CONFIG_DIR|GEMINI_CLI_HOME)$/i.test(key)) continue;
      env[key] = value;
    }
    const office = opts?.fixture === 'office';
    app = await electron.launch({
      args: [path.join(root, 'out', 'main', 'index.js')],
      env: {
        ...env,
        HOME: home, USERPROFILE: home, PATH: home,
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: gitConfig,
        AD_E2E: '1', AD_E2E_HOME: home, AGENT_DASHBOARD_USER_DATA: userData,
        AD_E2E_CLAUDE_COMMAND: fakeCommand('fakeClaude.mjs', office ? path.join(replays, 'office-claude.ndjson')
          : path.join(root, 'core', 'test', 'fixtures', 'claude-stream', 'approval-allow.ndjson')),
        AD_E2E_CODEX_COMMAND: fakeCommand('fakeJsonRpc.mjs', path.join(replays, office ? 'codex-stop.ndjson' : 'codex-model-list.ndjson')),
        AD_E2E_ONBOARDING: opts?.onboarding ? '1' : '0',
        ...(opts?.onboarding ? {} : { AD_E2E_AGY_COMMAND: fakeCommand('fakeJsonRpc.mjs', path.join(replays, office ? 'agy-mcp.ndjson' : 'agy-stop.ndjson')) }),
      },
    });
    const page = await app.firstWindow();
    homes.set(page, home);
    await expect(page.locator('.ws')).toHaveText('connected');
    await expect(page.locator('[data-panel="office"]')).toBeVisible();
    const lang = opts?.lang ?? 'en';
    // `wizard: false` relaunches an onboarded profile without --skip-onboarding: no wizard is expected.
    if (opts?.onboarding && opts.wizard !== false) {
      await expect(page.getByRole('dialog', { name: 'Agent Dashboard' })).toBeVisible();
      const theme = opts.theme ?? 'dark';
      await page.evaluate(settings => window.core!.send({ type: 'settings', settings }), { ...DEFAULT_SETTINGS, language: lang, theme });
      await expect(page.locator('html')).toHaveAttribute('lang', lang);
      if (theme !== 'system') await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      return { app, page, home, userData, close };
    }
    const settings = await openSettings(page);
    // Theme first: its label is still English before the language changes.
    const theme = opts?.theme ?? 'dark';
    await settings.getByLabel('Theme', { exact: true }).selectOption(theme);
    if (theme !== 'system') await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await settings.getByLabel('Language', { exact: true }).selectOption(lang);
    await expect(page.locator('html')).toHaveAttribute('lang', lang);
    await settings.getByRole('button', { name: /^(Close|Kapat)$/ }).click();
    await expect(settings).toHaveCount(0);
    return { app, page, home, userData, close };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
