import { expect, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { ClientMsg, ServerMsg } from '../../shared/types';
import { fixtureHome, openSettings } from './launch';

export interface Scene {
  name: string;
  fixture?: 'office';
  onboarding?: boolean;
  run(page: Page): Promise<void>;
  /** Runs after each viewport resize, before the metrics and the screenshot. */
  beforeShot?(page: Page, size: readonly [number, number]): Promise<void>;
}

const newSession = /^(New session|Yeni oturum)$/;
const layoutButton = (page: Page) => page.getByRole('button', { name: /^(Layout|Yerleşim)$/ });
const sidebarFolders = ['C:/demo/frontend', 'C:/demo/backend'];

export async function resetScene(page: Page): Promise<void> {
  const settings = page.getByRole('dialog', { name: /^(Settings|Ayarlar)$/ });
  for (const path of sidebarFolders) {
    const row = settings.getByRole('listitem').filter({ hasText: path });
    if (await row.count()) await row.getByRole('button', { name: /^(Remove|Kaldır):/ }).click();
  }
  if (await page.getByRole('dialog', { name: newSession }).getByRole('combobox', { expanded: true }).count()) {
    await page.keyboard.press('Escape');
  }
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(layoutButton(page)).toHaveAttribute('aria-expanded', 'false');
  // Move off the previous control so its hover state does not carry over.
  await page.mouse.move(0, 0);
}

async function pickProvider(page: Page, provider: 'Claude' | 'Codex' | 'agy') {
  await page.getByRole('button', { name: newSession }).click();
  const dialog = page.getByRole('dialog', { name: newSession });
  const button = dialog.getByRole('button', { name: provider, exact: true });
  await expect(button, `${provider} is unavailable in New session with its e2e command override`).toBeEnabled();
  await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.getByRole('status').filter({ hasNotText: /^(Loading model list…|Model listesi yükleniyor…)$/ })).toBeVisible();
  return dialog;
}

export async function seedOffice(page: Page, opts: { codexCwd?: string; role?: boolean } = {}) {
  const home = fixtureHome(page);
  await page.evaluate(async ({ cwd, codexCwd, role }) => {
    const core = window.core!;
    let requestId = 10_000;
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
    const create = (provider: 'claude' | 'codex', folder: string) => request({ type: 'ctlCreate', requestId: ++requestId,
      provider, cwd: folder, model: null, effort: null, permissionMode: 'ask' });

    if (codexCwd !== cwd) await request({ type: 'ctlWorkspaceAdd', requestId: ++requestId, path: codexCwd });
    const claude = await create('claude', cwd);
    const codex = await create('codex', codexCwd);
    await request({ type: 'ctlSend', requestId: ++requestId, sessionId: claude.sessionId!, text: 'Check the build' });
    await request({ type: 'ctlSend', requestId: ++requestId, sessionId: codex.sessionId!, text: 'Review workspace files' });
    if (!role) return;
    await request({ type: 'ctlRoleSave', requestId: ++requestId, id: null, role: {
      name: 'Summarizer', provider: 'agy', model: 'gemini-3.8-flash-low', effort: null, instructions: '',
      allowedTools: null, permissionMode: 'ask', workingFolder: 'shared', appearanceId: 'a2',
    } });
    await request({ type: 'ctlRoleSpawn', requestId: ++requestId, sessionId: claude.sessionId!,
      role: 'Summarizer', task: 'Summarize the notes' });
  }, { cwd: home, codexCwd: opts.codexCwd ?? home, role: opts.role ?? true });
}

export async function echoInTerminal(page: Page) {
  const input = page.locator('.pty-host:visible .xterm-helper-textarea');
  await input.focus();
  await page.keyboard.type('echo Ready');
  await page.keyboard.press('Enter');
  await expect(page.locator('.pty-host:visible .xterm-rows > div').filter({ hasText: /^Ready\s*$/ })).toBeVisible();
}

export const SCENES: Scene[] = [
  ...['setup-welcome', 'setup-providers', 'setup-install-confirm'].map((name): Scene => ({
    name, onboarding: true,
    async run(page) {
      const wizard = page.getByRole('dialog', { name: 'Agent Dashboard' });
      await expect(wizard).toBeVisible();
      if (name === 'setup-welcome') {
        await expect(wizard.getByRole('button', { name: /^(Skip setup|Kurulumu atla)$/ })).toBeEnabled();
        return;
      }
      await wizard.getByRole('button', { name: /^(Next|İleri)$/ }).click();
      const install = page.getByRole('button', { name: /^(Install|Yükle)$/ });
      await expect(install).toHaveCount(1);
      if (name === 'setup-install-confirm') {
        await install.click();
        await expect(page.getByRole('alertdialog')).toBeVisible();
      }
    },
  })),
  {
    name: 'terminal', fixture: 'office',
    async run(page) {
      await seedOffice(page, { role: false });
      await page.locator('.dv-tab').filter({ hasText: /^Terminal$/ }).click();
      const create = page.getByRole('button', { name: /^(New terminal|Yeni terminal)$/ });
      await create.click();
      await expect(page.locator('.pty-tabs [role="tab"]')).toHaveCount(1);
      await create.click();
      await expect(page.locator('.pty-tabs [role="tab"]')).toHaveCount(2);
      await echoInTerminal(page);
    },
  },
  {
    name: 'office-drawer-terminal', fixture: 'office',
    async run(page) {
      await seedOffice(page, { role: false });
      await layoutButton(page).click();
      await page.getByRole('button', { name: /^(Office|Ofis)$/ }).click();
      const office = page.locator('[data-panel="office"]');
      const actor = office.getByRole('list').getByRole('button', { name: / · Claude$/ });
      await actor.focus();
      await actor.press('Enter');
      await office.getByRole('dialog').getByRole('button', { name: 'Terminal' }).click();
      await echoInTerminal(page);
    },
  },
  {
    name: 'start',
    async run(page) {
      await expect(page.locator('.side')).toBeVisible();
      await expect(page.locator('[data-panel="chat"] .reader-panel')).toBeVisible();
      await expect(page.locator('.card')).toHaveCount(3);
    },
  },
  {
    // Narrow (<= 900 px) windows show the rail; the shot opens the sidebar overlay from its toggle.
    name: 'sidebar-rail',
    async run(page) {
      await expect(page.locator('.side')).toBeVisible();
    },
    async beforeShot(page, [width]) {
      if (width > 900) {
        await expect(page.locator('aside.side')).toBeVisible();
        return;
      }
      const toggle = page.getByRole('button', { name: /^(Sessions|Oturumlar)$/ });
      if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
      await expect(page.locator('.side-overlay aside.side')).toBeVisible();
    },
  },
  {
    name: 'newsession-claude',
    async run(page) { await pickProvider(page, 'Claude'); },
  },
  {
    name: 'newsession-codex',
    async run(page) { await pickProvider(page, 'Codex'); },
  },
  {
    name: 'newsession-models',
    async run(page) {
      const dialog = await pickProvider(page, 'Codex');
      await dialog.getByRole('button', { name: /^(Show model options|Model seçeneklerini göster)$/ }).click();
      const list = dialog.getByRole('listbox');
      await expect(list).toBeVisible();
      await expect(list.getByRole('option')).toHaveCount(3);
    },
  },
  {
    name: 'newsession-agy',
    async run(page) { await pickProvider(page, 'agy'); },
  },
  {
    name: 'settings',
    async run(page) {
      const dialog = await openSettings(page);
      const input = dialog.getByRole('textbox', { name: /^(Folder path|Klasör yolu)$/ });
      const add = dialog.getByRole('button', { name: /^(Add|Ekle)$/ });
      for (const path of sidebarFolders) {
        await input.fill(path);
        await add.click();
        await expect(dialog.getByText(path, { exact: true })).toBeInViewport();
      }
      await expect(page.locator('aside').getByText(/^(2 folders|2 klasör)/)).toBeVisible();
    },
  },
  {
    name: 'settings-appearance',
    async run(page) {
      const dialog = await openSettings(page);
      const theme = dialog.getByRole('combobox', { name: /^(Theme|Tema)$/ });
      await theme.scrollIntoViewIfNeeded();
      await expect(theme).toBeInViewport();
    },
  },
  {
    name: 'settings-notifications',
    async run(page) {
      const dialog = await openSettings(page);
      const heading = dialog.getByRole('heading', { name: /^(Notifications|Bildirimler)$/ });
      await heading.scrollIntoViewIfNeeded();
      await expect(heading).toBeInViewport();
      const approvals = dialog.getByRole('checkbox', { name: /^(Approvals|Onaylar)$/ });
      await approvals.scrollIntoViewIfNeeded();
      await expect(approvals).toBeInViewport();
    },
    // Each size resizes the dialog, so scroll its own scroller per shot and check what the PNG will show.
    async beforeShot(page) {
      const dialog = page.getByRole('dialog', { name: /^(Settings|Ayarlar)$/ });
      const heading = dialog.getByRole('heading', { name: /^(Notifications|Bildirimler)$/ });
      await heading.evaluate(element => element.scrollIntoView({ block: 'start' }));
      await expect(heading).toBeInViewport({ ratio: 0.95 });
      for (const name of [/^(Approvals|Onaylar)$/, /^(Stuck agents|Takılan ajanlar)$/]) {
        await expect(dialog.getByRole('checkbox', { name })).toBeInViewport();
      }
    },
  },
  {
    name: 'layout-menu',
    async run(page) {
      const button = layoutButton(page);
      await button.click();
      await expect(button).toHaveAttribute('aria-expanded', 'true');
      await expect(page.getByRole('button', { name: /^(Mixed|Karma)$/ })).toBeEnabled();
    },
  },
  // Creating a controlled session changes the dock, so capture it after the other scenes.
  {
    name: 'chat-approval',
    async run(page) {
      const dialog = await pickProvider(page, 'Claude');
      await dialog.getByLabel(/^(Folder|Klasör)$/).fill(fixtureHome(page));
      await dialog.getByRole('button', { name: /^(Start session|Oturumu başlat)$/ }).click();
      await expect(dialog).toHaveCount(0);
      const message = page.getByRole('textbox', { name: /^(Message|Mesaj)$/ });
      await message.fill('Create a sample file.');
      await message.press('Enter');
      await expect(page.getByRole('group', { name: /^(Approval needed|Onay gerekli):/ })).toBeVisible();
    },
  },
  {
    name: 'office', fixture: 'office',
    async run(page) {
      await seedOffice(page);
      await layoutButton(page).click();
      await page.getByRole('button', { name: /^(Office|Ofis)$/ }).click();
      const office = page.locator('[data-panel="office"]');
      const list = office.getByRole('list', { name: /^(Office actors|Ofisteki ajanlar)$/ });
      await expect(list.getByRole('button')).toHaveCount(3);
      await expect(page.getByRole('button', { name: /^(1 pending approval|1 bekleyen onay)$/ })).toBeVisible();
      for (const [name, state] of [[/ · Claude$/, /^(Working|Çalışıyor)$/],
        [/ · Codex$/, /^(Waiting for approval|Onay bekliyor)$/], [/^Summarizer · agy$/, /^(Idle|Boşta)$/]]) {
        const actor = list.getByRole('button', { name });
        await actor.focus();
        await actor.press('Enter');
        const drawer = office.getByRole('dialog');
        await expect(drawer.getByText(state)).toBeVisible();
        await drawer.getByRole('button', { name: /^(Close|Kapat)$/ }).click();
      }
      const canvas = office.getByRole('img');
      await canvas.focus();
      await expect(canvas).toBeVisible();
      // Ready once every actor has reached its seat or lounge tile.
      await expect(canvas).toHaveAttribute('data-settled', 'true', { timeout: 15_000 });
    },
  },
  {
    name: 'office-floors', fixture: 'office',
    async run(page) {
      const home = fixtureHome(page);
      const lab = path.join(home, 'lab');
      await mkdir(lab, { recursive: true });
      await seedOffice(page, { codexCwd: lab, role: false });
      await layoutButton(page).click();
      await page.getByRole('button', { name: /^(Office|Ofis)$/ }).click();
      const office = page.locator('[data-panel="office"]');
      const strip = office.getByRole('navigation', { name: /^(Office floors|Ofis katları)$/ });
      await expect(strip.getByRole('button')).toHaveCount(2);
      const second = strip.getByRole('button', { name: /^lab,/ });
      const first = strip.getByRole('button').filter({ hasNot: page.getByText('lab', { exact: true }) });
      await first.click();
      await expect(first).toHaveAttribute('aria-current', 'true');
      // The approval waits on the second floor: only its badge shows, the floor stays put.
      await expect(second.getByText(/^1 (approval|onay)$/)).toBeVisible();
      await expect(first).toHaveAttribute('aria-current', 'true');
      const list = office.getByRole('list', { name: /^(Office actors|Ofisteki ajanlar)$/ });
      await expect(list.getByRole('button')).toHaveCount(1);
      const canvas = office.getByRole('img');
      await expect(canvas).toHaveAttribute('data-settled', 'true', { timeout: 15_000 });
    },
  },
  {
    name: 'office-editor', fixture: 'office',
    async run(page) {
      await seedOffice(page);
      await layoutButton(page).click();
      await page.getByRole('button', { name: /^(Office|Ofis)$/ }).click();
      const office = page.locator('[data-panel="office"]');
      const edit = office.getByRole('button', { name: /^(Edit floor|Katı düzenle)$/ });
      await expect(edit).toBeEnabled();
      await edit.click();
      const items = office.getByRole('list', { name: /^(Floor furniture|Kattaki mobilyalar)$/ });
      const desk = items.getByRole('button', { name: /· main:claude \(/ });
      await desk.focus();
      await desk.press('Enter');
      await office.getByRole('list', { name: /^(Furniture|Mobilya)$/ }).getByRole('button', { name: /^(Plant|Bitki)$/ }).click();
      // Ghost of the plant over a free floor tile (column 4, row 10 of the 24-column template).
      const canvas = office.getByRole('img');
      const box = (await canvas.boundingBox())!;
      const rows = Math.round(24 * box.height / box.width);
      await page.mouse.move(box.x + 4.5 * box.width / 24, box.y + 10.5 * box.height / rows);
      await expect(office.getByRole('toolbar', { name: /^(Floor editor|Kat düzenleyici)$/ })).toBeVisible();
    },
  },
  {
    name: 'office-editor-desk', fixture: 'office',
    async run(page) {
      await seedOffice(page, { role: true });
      await layoutButton(page).click();
      await page.getByRole('button', { name: /^(Office|Ofis)$/ }).click();
      const office = page.locator('[data-panel="office"]');
      const edit = office.getByRole('button', { name: /^(Edit floor|Katı düzenle)$/ });
      await expect(edit).toBeEnabled();
      await edit.click();
      const items = office.getByRole('list', { name: /^(Floor furniture|Kattaki mobilyalar)$/ });
      // Removing the door lists one blocking issue.
      const door = items.getByRole('button', { name: /^(Door|Kapı) · / });
      await door.focus();
      await door.press('Enter');
      await door.press('Delete');
      await expect(office.getByRole('list', { name: /^(Issues|Sorunlar)$/ }).getByRole('button')).toHaveCount(1);
      const desk = items.getByRole('button', { name: /· spare:0 \(/ });
      await desk.focus();
      await desk.press('Enter');
      // A native select cannot be screenshotted open; focus shows the role select instead.
      const usedBy = office.getByLabel(/^(Used by|Kullanan)$/);
      await usedBy.focus();
      await expect(usedBy).toBeFocused();
    },
  },
];
