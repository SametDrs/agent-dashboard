import { expect, test, type Locator, type Page } from '@playwright/test';
import { rm } from 'node:fs/promises';
import type { ClientMsg, OfficeFurniture, OfficeLayout, ServerMsg } from '../shared/types';
import type { Rotation } from '../ui/src/office/atlas';
import { canPlace } from '../ui/src/office/editModel';
import { bundledCatalog } from '../ui/src/office/floor';
import { buildFloor } from '../ui/src/office/layout';
import { makeFixtureHome, makeUserData } from './fixtureHome';
import { fixtureHome, launchApp } from './shots/launch';

// Template floors are 24 columns wide with walls on the outer ring; the row count follows the desk count.
const cols = 24;
const closers: Array<() => Promise<void>> = [];

test.afterEach(async () => {
  for (const close of closers.splice(0)) await close().catch(() => {});
});

async function open(reuse?: { home: string; userData: string }) {
  const launched = await launchApp({ fixture: 'office', ...reuse });
  closers.push(launched.close);
  return launched;
}

/** Sends ctl requests through the renderer's core port and returns the replies. */
async function ctl(page: Page, messages: Array<Record<string, unknown>>): Promise<Array<Extract<ServerMsg, { type: 'ctlReply' }>>> {
  return page.evaluate(async items => {
    const core = window.core!;
    let requestId = 30_000 + Math.floor(Math.random() * 10_000);
    const replies: Array<Extract<ServerMsg, { type: 'ctlReply' }>> = [];
    for (const item of items) {
      const message = { ...item, requestId: ++requestId } as ClientMsg & { requestId: number };
      replies.push(await new Promise((resolve, reject) => {
        const unsubscribe = core.onMessage(reply => {
          if (reply.type !== 'ctlReply' || reply.requestId !== message.requestId) return;
          clearTimeout(timeout);
          unsubscribe();
          if (reply.ok) resolve(reply);
          else reject(new Error(`${message.type} failed: ${reply.error}`));
        });
        const timeout = setTimeout(() => { unsubscribe(); reject(new Error(`${message.type} timed out`)); }, 10_000);
        core.send(message);
      }));
    }
    return replies;
  }, messages);
}

/** One Claude session in the fixture home; with `role`, a Summarizer (agy) subagent spawned from it. */
async function seed(page: Page, role = false) {
  const home = fixtureHome(page);
  const [created] = await ctl(page, [{ type: 'ctlCreate', provider: 'claude', cwd: home, model: null, effort: null, permissionMode: 'ask' }]);
  await ctl(page, [{ type: 'ctlSend', sessionId: created.sessionId, text: 'Check the build' }]);
  if (!role) return;
  await ctl(page, [{ type: 'ctlRoleSave', id: null, role: {
    name: 'Summarizer', provider: 'agy', model: 'gemini-3.8-flash-low', effort: null, instructions: '',
    allowedTools: null, permissionMode: 'ask', workingFolder: 'shared', appearanceId: 'a2',
  } }, { type: 'ctlRoleSpawn', sessionId: created.sessionId, role: 'Summarizer', task: 'Summarize the notes' }]);
}

async function storedLayout(page: Page): Promise<OfficeLayout | null> {
  const home = fixtureHome(page).toLowerCase();
  const [list] = await ctl(page, [{ type: 'ctlWorkspaceList' }]);
  const workspace = list.workspaces!.find(item => item.path.toLowerCase() === home) ?? list.workspaces![0];
  const [reply] = await ctl(page, [{ type: 'ctlOfficeGet', workspaceId: workspace.id }]);
  return reply.officeLayout ?? null;
}

async function showOffice(page: Page) {
  await page.getByRole('button', { name: /^Layout$/ }).click();
  await page.getByRole('button', { name: /^Office$/ }).click();
  const office = page.locator('[data-panel="office"]');
  await expect(office).toBeVisible();
  return office;
}

async function startEdit(office: Locator) {
  const edit = office.getByRole('button', { name: 'Edit floor', exact: true });
  await expect(edit).toBeEnabled();
  await edit.click();
  await expect(office.getByRole('toolbar', { name: 'Floor editor' })).toBeVisible();
}

const items = (office: Locator) => office.getByRole('list', { name: 'Floor furniture' }).getByRole('button');

/** The draft layout rebuilt from the hidden furniture list (template tiles: walls on the outer ring). */
async function draftLayout(office: Locator): Promise<OfficeLayout> {
  const kinds = new Map(Object.entries(bundledCatalog.furniture).map(([kind, def]) => [def.names.en, kind]));
  const furniture: OfficeFurniture[] = (await items(office).allTextContents()).map(text => {
    const match = /^(.+) · (\S+) \((\d+), (\d+)\) (\d+)°$/u.exec(text.trim())!;
    const id = match[2];
    const use = /^(main|role):/u.test(id) ? id as OfficeFurniture['use'] : undefined;
    return { id, kind: kinds.get(match[1])!, x: Number(match[3]), y: Number(match[4]), rot: Number(match[5]) as Rotation, ...use ? { use } : {} };
  });
  const rows = furniture.find(item => item.kind === 'door')!.y + 1;
  let tiles = '';
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) tiles += x === 0 || y === 0 || x === cols - 1 || y === rows - 1 ? 'w' : 'f';
  return { v: 1, cols, rows, tiles, palette: [], paint: [], furniture, appearances: {} };
}

/** A free floor tile where a sofa fits in both rotations (so a plant fits too), away from the door. */
function freeTile(layout: OfficeLayout): { x: number; y: number } {
  for (let y = layout.rows - 3; y > 1; y--) {
    for (let x = 2; x < layout.cols - 2; x++) {
      if ([0, 90].every(rot => canPlace(layout, bundledCatalog, { kind: 'sofa', x, y, rot: rot as Rotation }))) return { x, y };
    }
  }
  throw new Error('no free tile');
}
const toolbar = (office: Locator) => office.getByRole('toolbar', { name: 'Floor editor' });

/** Moves the keyboard cursor to a tile and presses Enter (places or paints there). */
async function applyAt(office: Locator, x: number, y: number) {
  const { rows } = await draftLayout(office);
  const canvas = office.getByRole('img');
  await canvas.focus();
  // Arrows clamp at the edge, so pressing left and up long enough lands on (0, 0) wherever the cursor was.
  for (let i = 0; i < cols; i++) await canvas.press('ArrowLeft');
  for (let i = 0; i < rows; i++) await canvas.press('ArrowUp');
  let at = { x: 0, y: 0 };
  while (at.x !== x) { const step = x > at.x ? 1 : -1; await canvas.press(step > 0 ? 'ArrowRight' : 'ArrowLeft'); at = { ...at, x: at.x + step }; }
  while (at.y !== y) { const step = y > at.y ? 1 : -1; await canvas.press(step > 0 ? 'ArrowDown' : 'ArrowUp'); at = { ...at, y: at.y + step }; }
  await canvas.press('Enter');
}

async function placePlant(office: Locator, x: number, y: number) {
  await office.getByRole('list', { name: 'Furniture' }).getByRole('button', { name: 'Plant', exact: true }).click();
  await applyAt(office, x, y);
  await office.getByRole('img').press('Escape');
}

async function save(office: Locator) {
  await toolbar(office).getByRole('button', { name: 'Save', exact: true }).click();
  await expect(toolbar(office)).toHaveCount(0);
}

test('place, rotate and delete a sofa with undo and redo', async () => {
  // The bundled plant has a single rotation, so the rotatable sofa stands in for it here; the plant is placed in later tests.
  const { page } = await open();
  await seed(page);
  const office = await showOffice(page);
  await startEdit(office);
  const before = await items(office).count();
  const { x, y } = freeTile(await draftLayout(office));

  await office.getByRole('list', { name: 'Furniture' }).getByRole('button', { name: 'Sofa', exact: true }).click();
  await applyAt(office, x, y);
  await office.getByRole('img').press('Escape');
  const sofa = items(office).filter({ hasText: /· f-1 \(/ });
  await expect(sofa).toHaveText(`Sofa · f-1 (${x}, ${y}) 0°`);
  await expect(items(office)).toHaveCount(before + 1);

  await sofa.focus();
  await sofa.press('Enter');
  await expect(sofa).toHaveAttribute('aria-pressed', 'true');
  await sofa.press('r');
  await expect(sofa).toHaveText(`Sofa · f-1 (${x}, ${y}) 90°`);
  await sofa.press('Delete');
  await expect(items(office)).toHaveCount(before);

  // Focus left with the deleted button; the editor keys work from the canvas.
  await office.getByRole('img').focus();
  await page.keyboard.press('Control+z');
  await expect(sofa).toHaveText(/90°$/);
  await page.keyboard.press('Control+z');
  await expect(sofa).toHaveText(/ 0°$/);
  await page.keyboard.press('Control+y');
  await expect(sofa).toHaveText(/90°$/);
  await page.keyboard.press('Control+y');
  await expect(items(office)).toHaveCount(before);
});

test('paint a floor tile and a wall tile', async () => {
  const { page } = await open();
  await seed(page);
  const office = await showOffice(page);
  await startEdit(office);
  const draft = await draftLayout(office);
  const { x, y } = freeTile(draft);
  const wallY = Math.floor(draft.rows / 2);
  await office.getByRole('list', { name: 'Floor paints' }).getByRole('button', { name: 'Dark wood', exact: true }).click();
  await applyAt(office, x, y);
  await office.getByRole('list', { name: 'Wall paints' }).getByRole('button', { name: 'Brick wall', exact: true }).click();
  await applyAt(office, 0, wallY);
  await save(office);

  const layout = (await storedLayout(page))!;
  const at = (tx: number, ty: number) => ty * layout.cols + tx;
  expect(layout.palette[layout.paint[at(x, y)]]).toBe('woodDark');
  expect(layout.tiles[at(x, y)]).toBe('f');
  expect(layout.palette[layout.paint[at(0, wallY)]]).toBe('wallBrick');
  expect(layout.tiles[at(0, wallY)]).toBe('w');
});

test('assigning a desk to a role seats that role\'s agent there', async () => {
  const { page } = await open();
  await seed(page, true);
  const office = await showOffice(page);
  const actors = office.getByRole('list', { name: 'Office actors' });
  await expect(actors.getByRole('button', { name: /^Summarizer · agy$/ })).toBeVisible({ timeout: 15_000 });

  await startEdit(office);
  const draft = await draftLayout(office);
  const desks = buildFloor(draft, bundledCatalog, { providers: [], roleIds: [] }).desks;
  const spareNumber = desks.findIndex(entry => entry.id === 'spare:0') + 1;
  const oldNumber = desks.findIndex(entry => entry.id.startsWith('role:')) + 1;
  expect(spareNumber).toBeGreaterThan(0);
  expect(oldNumber).toBeGreaterThan(0);
  const desk = items(office).filter({ hasText: /· spare:0 \(/ });
  await desk.focus();
  await desk.press('Enter');
  const usedBy = office.getByLabel('Used by', { exact: true });
  const option = usedBy.locator('option', { hasText: 'Role – Summarizer' });
  await usedBy.selectOption((await option.getAttribute('value'))!);
  await save(office);

  // The drawer names the actor's assigned desk (it may be resting in the lounge, so the seat itself can be empty).
  const summarizer = actors.getByRole('button', { name: /^Summarizer · agy$/ });
  await summarizer.focus();
  await summarizer.press('Enter');
  const drawer = office.getByRole('dialog');
  await expect(drawer.getByText(`Desk ${spareNumber}`, { exact: true })).toBeVisible();
  expect(oldNumber).not.toBe(spareNumber);
});

test('walling in the door blocks save', async () => {
  const { page } = await open();
  await seed(page);
  const office = await showOffice(page);
  await startEdit(office);
  const door = (await draftLayout(office)).furniture.find(item => item.kind === 'door')!;
  await office.getByRole('list', { name: 'Wall paints' }).getByRole('button', { name: 'Brick wall', exact: true }).click();
  await applyAt(office, door.x, door.y - 1);
  await expect(office.getByRole('list', { name: 'Issues' }).getByRole('button', { name: /The door is blocked/ })).toBeVisible();
  await expect(toolbar(office).getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await expect(toolbar(office).getByText(/^Blocking issues: \d+$/)).toBeVisible();
});

test('saved layout survives relaunch', async () => {
  const dirs = { home: await makeFixtureHome(), userData: await makeUserData() };
  // The relaunch reuses both folders, so they outlive the first window; remove them at the end.
  closers.push(() => Promise.all([dirs.home, dirs.userData].map(dir => rm(dir, { recursive: true, force: true, maxRetries: 5 })))
    .then(() => {}));
  const first = await open(dirs);
  await seed(first.page);
  let office = await showOffice(first.page);
  await startEdit(office);
  const { x, y } = freeTile(await draftLayout(office));
  await placePlant(office, x, y);
  await save(office);
  expect((await storedLayout(first.page))!.furniture).toContainEqual(expect.objectContaining({ kind: 'plant', x, y }));
  await first.close();

  const second = await open(dirs);
  office = await showOffice(second.page);
  await startEdit(office);
  await expect(items(office).filter({ hasText: `Plant · f-1 (${x}, ${y})` })).toHaveCount(1);
  expect((await storedLayout(second.page))!.furniture).toContainEqual(expect.objectContaining({ kind: 'plant', x, y }));
});

test('reset to template removes the saved layout', async () => {
  const { page } = await open();
  await seed(page);
  const office = await showOffice(page);
  await startEdit(office);
  const { x, y } = freeTile(await draftLayout(office));
  await placePlant(office, x, y);
  await save(office);
  expect(await storedLayout(page)).not.toBeNull();

  await startEdit(office);
  await toolbar(office).getByRole('button', { name: 'Reset to template', exact: true }).click();
  await expect(items(office).filter({ hasText: /· f-1 \(/ })).toHaveCount(0);
  await save(office);
  expect(await storedLayout(page)).toBeNull();
});
