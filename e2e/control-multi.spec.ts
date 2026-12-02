import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeEmptyHome, makeUserData } from './fixtureHome';

const root = path.join(import.meta.dirname, '..');
const mainEntry = path.join(root, 'out', 'main', 'index.js');
const fake = path.join(root, 'core', 'test', 'helpers', 'fakeJsonRpc.mjs');
const recordings = path.join(root, 'core', 'test', 'fixtures');
const synthetic = path.join(import.meta.dirname, 'fixtures');

// Log the fake's PID and the stdin lines it consumes. The replayer matches methods
// and IDs but does not record incoming parameters or check approval results.
const reportStdin = `data:text/javascript,${encodeURIComponent(String.raw`
  import { appendFileSync } from 'node:fs';
  import { StringDecoder } from 'node:string_decoder';
  const argv = process.argv.slice(2);
  const report = argv[argv.indexOf('--report') + 1];
  const record = value => appendFileSync(report, JSON.stringify(value) + '\n');
  record({ pid: process.pid });
  const iterate = process.stdin[Symbol.asyncIterator];
  process.stdin[Symbol.asyncIterator] = async function* () {
    const decoder = new StringDecoder('utf8');
    let pending = '';
    for await (const chunk of iterate.call(this)) {
      const lines = (pending + decoder.write(chunk)).split('\n');
      pending = lines.pop();
      for (const line of lines) if (line.trim()) record(JSON.parse(line));
      yield chunk;
    }
  };
`)}`;

const providers = [
  {
    label: 'Codex', env: 'AD_E2E_CODEX_COMMAND',
    start: path.join(recordings, 'codex-app-server', 'new-thread.ndjson'),
    approval: path.join(recordings, 'codex-app-server', 'command-approval-accept.ndjson'),
    stop: path.join(synthetic, 'codex-stop.ndjson'),
    resume: path.join(synthetic, 'codex-resume.ndjson'),
    turnMethod: 'turn/start', resumeMethod: 'thread/resume', idField: 'threadId',
    interruptMethod: 'turn/interrupt', allowed: { id: 0, result: { decision: 'accept' } },
  },
  {
    label: 'agy', env: 'AD_E2E_AGY_COMMAND', model: 'gemini-3.8-flash-low',
    start: path.join(recordings, 'agy-acp', 'new-session.ndjson'),
    approval: path.join(recordings, 'agy-acp', 'permission-allow.ndjson'),
    stop: path.join(synthetic, 'agy-stop.ndjson'),
    resume: path.join(synthetic, 'agy-load.ndjson'),
    turnMethod: 'session/prompt', resumeMethod: 'session/load', idField: 'sessionId',
    interruptMethod: 'session/cancel', allowed: { id: '1', result: { outcome: { outcome: 'selected', optionId: 'allow' } } },
  },
] as const;

type Provider = (typeof providers)[number];
const sessionRequests = ['thread/start', 'thread/resume', 'session/new', 'session/resume', 'session/load'];
interface Setup { home: string; userData: string; cwd: string }
interface ReportLine { pid?: number; method?: string; params?: Record<string, unknown> }
const dirs: string[] = [];
const apps = new Set<ElectronApplication>();

async function setup(): Promise<Setup> {
  const home = await makeEmptyHome();
  const userData = await makeUserData();
  const cwd = await mkdtemp(path.join(tmpdir(), 'ad-e2e-multi-cwd-'));
  dirs.push(home, userData, cwd);
  return { home, userData, cwd };
}

async function launch({ home, userData }: Setup, replay?: { provider: Provider; fixture: string }) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
    if (/^AD_E2E_.*_COMMAND$/i.test(key) || key === 'ELECTRON_RENDERER_URL') delete env[key];
    if (!replay && key.toUpperCase() === 'PATH') env[key] = home;
  }
  const report = path.join(userData, `${replay ? path.basename(replay.fixture) : 'missing'}.report`);
  if (replay) {
    env[replay.provider.env] = JSON.stringify([
      process.execPath, '--import', reportStdin, fake, '--fixture', replay.fixture, '--report', report,
    ]);
  }
  const app = await electron.launch({
    args: [mainEntry],
    env: { ...env, AD_E2E: '1', AD_E2E_HOME: home, AGENT_DASHBOARD_USER_DATA: userData },
  });
  apps.add(app);
  const page = await app.firstWindow();
  await expect(page.locator('.ws')).toHaveText('connected');
  return { app, page, report };
}

async function close(app: ElectronApplication) {
  await app.close();
  apps.delete(app);
}

async function readReport(report: string): Promise<ReportLine[]> {
  const raw = await readFile(report, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  return raw.split('\n').slice(0, -1).map(line => JSON.parse(line) as ReportLine);
}

async function openPicker(page: Page) {
  await page.getByRole('button', { name: /New session/ }).click();
  return page.getByRole('dialog', { name: 'New session' });
}

async function newSession(page: Page, cwd: string, provider: Provider) {
  const picker = await openPicker(page);
  await picker.getByRole('button', { name: provider.label, exact: true }).click();
  await expect(picker.getByLabel('Folder')).toHaveValue('');
  await picker.getByLabel('Folder').fill(cwd);
  if ('model' in provider) await picker.getByLabel(/^Model/).fill(provider.model);
  await picker.getByRole('button', { name: 'Start session' }).click();
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeVisible();
  await expect(sessionTabs(page)).toHaveCount(1);
}

async function say(page: Page, text: string) {
  const box = page.getByRole('textbox', { name: 'Message' });
  await box.fill(text);
  await box.press('Enter');
}

const approvalCard = (page: Page) => page.getByRole('group', { name: /Approval needed/ });
const chat = (page: Page) => page.getByRole('log', { name: 'Messages' });
const workspaceTabs = (page: Page) => page.getByRole('tablist', { name: 'Workspaces' }).getByRole('tab');
const sessionTabs = (page: Page) => page.getByRole('tablist', { name: 'Controlled sessions' }).getByRole('tab');

function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

test.afterEach(async () => {
  for (const app of apps) await app.close().catch(() => {});
  apps.clear();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
});

for (const provider of providers) {
  test.describe(provider.label, () => {
    test('new session, message, streamed reply', async () => {
      const work = await setup();
      const { page } = await launch(work, { provider, fixture: provider.start });
      await newSession(page, work.cwd, provider);
      await say(page, 'hi');
      await expect(chat(page).locator('.msg.user')).toHaveText('hi');
      await expect(chat(page).locator('.msg.assistant:not(.delta)')).toHaveText('ok');
      await expect(chat(page).getByText(/Turn finished/)).toHaveCount(1);
      const picker = await openPicker(page);
      await expect(picker.getByLabel('Folder')).toHaveValue(work.cwd);
      await picker.getByRole('button', { name: 'Cancel' }).click();
    });

    test('allow clears the approval card and badge', async () => {
      const work = await setup();
      const { page, report } = await launch(work, { provider, fixture: provider.approval });
      await newSession(page, work.cwd, provider);
      await say(page, 'make a file');
      const card = approvalCard(page);
      await expect(card).toBeVisible();
      await expect(page.getByRole('button', { name: '1 pending approval' })).toBeVisible();
      await expect(workspaceTabs(page)).toHaveAccessibleName(/1 pending approval/);
      await expect(sessionTabs(page)).toHaveAccessibleName(/1 pending approval/);
      await expect.poll(() => page.title()).toMatch(/^\(1\) /);
      await card.getByRole('button', { name: 'Allow', exact: true }).click();
      await expect(card).toHaveCount(0);
      await expect(page.getByRole('button', { name: /pending approval/ })).toHaveCount(0);
      await expect.poll(() => page.title()).not.toMatch(/^\(\d+\) /);
      await expect(chat(page).getByText(/Turn finished/)).toHaveCount(1);
      expect(await readReport(report)).toContainEqual(expect.objectContaining(provider.allowed));
    });

    test('stop interrupts the turn and clears its pending approval', async () => {
      const work = await setup();
      const { page, report } = await launch(work, { provider, fixture: provider.stop });
      await newSession(page, work.cwd, provider);
      await say(page, 'make a file');
      await expect(chat(page).locator('.msg.assistant.delta')).toHaveText('Working');
      const card = approvalCard(page);
      await expect(card).toBeVisible();
      await expect(page.getByRole('button', { name: '1 pending approval' })).toBeVisible();
      const stop = page.getByRole('button', { name: 'Stop', exact: true });
      await stop.click();
      await expect(card).toHaveCount(0);
      await expect(page.getByRole('button', { name: /pending approval/ })).toHaveCount(0);
      await expect(chat(page).locator('.cline').filter({ hasText: /Turn stopped/ })).toHaveCount(1);
      await expect(stop).toHaveCount(0);
      expect(await readReport(report)).toContainEqual(expect.objectContaining({ method: provider.interruptMethod }));
    });

    test('restart resumes as controlled without duplicating chat items', async () => {
      const work = await setup();
      const first = await launch(work, { provider, fixture: provider.start });
      await newSession(first.page, work.cwd, provider);
      await say(first.page, 'hi');
      await expect(chat(first.page).locator('.msg.assistant:not(.delta)')).toHaveText('ok');
      await expect(chat(first.page).getByText(/Turn finished/)).toHaveCount(1);
      const originalTurn = (await readReport(first.report)).find(line => line.method === provider.turnMethod);
      const nativeId = originalTurn?.params?.[provider.idField];
      expect(nativeId).toEqual(expect.any(String));
      await close(first.app);

      const second = await launch(work, { provider, fixture: provider.resume });
      await expect(workspaceTabs(second.page)).toHaveAttribute('aria-selected', 'true');
      const session = sessionTabs(second.page);
      await expect(session).toHaveCount(1);
      await expect(session).toHaveAttribute('aria-selected', 'true');
      const log = chat(second.page);
      await expect(log.locator('.msg.user')).toHaveText(['hi']);
      await expect(log.locator('.msg.assistant')).toHaveText(['ok']);
      expect(await readReport(second.report)).toEqual([]);

      await say(second.page, 'say again');
      await expect(log.getByText('Session resumed', { exact: true })).toHaveCount(1);
      await expect(log.getByText(/Turn finished/)).toHaveCount(2);
      await expect(log.locator('.msg.user')).toHaveText(['hi', 'say again']);
      await expect(log.locator('.msg.assistant')).toHaveText(['ok', 'again']);
      await expect(sessionTabs(second.page)).toHaveCount(1);
      const requests = await readReport(second.report);
      const firstSessionRequest = requests.find(line => line.method && sessionRequests.includes(line.method));
      expect(firstSessionRequest).toMatchObject({
        method: provider.resumeMethod,
        params: provider.label === 'Codex' ? { threadId: nativeId, excludeTurns: true } : { sessionId: nativeId },
      });
      expect(requests.find(line => line.method === provider.turnMethod))
        .toMatchObject({ params: { [provider.idField]: nativeId } });
    });

    test('closing the app leaves no fake CLI process', async () => {
      const work = await setup();
      const { app, page, report } = await launch(work, { provider, fixture: provider.approval });
      await newSession(page, work.cwd, provider);
      await say(page, 'make a file');
      await expect(approvalCard(page)).toBeVisible();
      const pid = (await readReport(report))[0]?.pid ?? 0;
      expect(pid).toBeGreaterThan(0);
      expect(alive(pid)).toBe(true);
      await close(app);
      await expect.poll(() => alive(pid)).toBe(false);
    });
  });
}

test('New Session disables Codex when its CLI is missing', async () => {
  const { page } = await launch(await setup());
  const picker = await openPicker(page);
  await expect(picker.getByRole('button', { name: 'Codex', exact: true })).toBeDisabled();
});
