import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { NotifyPayload, TrayState } from '../shared/notifyIpc';
import type { ClientMsg, ServerMsg } from '../shared/types';
import { makeFixtureHome } from './fixtureHome';
import { launchApp, openSettings } from './shots/launch';

const closers: (() => Promise<void>)[] = [];
const dirs: string[] = [];
test.afterEach(async () => {
  await Promise.all(closers.splice(0).map(close => close().catch(() => {})));
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true, maxRetries: 5 })));
});

async function launch(opts: Parameters<typeof launchApp>[0] = {}) {
  const launched = await launchApp(opts);
  closers.push(launched.close);
  return launched;
}

const background = (app: ElectronApplication, value: boolean) =>
  app.evaluate((_electron, forced) => { (globalThis as { __adForceBackground?: boolean }).__adForceBackground = forced; }, value);
const shown = (app: ElectronApplication) =>
  app.evaluate(() => (globalThis as { __adNotifications?: NotifyPayload[] }).__adNotifications ?? []);
const tray = (app: ElectronApplication) =>
  app.evaluate(() => (globalThis as { __adTray?: TrayState }).__adTray?.pending ?? 0);

/** Starts a Claude session through the core protocol (no chat is opened) and sends a message that asks for approval. */
async function startApproval(page: Page, cwd: string) {
  await page.evaluate(async folder => {
    const core = window.core!;
    let requestId = 20_000;
    function request(message: ClientMsg & { requestId: number }): Promise<Extract<ServerMsg, { type: 'ctlReply' }>> {
      return new Promise((resolve, reject) => {
        const unsubscribe = core.onMessage(reply => {
          if (reply.type !== 'ctlReply' || reply.requestId !== message.requestId) return;
          unsubscribe();
          if (reply.ok) resolve(reply);
          else reject(new Error(`${message.type} failed: ${reply.error}`));
        });
        core.send(message);
      });
    }
    const created = await request({ type: 'ctlCreate', requestId: ++requestId, provider: 'claude', cwd: folder, model: null, effort: null, permissionMode: 'ask' });
    await request({ type: 'ctlSend', requestId: ++requestId, sessionId: created.sessionId!, text: 'Create a sample file.' });
  }, cwd);
}

test('approval in background notifies and badges the tray', async () => {
  const { app, page, home } = await launch();
  await background(app, true);
  await startApproval(page, home);
  await expect.poll(() => tray(app)).toBe(1);
  await expect.poll(async () => (await shown(app)).filter(n => n.kind === 'approval')).toHaveLength(1);
});

test('notification click opens the approval chat', async () => {
  const { app, page, home } = await launch();
  await background(app, true);
  await startApproval(page, home);
  await expect.poll(async () => (await shown(app)).length).toBe(1);
  const [note] = await shown(app);
  const approval = page.getByRole('group', { name: /^Approval needed:/ });
  // Close the Chat panel so only the click can bring the approval back.
  await page.getByRole('button', { name: 'Close Chat' }).click();
  await expect(approval).toHaveCount(0);
  await app.evaluate((_electron, id) => (globalThis as unknown as { __adClickNotification: (id: string) => void }).__adClickNotification(id), note!.id);
  await expect(approval).toBeVisible();
});

test('disabled kind does not notify', async () => {
  const { app, page, home } = await launch();
  const dialog = await openSettings(page);
  const approvals = dialog.getByRole('checkbox', { name: 'Approvals' });
  // The switch input is visually hidden; the user clicks its label.
  await approvals.locator('xpath=..').click();
  await expect(approvals).not.toBeChecked();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await background(app, true);
  await startApproval(page, home);
  await expect.poll(() => tray(app)).toBe(1);
  await page.waitForTimeout(1000);
  expect(await shown(app)).toEqual([]);
});

test('focused window shows no notification', async () => {
  const { app, page, home } = await launch();
  await background(app, false);
  await startApproval(page, home);
  await expect.poll(() => tray(app)).toBe(1);
  await page.waitForTimeout(1000);
  expect(await shown(app)).toEqual([]);
});

test('bridge toggle asks for consent and installs into the fake home without flicker', async () => {
  const home = await makeFixtureHome();
  dirs.push(home);
  const ps1 = path.join(home, '.claude', 'statusline.ps1');
  await mkdir(path.dirname(ps1), { recursive: true });
  await writeFile(ps1, '$raw = [Console]::In.ReadToEnd()\nWrite-Output "fake statusline"\n');
  const { page } = await launch({ home });
  const dialog = await openSettings(page);
  const bridge = dialog.getByRole('checkbox', { name: 'Claude statusline bridge' });
  await expect(bridge).not.toBeChecked();
  await bridge.locator('xpath=..').click();
  const consent = page.getByRole('button', { name: 'Enable bridge' });
  await expect(consent).toBeVisible();
  expect(await readFile(ps1, 'utf8')).not.toContain('agent-dashboard');
  await consent.click();
  // Sample the switch until core confirms: once on, it never flips back off.
  const states: boolean[] = [];
  const end = Date.now() + 15_000;
  while (Date.now() < end) {
    states.push(await bridge.isChecked());
    if (states.at(-1) && await bridge.getAttribute('aria-busy') !== 'true' && (await readFile(ps1, 'utf8')).includes('agent-dashboard')) break;
    await page.waitForTimeout(25);
  }
  const firstOn = states.indexOf(true);
  expect(firstOn).toBeGreaterThanOrEqual(0);
  expect(states.slice(firstOn)).not.toContain(false);
  await expect(bridge).toBeChecked();
  await expect(dialog.getByText('Installing…')).toHaveCount(0);
  expect(await readFile(ps1, 'utf8')).toContain('# >>> agent-dashboard');
});
