import { expect, test, type Page } from '@playwright/test';
import { mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { launchApp } from './launch';
import { SCENES, resetScene, type Scene } from './scenes';

export const SHOT_SIZES = [[1400, 900], [1000, 700], [760, 500]] as const;
export const SHOT_LANGS = ['en', 'tr'] as const;
export const SHOT_THEMES = ['dark', 'light'] as const;

type Lang = typeof SHOT_LANGS[number];
type Theme = typeof SHOT_THEMES[number];
type Size = typeof SHOT_SIZES[number];
type Variant = { lang: Lang; theme: Theme };
export const SHOT_MATRIX: readonly Variant[] = [{ lang: 'en', theme: 'dark' }, { lang: 'tr', theme: 'dark' }, { lang: 'en', theme: 'light' }];
const root = path.resolve(import.meta.dirname, '../..');
const out = path.resolve(root, process.env.SHOTS_DIR || 'shots');

function fileName(scene: string, [width, height]: Size, lang: Lang, theme: Theme = 'dark') {
  return `${scene}-${width}x${height}-${lang}${theme === 'light' ? '-light' : ''}.png`;
}

/** `SHOTS_THEMES=dark` (comma list) limits the matrix; unset or empty runs the whole matrix. */
function selectedMatrix(): readonly Variant[] {
  const raw = process.env.SHOTS_THEMES?.trim();
  if (!raw) return SHOT_MATRIX;
  const names = raw.split(',').map(name => name.trim());
  const unknown = names.filter(name => !(SHOT_THEMES as readonly string[]).includes(name));
  if (unknown.length) throw new Error(`Unknown screenshot themes: ${unknown.join(', ')}`);
  return SHOT_MATRIX.filter(variant => names.includes(variant.theme));
}

function selectedScenes() {
  if (!process.env.SHOTS_SCENES) return SCENES;
  const names = process.env.SHOTS_SCENES.split(',').map(name => name.trim());
  const unknown = names.filter(name => !SCENES.some(scene => scene.name === name));
  if (unknown.length) throw new Error(`Unknown screenshot scenes: ${unknown.join(', ')}`);
  return SCENES.filter(scene => names.includes(scene.name));
}

async function emptyOutput() {
  await mkdir(out, { recursive: true });
  const output = await realpath(out);
  const repo = await realpath(root);
  const relative = path.relative(output, repo);
  if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))) {
    throw new Error('SHOTS_DIR must not be the repository or one of its parent directories');
  }
  const entries = await readdir(output, { withFileTypes: true });
  if (entries.some(entry => !entry.isFile() || !/^(?:index\.json|[\w-]+-\d+x\d+-(?:en|tr)(?:-light)?\.png)$/.test(entry.name))) {
    throw new Error('SHOTS_DIR must be dedicated to screenshot output');
  }
  await Promise.all(entries.map(entry => rm(path.join(output, entry.name))));
}

async function runScene(page: Page, scene: Scene, sizes: readonly Size[], lang: Lang, dir: string, theme: Theme = 'dark') {
  try {
    if (!scene.onboarding) await resetScene(page);
    await page.setViewportSize({ width: sizes[0][0], height: sizes[0][1] });
    await scene.run(page);
    const rows = [];
    for (const size of sizes) {
      const [width, height] = size;
      await page.setViewportSize({ width, height });
      await scene.beforeShot?.(page, size);
      // Measured with main scrolled to the top and before any scroll below, so a scrolled view cannot pass the dock checks.
      const metrics = await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        const main = document.querySelector('main');
        if (!main) throw new Error('Missing main');
        const header = document.querySelector('.dashboard-header');
        if (!header) throw new Error('Missing .dashboard-header');
        const dock = document.querySelector('.dock-host');
        if (!dock) throw new Error('Missing .dock-host');
        const scrollTop = main.scrollTop;
        main.scrollTop = 0;
        const wide = (element: Element) => element.scrollWidth > element.clientWidth;
        const { scrollWidth, clientWidth, scrollHeight, clientHeight } = document.documentElement;
        const chatLog = document.querySelector('.chatscroll');
        const result = {
          chatLogHeight: chatLog ? chatLog.getBoundingClientRect().height : null,
          dockTop: dock.getBoundingClientRect().top,
          dockHeight: dock.getBoundingClientRect().height,
          headerHeight: header.getBoundingClientRect().height,
          overflowX: scrollWidth > clientWidth || wide(main) || wide(header) || wide(dock),
          overflowY: scrollHeight > clientHeight,
        };
        main.scrollTop = scrollTop;
        return result;
      });
      // Keep the office canvas in view at small sizes.
      if (scene.name.startsWith('office')) {
        const canvas = page.locator('[data-panel="office"] canvas');
        await canvas.scrollIntoViewIfNeeded();
        await expect(canvas, fileName(scene.name, size, lang, theme)).toBeInViewport();
        // An idle actor can start walking to the lounge after the scene settled; wait for it again per shot.
        await expect(canvas, fileName(scene.name, size, lang, theme)).toHaveAttribute('data-settled', 'true', { timeout: 15_000 });
      }
      const file = fileName(scene.name, size, lang, theme);
      // Allow and Deny of the pending approval are reachable without scrolling (760x500 hid the Allow row).
      if (scene.name === 'chat-approval') {
        const hidden = await page.evaluate(() => {
          const box = document.querySelector('.chat-approvals');
          const card = box?.querySelector('.approval');
          if (!box || !card) return ['missing approval'];
          const area = box.getBoundingClientRect();
          return [...card.querySelectorAll<HTMLButtonElement>('.cbar .btn')].flatMap(button => {
            const r = button.getBoundingClientRect();
            const inside = r.height > 0 && r.top >= area.top - 0.5 && r.bottom <= area.bottom + 0.5 && r.bottom <= window.innerHeight;
            return inside ? [] : [`${button.textContent}: ${Math.round(r.top)}-${Math.round(r.bottom)} outside ${Math.round(area.top)}-${Math.round(area.bottom)}`];
          });
        });
        expect(hidden, file).toEqual([]);
        await expect(page.locator('.chat-approvals .approval .cbar .btn-danger'), file).toBeVisible();
      }
      if (scene.name === 'start' && width <= 760) {
        expect(metrics.overflowY, file).toBe(false);
        expect(await page.locator('.dock-host').evaluate(dock => dock.clientHeight), file).toBeGreaterThan(0);
      }
      await page.screenshot({ path: path.join(dir, file), animations: 'disabled', scale: 'css' });
      rows.push({ scene: scene.name, file, width, height, lang, theme, ...metrics });
    }
    return rows;
  } catch (cause) {
    throw new Error(`Screenshot scene "${scene.name}" failed: ${String(cause)}`, { cause });
  }
}

test('writes every scene at every size, language and theme', async () => {
  const scenes = selectedScenes();
  await emptyOutput();
  const rows = [];
  const matrix = selectedMatrix();
  for (const { lang, theme } of matrix) {
    let shared: Awaited<ReturnType<typeof launchApp>> | undefined;
    try {
      for (const scene of scenes) {
        const isolated = scene.fixture || scene.onboarding;
        const app = isolated ? await launchApp({ lang, theme, fixture: scene.fixture, onboarding: scene.onboarding }) : (shared ??= await launchApp({ lang, theme }));
        try {
          rows.push(...await runScene(app.page, scene, SHOT_SIZES, lang, out, theme));
        } finally {
          if (isolated) await app.close();
        }
      }
    } finally {
      await shared?.close();
    }
  }
  const index = path.join(out, 'index.json');
  await writeFile(index, `${JSON.stringify(rows, null, 2)}\n`);

  const expected = matrix.flatMap(({ lang, theme }) => scenes.flatMap(({ name }) =>
    SHOT_SIZES.map(size => ({ scene: name, file: fileName(name, size, lang, theme), width: size[0], height: size[1], lang, theme }))));
  const recorded: typeof rows = JSON.parse(await readFile(index, 'utf8'));
  expect(recorded).toEqual(expected.map(row => expect.objectContaining({
    ...row, headerHeight: expect.any(Number), dockTop: expect.any(Number), dockHeight: expect.any(Number), overflowX: expect.any(Boolean), overflowY: expect.any(Boolean),
  })));
  for (const { scene, file, width, height, headerHeight, dockTop, dockHeight, overflowX, chatLogHeight } of recorded) {
    expect(overflowX, file).toBe(false);
    expect(dockHeight, file).toBeGreaterThan(0);
    expect(dockTop, file).toBeLessThan(height - 120);
    // At 1000x700 the header stays short: one tab row on the empty start screen (<= 15%); with an open session and a
    // pending badge (chat-approval) two rows, workspaces and sessions (<= 17%; three wrapped rows were 31%).
    if (width === 1000 && height === 700 && scene === 'start') expect(headerHeight, file).toBeLessThanOrEqual(0.15 * height);
    if (width === 1000 && height === 700 && scene === 'chat-approval') expect(headerHeight, file).toBeLessThanOrEqual(0.17 * height);
    // A pending approval must not squeeze the message list: at least about two lines stay visible (was ~30 px).
    if (scene === 'chat-approval') expect(chatLogHeight, file).toBeGreaterThanOrEqual(70);
  }
  expect((await readdir(out)).filter(file => file.endsWith('.png')).sort()).toEqual(expected.map(row => row.file).sort());
  for (const { file, width, height } of expected) {
    const png = await readFile(path.join(out, file));
    expect(png.length, file).toBeGreaterThan(10 * 1024);
    expect([png.readUInt32BE(16), png.readUInt32BE(20)], file).toEqual([width, height]);
  }
});

test('fails loudly on a broken scene', async ({}, testInfo) => {
  const dir = testInfo.outputPath('broken-scene');
  const broken: Scene = {
    name: 'broken-scene',
    async run(page) {
      await page.locator('#missing-shot-fixture').waitFor({ state: 'visible', timeout: 500 });
    },
  };
  await mkdir(dir, { recursive: true });
  const { page, close } = await launchApp();
  try {
    await expect(runScene(page, broken, [SHOT_SIZES[0]], 'en', dir)).rejects.toThrow(/Screenshot scene "broken-scene" failed:[\s\S]*missing-shot-fixture/);
    expect(await readdir(dir)).toEqual([]);
  } finally {
    await close();
  }
});
