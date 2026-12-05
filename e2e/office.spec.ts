import { expect, test, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { ClientMsg, ServerMsg } from '../shared/types';
import { floorTemplate } from '../ui/src/office/floor';
import { fixtureHome, launchApp } from './shots/launch';

const tile = 16;
const closers: Array<() => Promise<void>> = [];

test.afterEach(async () => {
  for (const close of closers.splice(0)) await close().catch(() => {});
});

async function open(): Promise<Page> {
  const { page, close } = await launchApp({ fixture: 'office' });
  closers.push(close);
  return page;
}

/** Creates controlled sessions and sends one message each (fake CLIs replay the office fixtures). */
async function seed(page: Page, sessions: Array<{ provider: 'claude' | 'codex'; cwd: string; text: string }>) {
  await page.evaluate(async items => {
    const core = window.core!;
    let requestId = 20_000;
    function request(message: ClientMsg & { requestId: number }): Promise<Extract<ServerMsg, { type: 'ctlReply' }>> {
      return new Promise((resolve, reject) => {
        const unsubscribe = core.onMessage(reply => {
          if (reply.type !== 'ctlReply' || reply.requestId !== message.requestId) return;
          clearTimeout(timeout);
          unsubscribe();
          if (reply.ok) resolve(reply);
          else reject(new Error(`${message.type} failed: ${reply.error}`));
        });
        const timeout = setTimeout(() => { unsubscribe(); reject(new Error(`${message.type} timed out`)); }, 10_000);
        core.send(message);
      });
    }
    for (const item of items) {
      // The first folder is the fixture home (already a workspace); others must be added first.
      if (item.cwd !== items[0].cwd) await request({ type: 'ctlWorkspaceAdd', requestId: ++requestId, path: item.cwd });
      const created = await request({ type: 'ctlCreate', requestId: ++requestId,
        provider: item.provider, cwd: item.cwd, model: null, effort: null, permissionMode: 'ask' });
      await request({ type: 'ctlSend', requestId: ++requestId, sessionId: created.sessionId!, text: item.text });
    }
  }, sessions);
}

async function showOffice(page: Page) {
  await page.getByRole('button', { name: /^Layout$/ }).click();
  await page.getByRole('button', { name: /^Office$/ }).click();
  const office = page.locator('[data-panel="office"]');
  await expect(office).toBeVisible();
  return office;
}

const actorList = (office: ReturnType<Page['locator']>) => office.getByRole('list', { name: 'Office actors' });

test('office panel shows a character for a started session', async () => {
  const page = await open();
  await seed(page, [{ provider: 'claude', cwd: fixtureHome(page), text: 'Check the build' }]);
  const office = await showOffice(page);
  await expect(actorList(office).getByRole('button')).toHaveCount(1);
  await expect(actorList(office).getByRole('button', { name: / · Claude$/ })).toBeVisible();
  const canvas = office.getByRole('img');
  await expect(canvas).toHaveAttribute('data-settled', 'true', { timeout: 15_000 });
  expect(Number(await canvas.getAttribute('data-frames'))).toBeGreaterThan(0);
});

test('approval bubble opens the approval card in chat', async () => {
  const page = await open();
  const home = fixtureHome(page);
  await seed(page, [{ provider: 'claude', cwd: home, text: 'Check the build' },
    { provider: 'codex', cwd: home, text: 'Review workspace files' }]);
  const office = await showOffice(page);
  const canvas = office.getByRole('img');
  await expect(page.getByRole('button', { name: '1 pending approval' })).toBeVisible();
  await expect(canvas).toHaveAttribute('data-settled', 'true', { timeout: 15_000 });

  // The Codex character sits at its main desk seat; its bubble floats above it.
  const floor = floorTemplate({ providers: ['claude', 'codex', 'agy'], roleIds: [] });
  const desk = floor.desks.find(item => item.id === 'main:codex')!;
  const box = (await canvas.boundingBox())!;
  const shown = box.width / (floor.cols * tile);
  await canvas.click({ position: { x: (desk.seat.x * tile + tile / 2) * shown, y: (desk.seat.y * tile - 20) * shown } });

  const card = page.locator('[data-panel="chat"]').getByRole('group', { name: /^Approval needed/ });
  await expect(card).toBeVisible();
  await expect(office.getByRole('dialog')).toHaveCount(0);
});

test('floor strip switches workspace and back', async () => {
  const page = await open();
  const home = fixtureHome(page);
  const lab = path.join(home, 'lab');
  await mkdir(lab, { recursive: true });
  await seed(page, [{ provider: 'claude', cwd: home, text: 'Check the build' },
    { provider: 'codex', cwd: lab, text: 'Review workspace files' }]);
  const office = await showOffice(page);
  const strip = office.getByRole('navigation', { name: 'Office floors' });
  await expect(strip.getByRole('button')).toHaveCount(2);
  const second = strip.getByRole('button', { name: /^lab,/ });
  const first = strip.getByRole('button').filter({ hasNot: page.getByText('lab', { exact: true }) });
  const list = actorList(office);

  await first.click();
  await expect(first).toHaveAttribute('aria-current', 'true');
  await expect(list.getByRole('button')).toHaveCount(1);
  await expect(list.getByRole('button', { name: / · Claude$/ })).toBeVisible();

  await second.click();
  await expect(second).toHaveAttribute('aria-current', 'true');
  await expect(first).not.toHaveAttribute('aria-current', 'true');
  await expect(list.getByRole('button')).toHaveCount(1);
  await expect(list.getByRole('button', { name: / · Codex$/ })).toBeVisible();

  await first.click();
  await expect(first).toHaveAttribute('aria-current', 'true');
  await expect(list.getByRole('button', { name: / · Claude$/ })).toBeVisible();
});

test('closing the office panel stops drawing', async () => {
  const page = await open();
  await seed(page, [{ provider: 'claude', cwd: fixtureHome(page), text: 'Check the build' }]);
  const office = await showOffice(page);
  const canvas = office.getByRole('img');
  await expect(canvas).toHaveAttribute('data-settled', 'true', { timeout: 15_000 });
  const handle = await canvas.elementHandle();
  expect(Number(await handle!.getAttribute('data-frames'))).toBeGreaterThan(0);

  await page.getByRole('tab', { name: 'Office', exact: true }).getByRole('button', { name: 'Close Office', exact: true }).click();
  await expect(page.locator('[data-panel="office"]')).toHaveCount(0);
  const before = await handle!.getAttribute('data-frames');
  await page.waitForTimeout(1000);
  expect(await handle!.getAttribute('data-frames')).toBe(before);
});

test('a background office tab stops drawing and resumes when shown', async () => {
  const page = await open();
  await seed(page, [{ provider: 'claude', cwd: fixtureHome(page), text: 'Check the build' }]);
  const office = await showOffice(page);
  const canvas = office.getByRole('img');
  await expect(canvas).toHaveAttribute('data-settled', 'true', { timeout: 15_000 });
  const handle = await canvas.elementHandle();
  const officeTab = page.getByRole('tab', { name: 'Office', exact: true });

  // The office template leaves Limits closed; reopening it adds a tab to the active office group.
  await page.getByRole('button', { name: /^Layout$/ }).click();
  await page.getByRole('button', { name: 'Reopen Limits', exact: true }).click();
  await expect(page.locator('[data-panel="limits"]')).toBeVisible();
  await expect(officeTab).toHaveAttribute('aria-selected', 'false');
  await expect(office).toBeHidden();
  const before = Number(await handle!.getAttribute('data-frames'));
  await page.waitForTimeout(1000);
  expect(Number(await handle!.getAttribute('data-frames'))).toBe(before);

  await officeTab.click();
  await expect(office).toBeVisible();
  // The same canvas comes back, so the panel stayed mounted while it was in the background.
  expect(await handle!.evaluate(element => element.isConnected)).toBe(true);
  await expect.poll(async () => Number(await handle!.getAttribute('data-frames'))).toBeGreaterThan(before);
});
