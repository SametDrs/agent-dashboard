import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { paths } from '../core/src/paths';
import { binarySearchPath } from '../core/src/providers/resolveBinary';
import { transcriptPath } from '../core/src/readers/claude';
import { makeEmptyHome, makeUserData } from './fixtureHome';

const root = path.join(import.meta.dirname, '..');
const mainEntry = path.join(root, 'out', 'main', 'index.js');
const fake = path.join(root, 'core', 'test', 'helpers', 'fakeJsonRpc.mjs');
const fakeClaude = path.join(root, 'core', 'test', 'helpers', 'fakeClaude.mjs');
const recordings = path.join(root, 'core', 'test', 'fixtures');
const synthetic = path.join(import.meta.dirname, 'fixtures');
const claudeHandoff = path.join(synthetic, 'claude-handoff.ndjson');

// Log the fake's PID and the stdin lines it consumes. The replayer matches methods
// and IDs but does not record incoming parameters or check approval results.
const reportStdin = (newThreadFallback?: string) => `data:text/javascript,${encodeURIComponent(String.raw`
  import { appendFileSync, existsSync } from 'node:fs';
  import { StringDecoder } from 'node:string_decoder';
  const argv = process.argv.slice(2);
  const report = argv[argv.indexOf('--report') + 1];
  const fallback = ${JSON.stringify(newThreadFallback ?? null)};
  // The self hand-off launches a second app-server in the same app launch.
  if (fallback && existsSync(report)) process.argv[process.argv.indexOf('--fixture') + 1] = fallback;
  const record = value => appendFileSync(report, JSON.stringify(value) + '\n');
  record({ pid: process.pid, cwd: process.cwd() });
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
const [codex] = providers;
const claude = { label: 'Claude' } as const;
const sessionRequests = ['thread/start', 'thread/resume', 'session/new', 'session/resume', 'session/load'];
interface Setup { home: string; userData: string; cwd: string }
interface ReportLine { pid?: number; cwd?: string; argv?: string[]; stdin?: string; method?: string; params?: Record<string, unknown> }
const dirs: string[] = [];
const apps = new Set<ElectronApplication>();

function findGitExecutable(): string {
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  for (const entry of binarySearchPath(process.env).flatMap(value => value.split(path.delimiter))) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Continue searching PATH for an executable Git.
    }
  }
  throw new Error('Git must be on PATH for the e2e workspace diff test.');
}

const gitExecutable = findGitExecutable();
const gitConfig = (home: string) => path.join(home, 'gitconfig');

function isolatedEnvironment(home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /^(?:GIT_.*|AD_E2E_.*_COMMAND|ELECTRON_RENDERER_URL|PATH)$/i.test(key)) continue;
    env[key] = value;
  }
  env.PATH = [home, path.dirname(gitExecutable)].join(path.delimiter);
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = gitConfig(home);
  return env;
}

async function setup(): Promise<Setup> {
  const home = await makeEmptyHome();
  dirs.push(home);
  await writeFile(gitConfig(home), '');
  const userData = await makeUserData();
  dirs.push(userData);
  const cwd = await mkdtemp(path.join(tmpdir(), 'ad-e2e-multi-cwd-'));
  dirs.push(cwd);
  return { home, userData, cwd };
}

async function launch({ home, userData }: Setup,
  replay?: { provider: Provider; fixture: string; newThreadFallback?: string }, claudeFixture?: string) {
  const env = isolatedEnvironment(home);
  const reports = await mkdtemp(path.join(userData, 'reports-'));
  const report = path.join(reports, `${replay?.provider.label ?? 'missing'}.jsonl`);
  const claudeReport = path.join(reports, 'Claude.jsonl');
  if (replay) {
    env[replay.provider.env] = JSON.stringify([
      process.execPath, '--import', reportStdin(replay.newThreadFallback), fake, '--fixture', replay.fixture, '--report', report,
    ]);
  }
  if (claudeFixture) {
    env.AD_E2E_CLAUDE_COMMAND = JSON.stringify([
      process.execPath, fakeClaude, '--fixture', claudeFixture, '--report', claudeReport,
    ]);
  }
  const app = await electron.launch({
    args: [mainEntry],
    env: { ...env, AD_E2E: '1', AD_E2E_HOME: home, AGENT_DASHBOARD_USER_DATA: userData },
  });
  apps.add(app);
  const page = await app.firstWindow();
  await expect(page.locator('.ws')).toHaveText('connected');
  return { app, page, report, claudeReport };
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

async function rpcRequest(report: string, method: string): Promise<ReportLine> {
  let request: ReportLine | undefined;
  await expect.poll(async () => {
    request = (await readReport(report)).find(line => line.method === method);
    return request;
  }).toMatchObject({ method });
  return request!;
}

async function openPicker(page: Page) {
  await page.getByRole('button', { name: /New session/ }).click();
  return page.getByRole('dialog', { name: 'New session' });
}

async function newSession(page: Page, cwd: string, provider: Provider | typeof claude, presetFolder = '', expectedTabs = 1) {
  const picker = await openPicker(page);
  await picker.getByRole('button', { name: provider.label, exact: true }).click();
  await expect(picker.getByLabel('Folder')).toHaveValue(presetFolder);
  await picker.getByLabel('Folder').fill(cwd);
  if ('model' in provider) await picker.getByLabel(/^Model/).fill(provider.model);
  await picker.getByRole('button', { name: 'Start session' }).click();
  await expect(picker).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeVisible();
  await expect(sessionTabs(page)).toHaveCount(expectedTabs);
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
const readerEntry = (page: Page, cwd: string, provider: string) => page.getByRole('complementary')
  .getByRole('button', { name: provider }).filter({ hasText: path.basename(cwd) });

async function openHistory(page: Page, cwd: string) {
  await page.getByRole('button', { name: 'History', exact: true }).click();
  return page.getByRole('dialog', { name: `${path.basename(cwd)} history`, exact: true });
}

async function addWorkspace(app: ElectronApplication, page: Page, cwd: string) {
  // Supply the native folder picker's result while exercising the renderer and its IPC handler.
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, cwd);
  await page.getByRole('button', { name: 'Add workspace' }).click();
  await expect(workspaceTabs(page).filter({ hasText: path.basename(cwd) })).toHaveAttribute('aria-selected', 'true');
}

async function writeTranscript(file: string, rows: object[], time: Date) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  await utimes(file, time, time);
}

const externalClaudeId = '00000000-0000-4000-8000-000000000010';
// The existing core resume recording returns this thread id.
const externalCodexId = '00000000-0000-4000-8000-000000000001';
const stoppedClaudePrompt = 'Review the synthetic Claude notes';
const uncertainCodexPrompt = 'Review the synthetic Codex notes';

async function seedClaude({ home, cwd }: Setup, prompt: string, reply: string, live = false) {
  const roots = paths(home);
  const time = new Date(Date.now() - (live ? 0 : 5 * 60_000));
  const meta = { cwd, sessionId: externalClaudeId, timestamp: time.toISOString() };
  await writeTranscript(transcriptPath(roots.claudeProjects, cwd, externalClaudeId), [
    { ...meta, type: 'user', message: { role: 'user', content: prompt } },
    { ...meta, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: reply }] } },
  ], time);
  if (live) {
    // The Playwright worker is alive for the duration of the test. No extra CLI is needed.
    await mkdir(roots.claudeSessions, { recursive: true });
    await writeFile(path.join(roots.claudeSessions, `${process.pid}.json`), JSON.stringify({
      pid: process.pid, sessionId: externalClaudeId, cwd, startedAt: +time, updatedAt: +time,
    }));
  }
}

async function seedCodex({ home, cwd }: Setup) {
  // Old enough for uncertain liveness, recent enough to stay in the active sidebar.
  const time = new Date(Date.now() - 5 * 60_000);
  const timestamp = time.toISOString();
  const [year, month, day] = timestamp.slice(0, 10).split('-');
  const file = path.join(paths(home).codexSessions, year, month, day, `rollout-${externalCodexId}.jsonl`);
  await writeTranscript(file, [
    { timestamp, type: 'session_meta', payload: { id: externalCodexId, timestamp, cwd, originator: 'e2e', source: 'cli' } },
    { timestamp, type: 'event_msg', payload: { type: 'user_message', message: uncertainCodexPrompt } },
    { timestamp, type: 'event_msg', payload: { type: 'agent_message', message: 'Codex notes reviewed.' } },
    { timestamp, type: 'event_msg', payload: { type: 'task_complete' } },
  ], time);
}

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

test('workspace tabs keep approvals visible and restore selection', async () => {
  const work = await setup();
  const otherCwd = path.join(work.cwd, 'other-workspace');
  await mkdir(otherCwd);
  const first = await launch(work, { provider: codex, fixture: codex.approval }, claudeHandoff);
  await newSession(first.page, work.cwd, claude);
  await say(first.page, 'First session in this workspace');
  await expect(chat(first.page).getByText(/Turn finished/)).toBeVisible();

  const selectedPrompt = 'Keep this workspace selected';
  await newSession(first.page, work.cwd, claude, work.cwd, 2);
  await expect(sessionTabs(first.page).nth(1)).toHaveAttribute('aria-selected', 'true');
  await say(first.page, selectedPrompt);
  await expect(chat(first.page).locator('.msg.user')).toHaveText([selectedPrompt]);
  await expect(chat(first.page).getByText(/Turn finished/)).toBeVisible();
  const selectedTab = sessionTabs(first.page).filter({ hasText: selectedPrompt });
  const originalTabId = await selectedTab.getAttribute('id');

  await newSession(first.page, otherCwd, codex, work.cwd);
  const workspace = workspaceTabs(first.page).filter({ hasText: path.basename(work.cwd) });
  const otherWorkspaceTab = workspaceTabs(first.page).filter({ hasText: path.basename(otherCwd) });
  await expect(otherWorkspaceTab).toHaveAttribute('aria-selected', 'true');
  await say(first.page, 'make a file');
  await expect(approvalCard(first.page)).toBeVisible();
  await workspace.click();
  await expect(workspace).toHaveAttribute('aria-selected', 'true');
  await expect(approvalCard(first.page)).toHaveCount(0);
  await expect(otherWorkspaceTab).toHaveAccessibleName(/1 pending approval/);
  const badge = first.page.getByRole('button', { name: '1 pending approval', exact: true });
  await badge.click();
  await expect(otherWorkspaceTab).toHaveAttribute('aria-selected', 'true');
  await expect(approvalCard(first.page)).toBeVisible();

  await workspace.click();
  await expect(selectedTab).toHaveAttribute('aria-selected', 'true');
  await expect(chat(first.page).locator('.msg.user')).toHaveText([selectedPrompt]);
  await close(first.app);

  const second = await launch(work, { provider: codex, fixture: codex.approval }, claudeHandoff);
  await expect(workspaceTabs(second.page).filter({ hasText: path.basename(work.cwd) })).toHaveAttribute('aria-selected', 'true');
  await expect(sessionTabs(second.page)).toHaveCount(2);
  const restoredTab = sessionTabs(second.page).filter({ hasText: selectedPrompt });
  await expect(restoredTab).toHaveAttribute('aria-selected', 'true');
  await expect(restoredTab).toHaveAttribute('id', originalTabId!);
  const picker = await openPicker(second.page);
  await expect(picker.getByLabel('Folder')).toHaveValue(work.cwd);
  await picker.getByRole('button', { name: 'Cancel', exact: true }).click();
});

test('history reopens the same controlled session lazily', async () => {
  const work = await setup();
  const initialPrompt = 'Find the history needle';
  const first = await launch(work, { provider: codex, fixture: codex.start });
  await newSession(first.page, work.cwd, codex);
  await say(first.page, initialPrompt);
  await expect(chat(first.page).locator('.msg.assistant:not(.delta)')).toHaveText('ok');
  await expect(chat(first.page).getByText(/Turn finished/)).toHaveCount(1);
  const nativeId = (await rpcRequest(first.report, codex.turnMethod)).params?.threadId;
  expect(nativeId).toEqual(expect.any(String));
  const originalTabId = await sessionTabs(first.page).getAttribute('id');
  await first.page.getByLabel('Session menu', { exact: true }).click();
  await first.page.getByRole('button', { name: 'End session', exact: true }).click();
  await expect(sessionTabs(first.page)).toHaveCount(0);
  await close(first.app);

  const { page, report } = await launch(work, { provider: codex, fixture: codex.resume });
  const history = await openHistory(page, work.cwd);
  const search = history.getByRole('searchbox', { name: 'Search history' });
  const title = history.getByRole('heading', { name: initialPrompt, exact: true });
  await expect(title).toBeVisible();
  await search.fill('no matching transcript');
  await expect(history.getByRole('status')).toHaveText('No sessions found.');
  await search.fill('history needle');
  await expect(history.getByRole('status')).toHaveText('1 session found.');
  await expect(title).toBeVisible();
  await history.getByRole('button', { name: 'Resume', exact: true }).click();
  await expect(history).toHaveCount(0);
  await expect(sessionTabs(page)).toHaveAttribute('id', originalTabId!);
  await expect(sessionTabs(page)).toHaveAttribute('aria-selected', 'true');
  const log = chat(page);
  await expect(log.locator('.msg.user')).toHaveText([initialPrompt]);
  await expect(log.locator('.msg.assistant')).toHaveText(['ok']);
  expect(await readReport(report)).toEqual([]);

  await say(page, 'say again');
  expect(await rpcRequest(report, codex.resumeMethod)).toMatchObject({ params: { threadId: nativeId, excludeTurns: true } });
  expect(await rpcRequest(report, codex.turnMethod)).toMatchObject({ params: { threadId: nativeId } });
  await expect(log.getByText('Session resumed', { exact: true })).toHaveCount(1);
  await expect(log.getByText(/Turn finished/)).toHaveCount(2);
  await expect(log.locator('.msg.user')).toHaveText([initialPrompt, 'say again']);
  await expect(log.locator('.msg.assistant')).toHaveText(['ok', 'again']);
});

test('Claude hands off to Codex without closing the source', async () => {
  const work = await setup();
  const { page, report, claudeReport } = await launch(work, { provider: codex, fixture: codex.start }, claudeHandoff);
  const prompt = 'Record the hand-off context';
  await newSession(page, work.cwd, claude);
  await say(page, prompt);
  const log = chat(page);
  await expect(log.locator('.msg.assistant')).toHaveText('Claude saved the context.');
  await expect(log.getByText(/Turn finished/)).toHaveCount(1);

  await say(page, '/handoff codex');
  const expectedSummary = 'User: Record the hand-off context\n\nAssistant: Claude saved the context.';
  const targetTurn = await rpcRequest(report, codex.turnMethod);
  expect(targetTurn.params).toMatchObject({
    input: [{ type: 'text', text: expectedSummary, text_elements: [] }], approvalPolicy: 'on-request',
  });
  expect(await rpcRequest(report, 'thread/start')).toMatchObject({ params: { cwd: work.cwd, approvalPolicy: 'on-request' } });
  expect((await readReport(report))[0]).toMatchObject({ cwd: work.cwd });
  const openSessionTabs = sessionTabs(page);
  const source = openSessionTabs.and(page.getByRole('tab', { name: /Record the hand-off context · Claude · idle/ }));
  const target = openSessionTabs.and(page.getByRole('tab', { name: / · Codex · / }));
  await expect(openSessionTabs).toHaveCount(2);
  await expect(target).toHaveAttribute('aria-selected', 'true');
  await expect(log.getByText(/Turn finished/)).toHaveCount(1);
  await source.click();
  await expect(source).toHaveAttribute('aria-selected', 'true');
  await expect(log.locator('.msg.user')).toHaveText([prompt]);
  const sourceReport = await readReport(claudeReport);
  expect(sourceReport[0]).toMatchObject({ cwd: work.cwd });
  const sourceTurns = sourceReport.flatMap(({ stdin }) => {
    if (!stdin) return [];
    const input = JSON.parse(stdin);
    return input.type === 'user' ? [input.message.content] : [];
  });
  expect(sourceTurns).toEqual([prompt]);
});

test('external reader session resumes in app with confirmation when uncertain and disappears from read-only list', async () => {
  test.setTimeout(90_000);
  const work = await setup();
  await seedClaude(work, stoppedClaudePrompt, 'Claude notes reviewed.');
  await seedCodex(work);
  const resume = path.join(synthetic, 'codex-resume-external.ndjson');
  const { app, page, report, claudeReport } = await launch(work, { provider: codex, fixture: resume }, claudeHandoff);
  const codexReader = readerEntry(page, work.cwd, 'Codex');
  const confirmation = page.getByRole('alertdialog', { name: 'Resume external session?' });
  await expect(codexReader).toBeVisible();

  // Stopped Claude sessions are accessible from the workspace history.
  await addWorkspace(app, page, work.cwd);
  const history = await openHistory(page, work.cwd);
  const claudeRow = history.getByRole('listitem').filter({
    has: page.getByRole('heading', { name: stoppedClaudePrompt, exact: true }),
  });
  await expect(claudeRow).toBeVisible();
  await claudeRow.getByRole('button', { name: 'Resume in app', exact: true }).click();
  await expect(sessionTabs(page)).toHaveCount(1);
  await expect(sessionTabs(page)).toHaveAttribute('aria-selected', 'true');
  await expect(confirmation).toHaveCount(0);
  await expect(chat(page).locator('.msg.user')).toHaveText([stoppedClaudePrompt]);
  await expect(chat(page).locator('.msg.assistant')).toHaveText(['Claude notes reviewed.']);
  expect(await readReport(claudeReport)).toEqual([]);
  await say(page, 'Continue the Claude notes');
  await expect.poll(async () => {
    const argv = (await readReport(claudeReport))[0]?.argv;
    if (!argv?.includes('--resume')) return undefined;
    return argv[argv.indexOf('--resume') + 1];
  }).toBe(externalClaudeId);
  await expect(chat(page).getByText(/Turn finished/)).toBeVisible();

  await openHistory(page, work.cwd);
  await expect(history.getByRole('status')).toHaveText('1 session found.');
  await expect(history.getByRole('heading', { name: uncertainCodexPrompt, exact: true })).toBeVisible();
  await expect(claudeRow).toHaveCount(0);
  await history.getByLabel('Close', { exact: true }).click();

  await codexReader.click();
  await page.getByRole('button', { name: 'Resume in app', exact: true }).click();
  await expect(confirmation).toBeVisible();
  await expect(confirmation).toHaveAccessibleDescription(
    'This session may still be open elsewhere. Close it there before resuming it in the app.',
  );
  await confirmation.getByRole('button', { name: 'Resume anyway', exact: true }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(sessionTabs(page)).toHaveCount(2);
  const log = chat(page);
  await expect(log.locator('.msg.user')).toHaveText([uncertainCodexPrompt]);
  await expect(log.locator('.msg.assistant')).toHaveText(['Codex notes reviewed.']);
  await expect(codexReader).toHaveCount(0);
  expect(await readReport(report)).toEqual([]);
  await say(page, 'Continue the Codex notes');
  expect(await rpcRequest(report, codex.resumeMethod)).toMatchObject({
    params: { threadId: externalCodexId, cwd: work.cwd, excludeTurns: true },
  });
  expect(await rpcRequest(report, codex.turnMethod)).toMatchObject({ params: { threadId: externalCodexId } });
  await expect(log.getByText('Session resumed', { exact: true })).toBeVisible();
  await expect(log.getByText(/Turn finished/)).toHaveCount(1);
  await expect(log.locator('.msg.assistant:not(.delta)')).toHaveText(['Codex notes reviewed.', 'again']);
});

test('external session hands off to another provider with git diff summary', async () => {
  const work = await setup();
  const git = promisify(execFile);
  const env = isolatedEnvironment(work.home);
  const runGit = (...args: string[]) => git(gitExecutable, args, {
    cwd: work.cwd, timeout: 10_000, windowsHide: true, env,
  });
  await runGit('init', '--quiet', '--template=');
  await writeFile(path.join(work.cwd, 'tracked.txt'), 'initial line\n');
  await runGit('add', '--', 'tracked.txt');
  await runGit('-c', 'user.name=E2E Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'Synthetic baseline');
  await writeFile(path.join(work.cwd, 'tracked.txt'), 'initial line\nadded line\n');
  await writeFile(path.join(work.cwd, 'untracked.txt'), 'scratch notes\n');
  await seedClaude(work, 'Review the scratch workspace', 'The local notes are ready.', true);

  const { page, report } = await launch(work, { provider: codex, fixture: codex.start }, claudeHandoff);
  await readerEntry(page, work.cwd, 'Claude').click();
  const resume = page.getByRole('button', { name: 'Resume in app', exact: true });
  await expect(resume).toBeDisabled();
  await expect(resume).toHaveAccessibleDescription('This session is still running elsewhere.');
  await page.getByRole('button', { name: 'Hand off to Codex', exact: true }).click();
  const targetTurn = await rpcRequest(report, codex.turnMethod);
  expect(targetTurn.params).toMatchObject({
    input: [{ type: 'text', text_elements: [], text: expect.any(String) }], approvalPolicy: 'on-request',
  });
  const [{ text: summary }] = targetTurn.params!.input as [{ text: string }];
  expect(summary).toContain('User: Review the scratch workspace\n\nAssistant: The local notes are ready.\n\nWorkspace diff:\n');
  expect(summary).toMatch(/^tracked\.txt +\| +1 \+$/m);
  expect(summary).toContain('\nUntracked files:\nuntracked.txt');
  expect(await rpcRequest(report, 'thread/start')).toMatchObject({ params: { cwd: work.cwd, approvalPolicy: 'on-request' } });
  await expect(sessionTabs(page)).toHaveAccessibleName(/ · Codex · /);
  await expect(sessionTabs(page)).toHaveAttribute('aria-selected', 'true');
  await expect(chat(page).getByText(/Turn finished/)).toBeVisible();
});

test('failed native resume self-hands-off once and does not loop', async () => {
  test.setTimeout(90_000);
  const work = await setup();
  const initialPrompt = 'Keep this Codex context';
  const queuedPrompt = 'Continue from the saved context';
  const notice = 'Could not resume the original session. Continued in a new session.';
  const first = await launch(work, { provider: codex, fixture: codex.start });
  await newSession(first.page, work.cwd, codex);
  await say(first.page, initialPrompt);
  await expect(chat(first.page).getByText(/Turn finished/)).toBeVisible();
  const nativeId = (await rpcRequest(first.report, codex.turnMethod)).params?.threadId;
  expect(nativeId).toEqual(expect.any(String));
  const originalTabId = await sessionTabs(first.page).getAttribute('id');
  await close(first.app);

  const replacementId = '00000000-0000-4000-8000-000000000031';
  const newThreadFallback = path.join(work.userData, 'replacement.ndjson');
  const startRecording = await readFile(codex.start, 'utf8');
  await writeFile(newThreadFallback, startRecording.replaceAll(String(nativeId), replacementId));
  const replay = { provider: codex, fixture: path.join(synthetic, 'codex-resume-unknown.ndjson'), newThreadFallback };
  const second = await launch(work, replay);
  await expect(sessionTabs(second.page)).toHaveAttribute('id', originalTabId!);
  await expect(chat(second.page).locator('.msg.user')).toHaveText([initialPrompt]);
  await say(second.page, queuedPrompt);
  expect(await rpcRequest(second.report, codex.resumeMethod)).toMatchObject({ params: { threadId: nativeId, excludeTurns: true } });
  expect(await rpcRequest(second.report, 'thread/start')).toMatchObject({ params: { cwd: work.cwd } });
  expect(await rpcRequest(second.report, codex.turnMethod)).toMatchObject({
    params: {
      threadId: replacementId,
      input: [{
        type: 'text', text_elements: [],
        text: `User: ${initialPrompt}\n\nAssistant: ok\n\nUser: ${queuedPrompt}`,
      }],
    },
  });
  const replacement = sessionTabs(second.page);
  await expect(replacement).toHaveCount(1);
  await expect(replacement).not.toHaveAttribute('id', originalTabId!);
  await expect(replacement).toHaveAttribute('aria-selected', 'true');
  await expect(chat(second.page).getByText(notice, { exact: true })).toHaveCount(1);
  await expect(chat(second.page).getByText(/Turn finished/)).toBeVisible();
  const replacementTabId = await replacement.getAttribute('id');
  expect((await readReport(second.report)).filter(line => line.pid)).toHaveLength(2);
  const history = await openHistory(second.page, work.cwd);
  const originalHistory = history.getByRole('listitem').filter({
    has: second.page.getByRole('heading', { name: initialPrompt, exact: true }),
  });
  await expect(originalHistory.getByText('Ended', { exact: false })).toBeVisible();
  await history.getByLabel('Close', { exact: true }).click();
  await close(second.app);

  const third = await launch(work, replay);
  const restored = sessionTabs(third.page);
  await expect(restored).toHaveAttribute('id', replacementTabId!);
  await expect(chat(third.page).getByText(notice, { exact: true })).toHaveCount(1);
  expect(await readReport(third.report)).toEqual([]);
  await say(third.page, 'Try the replacement again');
  expect(await rpcRequest(third.report, codex.resumeMethod)).toMatchObject({ params: { threadId: replacementId, excludeTurns: true } });
  await expect(chat(third.page).getByText('The session could not be resumed', { exact: true })).toBeVisible();
  await expect(third.page.getByRole('button', { name: 'Restart', exact: true })).toBeEnabled();
  await expect(restored).toHaveCount(1);
  await expect(restored).toHaveAttribute('id', replacementTabId!);
  await expect(restored).toHaveAccessibleName(/ · Codex · error$/);
  await expect(chat(third.page).getByText(notice, { exact: true })).toHaveCount(1);
  const requests = await readReport(third.report);
  expect(requests.filter(line => line.pid)).toHaveLength(1);
  expect(requests.filter(line => line.method && sessionRequests.includes(line.method)).map(line => line.method))
    .toEqual(['thread/resume']);
});
