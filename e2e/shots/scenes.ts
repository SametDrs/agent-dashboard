import { expect, type Page } from '@playwright/test';
import type { ClientMsg, ServerMsg } from '../../shared/types';
import { fixtureHome, openSettings } from './launch';

export interface Scene {
  name: string;
  fixture?: 'office';
  run(page: Page): Promise<void>;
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

async function seedOffice(page: Page) {
  await page.evaluate(async cwd => {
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
    const create = (provider: 'claude' | 'codex') => request({ type: 'ctlCreate', requestId: ++requestId,
      provider, cwd, model: null, effort: null, permissionMode: 'ask' });

    const claude = await create('claude');
    const codex = await create('codex');
    await request({ type: 'ctlSend', requestId: ++requestId, sessionId: claude.sessionId!, text: 'Check the build' });
    await request({ type: 'ctlSend', requestId: ++requestId, sessionId: codex.sessionId!, text: 'Review workspace files' });
    await request({ type: 'ctlRoleSave', requestId: ++requestId, id: null, role: {
      name: 'Summarizer', provider: 'agy', model: 'gemini-3.8-flash-low', effort: null, instructions: '',
      allowedTools: null, permissionMode: 'ask', workingFolder: 'shared', appearanceId: 'a2',
    } });
    await request({ type: 'ctlRoleSpawn', requestId: ++requestId, sessionId: claude.sessionId!,
      role: 'Summarizer', task: 'Summarize the notes' });
  }, fixtureHome(page));
}

export const SCENES: Scene[] = [
  {
    name: 'start',
    async run(page) {
      await expect(page.locator('.side')).toBeVisible();
      await expect(page.locator('[data-panel="chat"] .reader-panel')).toBeVisible();
      await expect(page.locator('.card')).toHaveCount(3);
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
      await expect.poll(async () => Number(await canvas.getAttribute('data-frames')), { timeout: 15_000 }).toBeGreaterThan(250);
    },
  },
];
