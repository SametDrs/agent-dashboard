import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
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

// Keep the fields the pre-MCP replays assert. In particular, ACP startup params
// can now contain a complete Dashboard lease and must never be logged wholesale.
const reportStdin = (cwd: string, newThreadFallback?: string) => `data:text/javascript,${encodeURIComponent(String.raw`
  import { appendFileSync, existsSync, realpathSync } from 'node:fs';
  import { tmpdir } from 'node:os';
  import path from 'node:path';
  import { StringDecoder } from 'node:string_decoder';
  const argv = process.argv.slice(2);
  const expectedCwd = ${JSON.stringify(cwd)};
  const fallback = ${JSON.stringify(newThreadFallback ?? null)};
  const normalize = value => process.platform === 'win32' ? path.normalize(value).toLowerCase() : path.normalize(value);
  // Core runs model probes in the temp directory. Sessions use directories created inside it.
  const isProbe = normalize(process.cwd()) === normalize(realpathSync(tmpdir()));
  const report = argv[argv.indexOf('--report') + 1] + (isProbe ? '.probes' : '');
  // The self hand-off launches a second app-server in the same app launch.
  if (!isProbe && fallback && existsSync(report)) process.argv[process.argv.indexOf('--fixture') + 1] = fallback;
  const record = value => appendFileSync(report, JSON.stringify(value) + '\n');
  const cwdMatches = value => typeof value === 'string' && normalize(value) === normalize(expectedCwd);
  record({ pid: process.pid, cwdMatches: cwdMatches(process.cwd()) });
  const cleanText = text => text
    .replace(/\bBearer\s+[\w.~+/=-]+|\b[0-9a-f]{64}\b/gi, '[redacted]')
    .replace(/\b\w+:\/\/\S+|(?:\b[A-Za-z]:[\\/]|\\\\)[^\r\n]+|(?<![\w/])\/[^\s]+/g, '[redacted]');
  const recordInput = ({ method, id, params, result }) => {
    if (typeof method === 'string') {
      const { threadId, sessionId, excludeTurns, approvalPolicy, cwd, input } = params ?? {};
      record({ method, params: { threadId, sessionId, excludeTurns, approvalPolicy,
        cwdMatches: cwd === undefined ? undefined : cwdMatches(cwd),
        input: method === 'turn/start' && Array.isArray(input) ? input.map(({ type, text, text_elements }) => ({
          type, text: typeof text === 'string' ? cleanText(text) : undefined,
          text_elements: Array.isArray(text_elements) && !text_elements.length ? [] : undefined,
        })) : undefined,
      } });
    } else if (result?.decision || result?.outcome) {
      const outcome = result.outcome;
      record({ id, result: { decision: result.decision, outcome: outcome && { outcome: outcome.outcome, optionId: outcome.optionId } } });
    }
  };
  const iterate = process.stdin[Symbol.asyncIterator];
  process.stdin[Symbol.asyncIterator] = async function* () {
    const decoder = new StringDecoder('utf8');
    let pending = '';
    for await (const chunk of iterate.call(this)) {
      const lines = (pending + decoder.write(chunk)).split('\n');
      pending = lines.pop();
      for (const line of lines) if (line.trim()) recordInput(JSON.parse(line));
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
interface ReportLine { pid?: number; method?: string; params?: Record<string, unknown>; call?: string; id?: string; nativeId?: string }
interface McpReplay { provider: McpProvider['label']; fixture: string; role?: McpRole; followUp?: boolean }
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
    if (value === undefined || /^(?:GIT_.*|AD_E2E_.*_COMMAND|ELECTRON_RENDERER_URL|PATH|HOME|USERPROFILE|CODEX_HOME|CLAUDE_CONFIG_DIR|GEMINI_CLI_HOME)$/i.test(key)) continue;
    env[key] = value;
  }
  env.PATH = [home, path.dirname(gitExecutable)].join(path.delimiter);
  env.HOME = home;
  env.USERPROFILE = home;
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

async function launch({ home, userData, cwd }: Setup,
  replay?: { provider: Provider; fixture: string; newThreadFallback?: string } | { fakes: McpReplay[] }, claudeFixture?: string) {
  const env = isolatedEnvironment(home);
  const reports = await mkdtemp(path.join(userData, 'reports-'));
  const reportFor = (label: McpProvider['label']) => path.join(reports, `${label}.jsonl`);
  const report = replay && 'provider' in replay ? reportFor(replay.provider.label) : path.join(reports, 'missing.jsonl');
  const claudeReport = reportFor('Claude');
  if (replay && 'fakes' in replay) {
    for (const { provider, fixture, role, followUp } of replay.fakes) {
      env[`AD_E2E_${provider.toUpperCase()}_COMMAND`] = JSON.stringify([
        process.execPath, provider === 'Claude' ? fakeClaude : fake,
        '--fixture', fixture, '--mcp-report', reportFor(provider), '--expected-cwd', cwd,
        ...(role ? ['--mcp-role', role] : []), ...(followUp ? ['--mcp-follow-up'] : []),
      ]);
    }
  } else if (replay) {
    env[replay.provider.env] = JSON.stringify([
      process.execPath, '--import', reportStdin(cwd, replay.newThreadFallback), fake, '--fixture', replay.fixture, '--report', report,
    ]);
  }
  if (claudeFixture) {
    env.AD_E2E_CLAUDE_COMMAND = JSON.stringify([
      process.execPath, fakeClaude, '--fixture', claudeFixture, '--mcp-report', claudeReport, '--expected-cwd', cwd,
    ]);
  }
  const app = await electron.launch({
    args: [mainEntry],
    env: { ...env, AD_E2E: '1', AD_E2E_HOME: home, AGENT_DASHBOARD_USER_DATA: userData },
  });
  apps.add(app);
  const page = await app.firstWindow();
  await expect(page.locator('.ws')).toHaveText('connected');
  return { app, page, report, claudeReport, reportFor };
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
  if ('model' in provider) await picker.getByRole('combobox', { name: 'Model', exact: true }).fill(provider.model);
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
  await page.getByRole('button', { name: 'Workspace', exact: true }).click();
  await page.getByRole('menuitem', { name: 'History', exact: true }).click();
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
      const probeReport = `${report}.probes`;
      if (provider.label === 'Codex') {
        await expect.poll(async () => (await readReport(probeReport)).some(line => line.pid !== undefined)).toBe(true);
      }
      await close(app);
      const reports = await Promise.all([readReport(report), readReport(probeReport)]);
      const pids = reports.flat().flatMap(line => line.pid === undefined ? [] : [line.pid]);
      await expect.poll(() => pids.filter(alive)).toEqual([]);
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
  expect(await rpcRequest(report, 'thread/start')).toMatchObject({ params: { cwdMatches: true, approvalPolicy: 'on-request' } });
  expect((await readReport(report))[0]).toMatchObject({ cwdMatches: true });
  const openSessionTabs = sessionTabs(page);
  const source = openSessionTabs.and(page.getByRole('tab', { name: /Record the hand-off context · Claude · idle/ }));
  const target = openSessionTabs.and(page.getByRole('tab', { name: / · Codex · / }));
  await expect(openSessionTabs).toHaveCount(2);
  await expect(target).toHaveAttribute('aria-selected', 'true');
  await expect(log.getByText(/Turn finished/)).toHaveCount(1);
  await source.click();
  await expect(source).toHaveAttribute('aria-selected', 'true');
  await expect(log.locator('.msg.user')).toHaveText([prompt]);
  await expectEvidence(claudeReport, 'launch', { cwdMatches: true });
  await expectEvidence(claudeReport, 'user', { prompt: 'handoff', prefixed: false });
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
  await expectEvidence(claudeReport, 'launch', { nativeId: externalClaudeId, resumed: true });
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
    params: { threadId: externalCodexId, cwdMatches: true, excludeTurns: true },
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
  expect(await rpcRequest(report, 'thread/start')).toMatchObject({ params: { cwdMatches: true, approvalPolicy: 'on-request' } });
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
  expect(await rpcRequest(second.report, 'thread/start')).toMatchObject({ params: { cwdMatches: true } });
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

const mcpProviders = [claude, ...providers] as const;
type McpProvider = (typeof mcpProviders)[number];
type McpRole = 'scout' | 'coder';
const childProvider = { scout: claude, coder: codex } as const;
const providerId = { Claude: 'claude', Codex: 'codex', agy: 'agy' } as const;
const delegationPrompt = 'Delegate the scratch task';
const childTask = 'Inspect the synthetic notes';
const followUp = 'Check the synthetic notes again';
const childResult = 'Synthetic turn finished.';
const followUpResult = 'Synthetic follow-up finished.';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const childTree = (page: Page) => page.getByRole('region', { name: 'Child agents' });
const childRow = (page: Page, role: McpRole) => childTree(page).getByRole('button', { name: new RegExp(`^${role} ·`) });
const spawnCard = (page: Page) => page.getByRole('group', { name: 'Child agent approval' });
const pendingBadge = (page: Page) => page.getByRole('button', { name: '1 pending approval', exact: true });

async function launchMcp(work: Setup, parent: McpProvider, role: McpRole,
  options: { delegate?: boolean; followUp?: boolean; parentFixture?: string } = {}) {
  const child = childProvider[role];
  const fixture = (provider: McpProvider) => path.join(synthetic, `${providerId[provider.label]}-mcp.ndjson`);
  const started = await launch(work, { fakes: [
    { provider: parent.label, fixture: options.parentFixture ?? fixture(parent),
      role: options.delegate ? role : undefined, followUp: options.followUp },
    { provider: child.label, fixture: fixture(child) },
  ] });
  return { ...started, parentReport: started.reportFor(parent.label), childReport: started.reportFor(child.label) };
}

async function expectEvidence(report: string, call: string, ...results: object[]) {
  await expect.poll(async () => (await readReport(report)).filter(line => line.call === call))
    .toMatchObject(results.map(result => ({ call, ...result })));
}

async function fakePid(report: string) {
  let pid: number | undefined;
  await expect.poll(async () => {
    pid = (await readReport(report)).find(line => line.call === 'launch')?.pid;
    return pid ?? 0;
  }).toBeGreaterThan(0);
  expect(alive(pid!)).toBe(true);
  return pid!;
}

async function selectChild(page: Page, role: McpRole) {
  const row = childRow(page, role);
  await expect(row).toBeVisible();
  await row.click();
  await expect(row).toHaveAttribute('aria-current', 'true');
}

async function endParent(page: Page) {
  await page.getByLabel('Session menu', { exact: true }).click();
  await page.getByRole('button', { name: 'End session', exact: true }).click();
  await expect(sessionTabs(page)).toHaveCount(0);
}

async function freshHome(work: Setup) {
  const home = await makeEmptyHome();
  dirs.push(home);
  await writeFile(gitConfig(home), '');
  return { ...work, home };
}

for (const parent of mcpProviders) {
  test.describe(`${parent.label} MCP`, () => {
    test('fake parent delegates to a cross-provider child through MCP', async () => {
      const work = await setup();
      const role = parent.label === 'Claude' ? 'coder' : 'scout';
      const { app, page, parentReport, childReport } = await launchMcp(work, parent, role, { delegate: true, followUp: true });
      await newSession(page, work.cwd, parent);
      await say(page, delegationPrompt);

      const injection = parent.label === 'agy' ? 'session/new' : 'launch';
      await expectEvidence(parentReport, injection, { mcpCount: 1, cwdMatches: true });
      if (parent.label === 'agy') await expectEvidence(parentReport, 'session/prompt', { prompt: 'delegate', prefixed: true });
      else await expectEvidence(parentReport, parent.label === 'Codex' ? 'thread/start' : 'launch', { nativeInstructions: true });
      await expectEvidence(parentReport, 'tools/list', { count: 5, matches: true });
      await expectEvidence(parentReport, 'list_roles', { role, provider: providerId[childProvider[role].label], workingFolder: 'shared' });
      await expectEvidence(parentReport, 'spawn_agent', { id: expect.stringMatching(uuid), state: 'starting' });
      const id = (await readReport(parentReport)).find(line => line.call === 'spawn_agent')?.id;
      await expectEvidence(parentReport, 'wait_agent',
        { id, state: 'completed', timedOut: false, result: 'initial' },
        { id, state: 'completed', timedOut: false, result: 'follow-up' });
      await expectEvidence(parentReport, 'get_agent_status', { id, state: 'completed', error: null, result: 'initial' });
      await expectEvidence(parentReport, 'send_to_agent', { id, accepted: true });
      await expect(chat(page).getByText(/Turn finished/)).toHaveCount(1);

      const row = childRow(page, role);
      await expect(row).toHaveAccessibleName(`${role} · ${childTask} · completed`);
      await expect(row.locator('..')).toContainText(childProvider[role].label);
      await selectChild(page, role);
      await expect(chat(page).locator('.msg.user')).toHaveText([childTask, followUp]);
      await expect(chat(page).locator('.msg.assistant:not(.delta)')).toHaveText([childResult, followUpResult]);
      await expectEvidence(childReport, 'launch', { cwdMatches: true, mcpCount: 0 });
      if (role === 'coder') await expectEvidence(childReport, 'thread/start', { cwdMatches: true });
      await expectEvidence(childReport, childProvider[role] === claude ? 'user' : 'turn/start',
        { prompt: 'task', prefixed: false }, { prompt: 'follow-up', prefixed: false });

      const pids = await Promise.all([fakePid(parentReport), fakePid(childReport)]);
      await close(app);
      await expect.poll(() => pids.filter(alive)).toEqual([]);
    });
  });
}

test('pending spawn survives renderer reload and denies without launching', async () => {
  const work = await setup();
  const { page, parentReport, childReport } = await launchMcp(work, claude, 'coder', { delegate: true });
  await page.getByRole('button', { name: /Settings/ }).click();
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  await settings.getByLabel('Spawn approval policy').selectOption('always');
  await settings.getByRole('button', { name: 'Close', exact: true }).click();
  await newSession(page, work.cwd, claude);
  await say(page, delegationPrompt);
  await expect(spawnCard(page)).toContainText(childTask);
  await expect(pendingBadge(page)).toBeVisible();
  const reserved = { id: expect.stringMatching(uuid), state: 'pending-approval' };
  await expectEvidence(parentReport, 'spawn_agent', reserved);
  const deniedId = (await readReport(parentReport)).find(line => line.call === 'spawn_agent')?.id;
  expect(await readReport(childReport)).toEqual([]);

  await page.reload();
  await pendingBadge(page).click();
  await expect(spawnCard(page)).toContainText(childTask);
  await spawnCard(page).getByRole('button', { name: 'Deny', exact: true }).click();
  await expect(pendingBadge(page)).toHaveCount(0);
  await expect(spawnCard(page)).toHaveCount(0);
  await expectEvidence(parentReport, 'wait_agent', { id: deniedId, state: 'cancelled', error: 'approval-denied', timedOut: false });
  await expect(chat(page).getByText(/Turn finished/)).toHaveCount(1);
  expect(await readReport(childReport)).toEqual([]);

  await say(page, delegationPrompt);
  await expect(pendingBadge(page)).toBeVisible();
  await expectEvidence(parentReport, 'spawn_agent', { ...reserved, id: deniedId }, reserved);
  const [, approved] = (await readReport(parentReport)).filter(line => line.call === 'spawn_agent');
  expect(approved.id).not.toBe(deniedId);
  expect(await readReport(childReport)).toEqual([]);
  await spawnCard(page).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(pendingBadge(page)).toHaveCount(0);
  await expect(spawnCard(page)).toHaveCount(0);
  await expectEvidence(parentReport, 'wait_agent', { id: deniedId, state: 'cancelled' },
    { id: approved.id, state: 'completed', timedOut: false, result: 'initial' });
  await selectChild(page, 'coder');
  await expect(chat(page).locator('.msg.user')).toHaveText([childTask]);
  const pids = await Promise.all([fakePid(parentReport), fakePid(childReport)]);
  await page.getByRole('button', { name: 'Back to parent', exact: true }).click();
  await endParent(page);
  await expect.poll(() => pids.filter(alive)).toEqual([]);
});

test('relaunch retains parent and child ownership and resumes lazily', async () => {
  const work = await setup();
  const first = await launchMcp(work, codex, 'scout', { delegate: true });
  await newSession(first.page, work.cwd, codex);
  const parentTab = await sessionTabs(first.page).getAttribute('id');
  await say(first.page, delegationPrompt);
  await expectEvidence(first.parentReport, 'wait_agent', { state: 'completed', result: 'initial' });
  await expect(chat(first.page).getByText(/Turn finished/)).toHaveCount(1);
  await selectChild(first.page, 'scout');
  await expect(chat(first.page).locator('.msg.user')).toHaveText([childTask]);
  await expect(chat(first.page).locator('.msg.assistant:not(.delta)')).toHaveText([childResult]);
  await expectEvidence(first.childReport, 'launch', { nativeId: expect.stringMatching(uuid), resumed: false, mcpCount: 0 });
  const nativeId = (await readReport(first.childReport)).find(line => line.call === 'launch')?.nativeId;
  const pids = await Promise.all([fakePid(first.parentReport), fakePid(first.childReport)]);
  await close(first.app);
  await expect.poll(() => pids.filter(alive)).toEqual([]);

  const second = await launchMcp(await freshHome(work), codex, 'scout');
  await expect(sessionTabs(second.page)).toHaveAttribute('id', parentTab!);
  await selectChild(second.page, 'scout');
  await expect(chat(second.page).locator('.msg.user')).toHaveText([childTask]);
  await expect(chat(second.page).locator('.msg.assistant:not(.delta)')).toHaveText([childResult]);
  expect(await readReport(second.parentReport)).toEqual([]);
  expect(await readReport(second.childReport)).toEqual([]);
  await say(second.page, followUp);
  await expectEvidence(second.childReport, 'launch', { nativeId, resumed: true, cwdMatches: true, mcpCount: 0, nativeInstructions: false });
  await expectEvidence(second.childReport, 'user', { prompt: 'follow-up', prefixed: true });
  await expect(chat(second.page).locator('.msg.user')).toHaveText([childTask, followUp]);
  await expect(chat(second.page).locator('.msg.assistant:not(.delta)')).toHaveText([childResult, childResult]);
  expect(await readReport(second.parentReport)).toEqual([]);
  const childPid = await fakePid(second.childReport);
  await close(second.app);
  await expect.poll(() => alive(childPid)).toBe(false);
});

test('unsupported injection shows why and manual role launch still works', async () => {
  const agy = providers[1];
  const work = await setup();
  const first = await launchMcp(work, agy, 'scout');
  await newSession(first.page, work.cwd, agy);
  await say(first.page, 'Save the synthetic agy context');
  await expect(chat(first.page).getByText(/Turn finished/)).toHaveCount(1);
  const parentPid = await fakePid(first.parentReport);
  await close(first.app);
  await expect.poll(() => alive(parentPid)).toBe(false);

  const resumed = await freshHome(work);
  const second = await launchMcp(resumed, agy, 'scout', { parentFixture: agy.resume });
  await say(second.page, 'Continue the synthetic agy context');
  await expect(second.page.getByText('Dashboard MCP tools are unavailable in this CLI session.', { exact: true })).toBeVisible();
  await expect(chat(second.page).getByText(/Turn finished/)).toHaveCount(2);
  await expectEvidence(second.parentReport, 'session/load', { mcpCount: 0 });
  await expectEvidence(second.parentReport, 'session/prompt', { prompt: 'agy-load', prefixed: false });
  await second.page.getByLabel('Session menu', { exact: true }).click();
  await second.page.getByRole('button', { name: 'Start a child agent', exact: true }).click();
  const launcher = second.page.getByRole('dialog', { name: 'Start a child agent', exact: true });
  await launcher.getByLabel('Role', { exact: true }).selectOption({ label: 'scout · Claude' });
  await launcher.getByLabel('Task', { exact: true }).fill(childTask);
  await launcher.getByRole('button', { name: 'Start agent', exact: true }).click();
  await expect(launcher).toHaveCount(0);
  await selectChild(second.page, 'scout');
  await expect(chat(second.page).locator('.msg.user')).toHaveText([childTask]);
  await expect(chat(second.page).locator('.msg.assistant:not(.delta)')).toHaveText([childResult]);
  await expectEvidence(second.childReport, 'launch', { mcpCount: 0 });
  const pids = await Promise.all([fakePid(second.parentReport), fakePid(second.childReport)]);
  await close(second.app);
  await expect.poll(() => pids.filter(alive)).toEqual([]);
  expect((await readdir(resumed.home)).filter(name => ['.claude', '.codex', '.gemini'].includes(name))).toEqual([]);
});
