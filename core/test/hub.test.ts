import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ClientMsg, ControlledSession, ModelOption, RoleInput, ServerMsg, Workspace } from '../../shared/types';
import { runAgyUsage } from '../src/agyUsage';
import * as bridge from '../src/bridge/statusline';
import { openAppDb, type AppDb } from '../src/db';
import { CoreHub } from '../src/hub';
import * as mcpServer from '../src/mcp/server';
import * as modelProbe from '../src/models/probe';
import { paths } from '../src/paths';
import * as binaries from '../src/providers/resolveBinary';
import { resolveAgyBinary } from '../src/providers/resolveBinary';
import * as handoffSummary from '../src/sessions/handoffSummary';
import * as external from '../src/sessions/external';
import { ClaudeTranscript } from '../src/readers/claude';
import { SessionManager } from '../src/sessions/manager';
import { createAgentRepo } from '../src/sessions/agentRepo';
import { createSessionRepo } from '../src/sessions/repo';
import { JsonlTail } from '../src/util/jsonlTail';
import { DatabaseSync } from '../src/util/sqlite';
import { localDay } from '../src/watcher';
import { existingWorkspacePath } from '../src/workspaces/path';
import { createAgentWorktrees } from '../src/workspaces/agentWorktree';
import * as workspaceRepos from '../src/workspaces/repo';
import { createWorkspaceRepo } from '../src/workspaces/repo';
import { aiStep, buildAgyDb, errStep, genRow, userStep, type FixtureStep } from './helpers/agyFixture';
import { memoryClient } from './helpers/memoryClient';

vi.mock('../src/agyUsage', async importOriginal => ({
  ...await importOriginal<typeof import('../src/agyUsage')>(),
  runAgyUsage: vi.fn(async () => ''),
}));

// Fake terminal PIDs must never reach OS process management.
const terminalCleanup = vi.hoisted(() => vi.fn<() => void>());
vi.mock('../src/terminal/manager', async importOriginal => {
  const manager = await importOriginal<typeof import('../src/terminal/manager')>();
  return { ...manager, createTerminalManager: (options: Parameters<typeof manager.createTerminalManager>[0]) =>
    manager.createTerminalManager({ ...options, platform: 'win32', killTree: async () => terminalCleanup(),
      createJob: () => ({ assign() {}, close: terminalCleanup, terminate() {} }) }) };
});
const ptyMock = vi.hoisted(() => ({ ptys: [] as FakeHubPty[], available: true }));
vi.mock('../src/terminal/pty', () => ({
  loadPty: () => (ptyMock.available ? fakeHubSpawn : null),
  resetPtyForTest: () => {},
}));
interface FakeHubPty {
  pid: number; file: string; args: string[]; opts: { cwd: string; env: Record<string, string>; cols: number; rows: number };
  written: string[]; sizes: [number, number][]; kills: number; emit(data: string): void; exit(code: number): void;
  onData(cb: (d: string) => void): { dispose(): void }; onExit(cb: (e: { exitCode: number }) => void): { dispose(): void };
  write(d: string): void; resize(c: number, r: number): void; kill(): void;
}
function fakeHubSpawn(file: string, args: string[], opts: FakeHubPty['opts']): FakeHubPty {
  let dataCb: ((d: string) => void) | null = null;
  let exitCb: ((e: { exitCode: number }) => void) | null = null;
  const pty: FakeHubPty = {
    pid: 4_000_000 + ptyMock.ptys.length, file, args, opts, written: [], sizes: [], kills: 0,
    onData: cb => { dataCb = cb; return { dispose: () => { dataCb = null; } }; },
    onExit: cb => { exitCb = cb; return { dispose: () => { exitCb = null; } }; },
    write: d => { pty.written.push(d); }, resize: (c, r) => { pty.sizes.push([c, r]); },
    kill: () => { pty.kills++; pty.exit(1); },
    emit: d => dataCb?.(d), exit: code => exitCb?.({ exitCode: code }),
  };
  ptyMock.ptys.push(pty);
  return pty;
}

let home: string;
let dataDir: string;
let hub: CoreHub | undefined;
const original = Buffer.from('﻿$raw = [Console]::In.ReadToEnd()\r\nWrite-Output $raw\r\n');
const targetId = 'claude:worker';

async function put(file: string, contents: string | Buffer) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, contents);
}
async function startHub(dir = dataDir) {
  const created = new CoreHub({ home, dataDir: dir });
  hub = created;
  await created.start();
  return created;
}
function row(text: string, date = new Date(), cwd = home) {
  return JSON.stringify({ type: 'user', timestamp: date.toISOString(), cwd, message: { content: text } }) + '\n';
}
function usage(id: string, date: Date) {
  return JSON.stringify({ type: 'assistant', timestamp: date.toISOString(),
    message: { id, usage: { input_tokens: 3, output_tokens: 2, cache_read_input_tokens: 90 } } }) + '\n';
}
async function connect() {
  const mem = memoryClient();
  hub!.attach(mem.client);
  async function next<T extends ServerMsg['type']>(type: T, timeout = 2000) {
    await vi.waitFor(() => {
      expect(mem.received.some(m => m.type === type), 'waiting for ' + type).toBe(true);
    }, { timeout, interval: 10 });
    return mem.received.splice(mem.received.findIndex(m => m.type === type), 1)[0] as Extract<ServerMsg, { type: T }>;
  }
  return { ...mem, next, inbox: mem.received, send: (msg: ClientMsg) => mem.push(msg) };
}

async function worktreeReader() {
  const worktree = join(dataDir, 'worktrees', 'test-run');
  const cwd = join(worktree, 'src');
  const nativeId = '12345678-1234-4321-8123-123456789abc';
  const readerId = `claude:${nativeId}`;
  await mkdir(cwd, { recursive: true });
  await put(join(paths(home).claudeProjects, 'demo', `${nativeId}.jsonl`), row('worktree prompt', new Date(), cwd));
  return { worktree, readerId };
}

function registerWorktreeRun(started: CoreHub) {
  const agents = createAgentRepo(started['db']!);
  const runId = 'test-run';
  agents.insert({ id: runId, parentId: 'parent', workspaceId: 'workspace', task: 'Edit', state: 'starting', now: 1,
    role: { id: 'role', name: 'editor', provider: 'claude', effort: null, model: null, instructions: '',
      allowedTools: null, permissionMode: 'ask', workingFolder: 'worktree', appearanceId: null } });
  const setWorktree = (worktreePath: string | null) => {
    agents.update(runId, { worktreePath });
    started['manager']!['publishAgentRun']('parent', runId);
  };
  return { runId, setWorktree };
}

test('reader sessions stay linked across run updates and watcher snapshots after agent removal', async () => {
  const { worktree, readerId } = await worktreeReader();
  const rollout = join(paths(home).codexSessions, '2026', '11', '26', 'rollout-test.jsonl');
  await put(rollout, await readFile(new URL('./fixtures/codex/rollout.jsonl', import.meta.url)));
  const { runId, setWorktree } = registerWorktreeRun(await startHub());
  const client = await connect();
  const initialSnapshot = await client.next('snapshot');
  expect(initialSnapshot.agents).toContainEqual(expect.objectContaining({ provider: 'codex' }));
  const initial = initialSnapshot.sessions.find(session => session.id === readerId);
  expect(initial).toBeDefined();
  expect(initial?.agentRunId).toBeUndefined();

  setWorktree(worktree);
  expect(await client.next('session')).toMatchObject({ session: { id: readerId, agentRunId: runId } });
  expect((await (await connect()).next('snapshot')).sessions)
    .toContainEqual(expect.objectContaining({ id: readerId, agentRunId: runId }));

  await rm(rollout);
  const removalSnapshot = await client.next('snapshot');
  expect(removalSnapshot.agents.some(agent => agent.provider === 'codex')).toBe(false);
  expect(removalSnapshot.sessions).toContainEqual(expect.objectContaining({ id: readerId, agentRunId: runId }));

  setWorktree(null);
  const unlinked = await client.next('session');
  expect(unlinked.session.id).toBe(readerId);
  expect(unlinked.session.agentRunId).toBeUndefined();
});

test('an owned worktree reader cannot resume or hand off as an independent root', async () => {
  const { worktree, readerId } = await worktreeReader();
  const { setWorktree } = registerWorktreeRun(await startHub());
  setWorktree(worktree);
  const client = await connect();
  client.send({ type: 'ctlExternalResume', requestId: 1, targetId: readerId, confirm: true });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 1, ok: false, error: 'session-owned-by-run' });
  client.send({ type: 'ctlExternalHandoff', requestId: 2, targetId: readerId, provider: 'codex' });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 2, ok: false, error: 'session-owned-by-run' });
});

test('worktree review controls validate requests and expose only stable errors', async () => {
  await startHub();
  const client = await connect();
  client.push({ type: 'ctlAgentWorktreePreview', requestId: 90, agentId: 'missing-agent' });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 90, ok: false, error: 'worktree-unavailable' });
  client.push({ type: 'ctlAgentWorktreeResolve', requestId: 91, agentId: 'missing-agent', revision: 'invalid', action: 'merge' });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 91, ok: false, error: 'invalid-input' });
  client.push({ type: 'ctlAgentWorktreeResolve', requestId: 92, agentId: 'missing-agent', revision: 'a'.repeat(64), action: 'discard' });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 92, ok: false, error: 'worktree-unavailable' });
});

test('routes real Git preview, conflict, merge and previewless discard through CoreHub', async () => {
  const cwd = join(home, 'checkout');
  await mkdir(cwd);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=', ...args], {
    cwd, timeout: 5000, windowsHide: true,
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key))),
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, 'no-config'), GIT_TERMINAL_PROMPT: '0' },
  });
  git('init', '--initial-branch=main');
  git('config', 'core.autocrlf', 'false');
  await put(join(cwd, 'edit.txt'), 'base\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Base');
  const worktrees = createAgentWorktrees(dataDir);
  const db = openAppDb(dataDir);
  try {
    const agents = createAgentRepo(db);
    for (const id of ['merge', 'discard']) {
      agents.insert({ id, parentId: 'parent', workspaceId: 'workspace', task: 'Edit', state: 'starting', now: 1,
        role: { id: 'role', name: 'editor', provider: 'claude', effort: null, model: null, instructions: '',
          allowedTools: null, permissionMode: 'ask', workingFolder: 'worktree', appearanceId: null } });
      const tree = await worktrees.allocate(cwd, created => agents.setWorktree(id, created));
      agents.markWorktreeReady(id);
      agents.update(id, { state: 'ended' });
      await put(join(tree.path, 'edit.txt'), 'child\n');
      if (id === 'discard') await rm(join(tree.path, '.git'));
    }
  } finally { db.close(); }
  await startHub();
  const client = await connect();
  const review = async (msg: Extract<ClientMsg, { type: 'ctlAgentWorktreePreview' | 'ctlAgentWorktreeResolve' }>) => {
    client.send(msg);
    return client.next('ctlReply', 5000);
  };
  const preview = await review({ type: 'ctlAgentWorktreePreview', requestId: 10, agentId: 'merge' });
  expect(preview).toMatchObject({ ok: true, preview: { files: [{ path: 'edit.txt' }] } });
  const revision = preview.preview!.revision;
  await put(join(cwd, 'edit.txt'), 'parent\n');
  expect(await review({ type: 'ctlAgentWorktreeResolve', requestId: 11, agentId: 'merge', revision, action: 'merge' })).toEqual({
    type: 'ctlReply', requestId: 11, ok: false, error: 'worktree-conflict', conflictPaths: ['edit.txt'],
  });
  await put(join(cwd, 'edit.txt'), 'base\n');
  expect(await review({ type: 'ctlAgentWorktreeResolve', requestId: 12, agentId: 'merge', revision, action: 'merge' })).toMatchObject({ ok: true });
  expect(await readFile(join(cwd, 'edit.txt'), 'utf8')).toBe('child\n');
  expect(await review({ type: 'ctlAgentWorktreeResolve', requestId: 13, agentId: 'discard', action: 'discard' })).toMatchObject({ ok: true });
}, 20_000);
beforeEach(async () => {
  ptyMock.ptys.length = 0;
  ptyMock.available = true;
  home = await mkdtemp(join(tmpdir(), 'dashboard-hub-'));
  dataDir = join(home, 'data');
  await put(paths(home).statuslinePs1, original);
});
afterEach(async () => {
  try { await hub?.stop().catch(() => {}); } finally {
    hub = undefined;
    vi.restoreAllMocks();
    // retries: a late daily-cache write can race the cleanup under load (ENOTEMPTY on Windows)
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('scans recent sources, links agents, streams complete UTF-8 lines and pages a shared history', async () => {
  const roots = paths(home);
  const project = join(roots.claudeProjects, 'demo');
  const transcript = join(project, 'main', 'subagents', 'agent-worker.jsonl');
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  await put(join(roots.claudeSessions, process.pid + '.json'), JSON.stringify({
    pid: process.pid, sessionId: 'main', cwd: home, startedAt: yesterday.getTime(),
  }));
  await put(join(project, 'main.jsonl'), row('first') + usage('a', yesterday) + usage('b', today) + usage('b', today));
  await put(transcript, Array.from({ length: 1005 }, (_, i) => row('line ' + i)).join(''));
  await put(transcript.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ agentType: 'coder', description: 'fixture' }));
  const status = (pct: number) => JSON.stringify({ session_id: 'main', context_window: { used_percentage: pct },
    rate_limits: { five_hour: { used_percentage: pct } } });
  await put(join(roots.claudeStatuslineDir, 'main.json'), status(42));
  const earlier = new Date(Date.now() - 60_000);
  await utimes(join(roots.claudeStatuslineDir, 'main.json'), earlier, earlier);
  await put(join(roots.claudeStatuslineDir, 'unmetered.json'), JSON.stringify({ session_id: 'unmetered' }));
  await put(join(roots.claudeStatuslineDir, 'later.tmp'), status(99));
  const old = join(project, 'old.jsonl');
  await put(old, row('expired'));
  await utimes(old, new Date(0), new Date(0));
  const rollout = join(roots.codexSessions, '2026', '11', '26', 'rollout-test.jsonl');
  await put(rollout, await readFile(new URL('./fixtures/codex/rollout.jsonl', import.meta.url)));
  await mkdir(roots.agyConversations, { recursive: true });
  buildAgyDb(join(roots.agyConversations, 'cascade.db'), { workspaceUri: 'file:///C:/demo',
    gen: [genRow('agy-model', 10, 4, 80)], steps: [userStep('agy', Math.floor(today.getTime() / 1000))] });
  hub = await startHub();
  const client = await connect();
  const snap = await client.next('snapshot');
  expect(snap.sessions.map(s => s.id).sort()).toEqual(['agy:cascade', 'claude:main']);
  expect(snap.sessions.find(s => s.id === 'claude:main')).toMatchObject({ active: true, contextPct: 42, agentIds: [targetId] });
  expect(snap.agents).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: targetId, sessionId: 'claude:main', task: 'fixture' }),
    expect.objectContaining({ provider: 'codex', sessionId: null }),
  ]));
  expect(snap.limits.claude.fiveHour?.usedPct).toBe(42);
  expect(snap.limits.codex.fiveHour?.usedPct).toBe(22);
  expect(snap.daily).toHaveLength(7);
  expect(snap.daily.slice(-2).map(d => d.claude)).toEqual([5, 5]);
  expect(snap.daily.at(-1)?.agy).toBe(14);
  client.send({ type: 'subscribe', targetId });
  expect(await client.next('diff')).toMatchObject({ targetId, files: [] });
  const latest = await client.next('conv');
  expect(latest.lines).toHaveLength(500);
  expect(latest).toMatchObject({ older: false, reset: true, hasMore: true });
  client.send({ type: 'older', targetId, beforeSeq: latest.lines[0].seq, requestId: 7 });
  const older = await client.next('conv');
  expect(older).toMatchObject({ older: true, reset: false, hasMore: true, requestId: 7 });
  expect(older.lines.map(l => l.seq)).toEqual(Array.from({ length: 500 }, (_, i) => i + 5));
  client.send({ type: 'older', targetId, beforeSeq: 5 });
  expect(await client.next('conv')).toMatchObject({ hasMore: false, lines: Array.from({ length: 5 }, (_, seq) => expect.objectContaining({ seq })) });
  const record = Buffer.from(row('split 🐾'));
  const split = record.indexOf(Buffer.from('🐾')) + 1;
  await appendFile(transcript, record.subarray(0, split));
  await delay(240);
  expect(client.inbox.some(m => m.type === 'conv')).toBe(false);
  client.inbox.length = 0;
  await appendFile(transcript, record.subarray(split));
  expect((await client.next('agent', 950)).agent.id).toBe(targetId);
  expect(await client.next('conv')).toMatchObject({ reset: false, lines: [expect.objectContaining({ seq: 1005, text: 'split 🐾' })] });
  client.send({ type: 'unsubscribe', targetId });
  client.send({ type: 'settings', settings: { ...snap.settings, stuckMinutes: 12 } });
  expect((await client.next('settings')).settings.stuckMinutes).toBe(12);
  await appendFile(transcript, row('unsubscribed') + usage('c', today));
  expect((await client.next('daily')).daily.at(-1)?.claude).toBe(10);
  expect(client.inbox.some(m => m.type === 'conv')).toBe(false);
  await Promise.all([hub.stop(), hub.stop()]);
  hub = await startHub();
  const restarted = await (await connect()).next('snapshot');
  expect(restarted.settings.stuckMinutes).toBe(12);
  expect(restarted.daily.slice(-2).map(d => d.claude)).toEqual([5, 10]);
});


test('fresh home: start() resolves and snapshot has empty sessions and all limit windows null', async () => {
  const empty = await mkdtemp(join(tmpdir(), 'dashboard-empty-'));
  try {
    const fresh = new CoreHub({ home: empty, dataDir: join(empty, 'data') });
    hub = fresh;
    await fresh.start();
    const client = await connect();
    const snap = await client.next('snapshot');
    expect(snap.sessions).toEqual([]);
    expect(snap.agents).toEqual([]);
    for (const l of [snap.limits.claude, snap.limits.codex]) expect([l.fiveHour, l.weekly]).toEqual([null, null]);
    expect([snap.limits.agy.geminiFiveHour, snap.limits.agy.geminiWeekly, snap.limits.agy.argonWeekly]).toEqual([null, null, null]);
    expect(snap.settings).toMatchObject({ language: 'en', statuslineBridge: false, sidebarFolders: [] });
  } finally {
    await hub?.stop();
    hub = undefined;
    await rm(empty, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('malformed client messages are ignored', async () => {
  await startHub();
  const bad = await connect();
  const before = (await bad.next('snapshot')).settings;
  for (const msg of [42, null, 'x', [], {}, { type: 'nope' }, { type: 'settings' },
    { type: 'settings', settings: { stuckMinutes: -1 } }, { type: 'subscribe', targetId: 5 },
    { type: 'older', targetId: 'a', beforeSeq: 'x' }]) {
    expect(() => bad.push(msg)).not.toThrow();
  }
  await delay(50);
  expect(bad.received.filter(m => m.type === 'settings')).toEqual([]);
  const other = await connect();
  expect((await other.next('snapshot')).settings).toEqual(before);
});

test('closing a client releases its subscriptions', async () => {
  const transcript = join(paths(home).claudeProjects, 'demo', 'main', 'subagents', 'agent-worker.jsonl');
  await put(transcript, row('one'));
  await put(transcript.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ agentType: 'coder', description: 'fixture' }));
  await startHub();
  const client = await connect();
  await client.next('snapshot');
  client.send({ type: 'subscribe', targetId });
  await client.next('conv');
  expect(hub!.clientCount()).toBe(1);
  client.close();
  expect(hub!.clientCount()).toBe(0);
  client.received.length = 0;
  await appendFile(transcript, row('two'));
  await delay(400);
  expect(client.received).toEqual([]);
});

test('subscriptions are capped at 64 per client', async () => {
  await startHub();
  const client = await connect();
  await client.next('snapshot');
  for (let i = 0; i < 64; i++) client.send({ type: 'subscribe', targetId: 'claude:t' + i });
  expect(client.received.filter(m => m.type === 'conv')).toHaveLength(64);
  client.send({ type: 'subscribe', targetId: 'claude:extra' });
  expect(client.received.filter(m => m.type === 'conv')).toHaveLength(64);
  client.send({ type: 'subscribe', targetId: 'claude:t0' });
  expect(client.received.filter(m => m.type === 'conv')).toHaveLength(65);
});

test('data dir with non-ASCII and spaces works', async () => {
  const dir = join(home, 'Şükrü Öz');
  await startHub(dir);
  const client = await connect();
  const snap = await client.next('snapshot');
  client.send({ type: 'settings', settings: { ...snap.settings, stuckMinutes: 9, language: 'tr' } });
  expect((await client.next('settings')).settings).toMatchObject({ stuckMinutes: 9, language: 'tr' });
  await hub!.stop();
  expect(existsSync(join(dir, 'app.db'))).toBe(true);
  expect(existsSync(join(dir, 'daily-tokens.json'))).toBe(true);
  await startHub(dir);
  expect((await (await connect()).next('snapshot')).settings).toMatchObject({ stuckMinutes: 9, language: 'tr' });
});

test('default settings reach the first snapshot', async () => {
  await startHub();
  expect((await (await connect()).next('snapshot')).settings).toMatchObject({ language: 'en', statuslineBridge: false, sidebarFolders: [] });
});

test('the statusline bridge is installed only when enabled and restored when disabled or on stop', async () => {
  const install = vi.spyOn(bridge, 'installBridge');
  const uninstall = vi.spyOn(bridge, 'uninstallBridge');
  await startHub();
  expect(install).not.toHaveBeenCalled();
  expect(await readFile(paths(home).statuslinePs1)).toEqual(original);
  const client = await connect();
  const snap = await client.next('snapshot');
  client.send({ type: 'settings', settings: { ...snap.settings, statuslineBridge: true } });
  await client.next('settings');
  await vi.waitFor(async () => expect(await readFile(paths(home).statuslinePs1)).not.toEqual(original));
  client.send({ type: 'settings', settings: { ...snap.settings, statuslineBridge: false } });
  await vi.waitFor(async () => expect(await readFile(paths(home).statuslinePs1)).toEqual(original));
  client.send({ type: 'settings', settings: { ...snap.settings, statuslineBridge: true } });
  await vi.waitFor(async () => expect(await readFile(paths(home).statuslinePs1)).not.toEqual(original));
  await hub!.stop();
  expect(await readFile(paths(home).statuslinePs1)).toEqual(original);
  expect(uninstall).toHaveBeenCalledTimes(2);
});

test('a non-owner never uninstalls the bridge', async () => {
  vi.spyOn(bridge, 'installBridge').mockResolvedValue({ installed: false, owner: false });
  const uninstall = vi.spyOn(bridge, 'uninstallBridge');
  await startHub();
  const client = await connect();
  const snap = await client.next('snapshot');
  client.send({ type: 'settings', settings: { ...snap.settings, statuslineBridge: true } });
  await client.next('settings');
  await delay(50);
  await hub!.stop();
  expect(uninstall).not.toHaveBeenCalled();
});

test('stop finishes remaining cleanup when bridge restoration reports an error', async () => {
  await startHub();
  const client = await connect();
  const snap = await client.next('snapshot');
  client.send({ type: 'settings', settings: { ...snap.settings, statuslineBridge: true } });
  await vi.waitFor(async () => expect(await readFile(paths(home).statuslinePs1)).not.toEqual(original));
  const restore = bridge.uninstallBridge;
  vi.spyOn(bridge, 'uninstallBridge').mockImplementationOnce(async (...args) => {
    await restore(...args);
    throw new Error('fixture restoration failure');
  });
  const stopping = hub!.stop();
  expect(hub!.stop()).toBe(stopping);
  await expect(stopping).rejects.toThrow();
  expect(await readFile(join(dataDir, 'daily-tokens.json'), 'utf8')).toBe('{}');
  expect(await readFile(paths(home).statuslinePs1)).toEqual(original);
});

test('stop saves the daily cache and releases all clients', async () => {
  const file = join(paths(home).claudeProjects, 'demo', 'shutdown.jsonl');
  const today = new Date();
  await put(file, usage('shutdown', today));
  await startHub();
  const client = await connect();
  expect((await client.next('snapshot')).daily.at(-1)?.claude).toBe(5);
  await hub!.stop();
  expect(JSON.parse(await readFile(join(dataDir, 'daily-tokens.json'), 'utf8'))[file]).toMatchObject({
    provider: 'claude', perDay: { [localDay(today.getTime())]: 5 },
  });
  expect(hub!.clientCount()).toBe(0);
});

test('an append during the initial scan reaches the same history and daily cache once', async () => {
  const file = join(paths(home).claudeProjects, 'demo', 'race.jsonl');
  const today = new Date();
  await put(file, row('baseline') + usage('a', today));
  hub = await startHub();
  await hub!.stop();
  const readNew = JsonlTail.prototype.readNew;
  vi.spyOn(JsonlTail.prototype, 'readNew').mockImplementationOnce(async function (this: JsonlTail) {
    await appendFile(file, row('racing append') + usage('b', today));
    const rows = await readNew.call(this);
    await appendFile(file, row('after read') + usage('c', today));
    return rows;
  });
  hub = await startHub();
  await vi.waitFor(() => expect(hub!.store.snapshot().daily.at(-1)?.claude).toBe(15));
  const client = await connect();
  await client.next('snapshot');
  client.send({ type: 'subscribe', targetId: 'claude:race' });
  expect((await client.next('conv')).lines.map(l => l.text)).toEqual(['baseline', 'racing append', 'after read']);
});

test('agy steps updated in place reach subscribers as a reset, appends stay incremental', async () => {
  const sec = Math.floor(Date.now() / 1000);
  // idx 2 is a tool execution still running (no line yet) while idx 3 already exists.
  const { targetId, write } = await startAgyFixture([
    userStep('go', sec), aiStep('plan', sec, { name: 'run', args: '{}' }),
    { ...errStep('unused', sec), status: 1, err: null }, aiStep('later', sec),
  ]);
  const client = await connect();
  await client.next('snapshot');
  const conv = () => client.next('conv', 3000);
  client.send({ type: 'subscribe', targetId });
  expect(await conv()).toMatchObject({ reset: true, older: false });
  // seq 8 (idx 2) is below the cursor 12 (idx 3): an append-only stream would skip it.
  write('UPDATE steps SET status = 7, error_details = ? WHERE idx = 2', errStep('boom', sec).err);
  const reset = await conv();
  expect(reset).toMatchObject({ reset: true, older: false, hasMore: false });
  expect(reset.lines.map(l => [l.seq, l.kind, l.text])).toEqual([
    [0, 'user', 'go'], [4, 'ai', 'plan'], [5, 'tool', 'run {}'], [8, 'out', 'boom'], [12, 'ai', 'later'],
  ]);
  // Growing text of the newest, already sent step.
  write('UPDATE steps SET step_payload = ? WHERE idx = 3', aiStep('later and more', sec).payload);
  expect(await conv()).toMatchObject({ reset: true, lines: expect.arrayContaining([expect.objectContaining({ seq: 12, text: 'later and more' })]) });
  const next = aiStep('appended', sec);
  write('INSERT INTO steps(idx, step_type, status, metadata, error_details, step_payload) VALUES (4, ?, 3, ?, NULL, ?)',
    next.step_type, next.metadata, next.payload);
  expect(await conv()).toMatchObject({ reset: false, older: false, lines: [expect.objectContaining({ seq: 16, text: 'appended' })] });
});

async function startAgyFixture(steps: FixtureStep[]) {
  const dir = paths(home).agyConversations;
  await mkdir(dir, { recursive: true });
  const db = join(dir, 'cascade.db');
  buildAgyDb(db, { workspaceUri: 'file:///C:/demo', gen: [], steps });
  hub = await startHub();
  return {
    targetId: 'agy:cascade',
    write(sql: string, ...args: (number | Buffer | null)[]) {
      const handle = new DatabaseSync(db);
      try { handle.prepare(sql).run(...args); } finally { handle.close(); }
    },
  };
}

test('agy subscribers reset when a step well before the tail emits an error', async () => {
  const sec = Math.floor(Date.now() / 1000);
  const steps = Array.from({ length: 11 }, (_, i) => aiStep('step ' + i, sec));
  steps[2] = { ...errStep('unused', sec), status: 1, err: null };
  const { targetId, write } = await startAgyFixture(steps);
  const client = await connect();
  await client.next('snapshot');
  client.send({ type: 'subscribe', targetId });
  expect((await client.next('conv')).lines.map(l => l.seq)).not.toContain(8);

  write('UPDATE steps SET status = 7, error_details = ? WHERE idx = 2', errStep('late failure', sec).err);
  expect(await client.next('conv')).toMatchObject({
    targetId, reset: true, lines: expect.arrayContaining([
      expect.objectContaining({ seq: 8, kind: 'out', text: 'late failure' }),
      expect.objectContaining({ seq: 40, text: 'step 10' }),
    ]),
  });
});

test('agy rollbacks reset existing subscriptions and update fresh subscriptions', async () => {
  const sec = Math.floor(Date.now() / 1000);
  const { targetId, write } = await startAgyFixture([
    userStep('go', sec), aiStep('keep', sec), aiStep('discard', sec), aiStep('discard too', sec),
  ]);
  const client = await connect();
  await client.next('snapshot');
  client.send({ type: 'subscribe', targetId });
  expect((await client.next('conv')).lines).toHaveLength(4);

  write('DELETE FROM steps WHERE idx >= 2');
  const reset = await client.next('conv');
  expect(reset).toMatchObject({ targetId, reset: true, older: false });
  expect(reset.lines.map(l => l.text)).toEqual(['go', 'keep']);

  const fresh = await connect();
  await fresh.next('snapshot');
  fresh.send({ type: 'subscribe', targetId });
  expect((await fresh.next('conv')).lines).toEqual(reset.lines);
});


test('a failed bridge install never persists statuslineBridge: true and broadcasts it off', async () => {
  vi.spyOn(bridge, 'installBridge').mockRejectedValue(new Error('fixture install failure'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await startHub();
  const client = await connect();
  const snap = await client.next('snapshot');
  client.send({ type: 'settings', settings: { ...snap.settings, statuslineBridge: true, stuckMinutes: 11 } });
  const first = await client.next('settings');
  expect(first.settings).toMatchObject({ statuslineBridge: false, stuckMinutes: 11 });
  const reverted = await client.next('settings');
  expect(reverted.settings).toMatchObject({ statuslineBridge: false, stuckMinutes: 11 });
  expect(client.inbox.filter(m => m.type === 'settings' && m.settings.statuslineBridge)).toEqual([]);
  await hub!.stop();
  await startHub();
  expect((await (await connect()).next('snapshot')).settings).toMatchObject({ statuslineBridge: false, stuckMinutes: 11 });
});

test('statuslineBridge: true is broadcast only after the install succeeded', async () => {
  const install = vi.spyOn(bridge, 'installBridge');
  await startHub();
  const client = await connect();
  const snap = await client.next('snapshot');
  client.send({ type: 'settings', settings: { ...snap.settings, statuslineBridge: true } });
  expect((await client.next('settings')).settings.statuslineBridge).toBe(false);
  const on = await client.next('settings');
  expect(on.settings.statuslineBridge).toBe(true);
  expect(install).toHaveBeenCalledTimes(1);
  expect(await readFile(paths(home).statuslinePs1)).not.toEqual(original);
  await hub!.stop();
  await startHub();
  expect((await (await connect()).next('snapshot')).settings.statuslineBridge).toBe(true);
});

test('a failed uninstall keeps ownership so stop restores the statusline', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await startHub();
  const client = await connect();
  const snap = await client.next('snapshot');
  client.send({ type: 'settings', settings: { ...snap.settings, statuslineBridge: true } });
  await vi.waitFor(async () => expect(await readFile(paths(home).statuslinePs1)).not.toEqual(original));
  const uninstall = vi.spyOn(bridge, 'uninstallBridge').mockRejectedValueOnce(new Error('fixture locked file'));
  client.send({ type: 'settings', settings: { ...snap.settings, statuslineBridge: false } });
  await vi.waitFor(() => expect(uninstall).toHaveBeenCalledTimes(1));
  await delay(20);
  expect(await readFile(paths(home).statuslinePs1)).not.toEqual(original);
  await hub!.stop();
  expect(uninstall).toHaveBeenCalledTimes(2);
  expect(await readFile(paths(home).statuslinePs1)).toEqual(original);
});

test('older requestIds must be safe integers', async () => {
  const transcript = join(paths(home).claudeProjects, 'demo', 'main', 'subagents', 'agent-worker.jsonl');
  await put(transcript, row('one') + row('two'));
  await put(transcript.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ agentType: 'coder', description: 'fixture' }));
  await startHub();
  const client = await connect();
  await client.next('snapshot');
  for (const requestId of [Number.NaN, Infinity, 1.5, 2 ** 60]) {
    client.send({ type: 'older', targetId, beforeSeq: 10, requestId } as ClientMsg);
    const reply = await client.next('conv');
    expect(reply.requestId).toBeUndefined();
  }
});

test('clients are closed when rejected during stop, when send fails and on stop', async () => {
  await startHub();
  const kept = memoryClient();
  hub!.attach(kept.client);
  const broken = memoryClient();
  broken.client.send = () => { throw new Error('fixture send failure'); };
  hub!.attach(broken.client);
  expect(broken.state.closed).toBe(1);
  expect(hub!.clientCount()).toBe(1);
  await hub!.stop();
  expect(kept.state.closed).toBe(1);
  const late = memoryClient();
  hub!.attach(late.client);
  expect(late.state.closed).toBe(1);
  expect(hub!.clientCount()).toBe(0);
});

test('start aborted by its signal rejects and stop still completes', async () => {
  const abort = new AbortController();
  const created = new CoreHub({ home, dataDir });
  hub = created;
  abort.abort();
  await expect(created.start(abort.signal)).rejects.toThrow();
  await expect(created.stop()).resolves.toBeUndefined();
});

test('an install that finds a foreign owner is not reported as enabled', async () => {
  vi.spyOn(bridge, 'installBridge').mockResolvedValue({ installed: false, owner: false });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await startHub();
  const client = await connect();
  const snap = await client.next('snapshot');
  client.send({ type: 'settings', settings: { ...snap.settings, statuslineBridge: true } });
  await client.next('settings');
  expect((await client.next('settings')).settings.statuslineBridge).toBe(false);
  expect(client.inbox.filter(m => m.type === 'settings' && m.settings.statuslineBridge)).toEqual([]);
});

// ---- controlled sessions (phase 2 Task 5) ----

const fakeClaude = join(__dirname, 'helpers', 'fakeClaude.mjs');
const fixture = (name: string) => join(__dirname, 'fixtures', 'claude-stream', name);
type Conn = Awaited<ReturnType<typeof connect>>;

test('hub replies to ctlModelList; disabled provider is unsupported; missing binary without cache is cli-not-found', async () => {
  vi.spyOn(binaries, 'resolveAgyBinary').mockReturnValue(null);
  vi.spyOn(binaries, 'resolveCodexBinary').mockReturnValue(null);
  const cached = [{ value: 'cached-codex', label: 'Cached Codex' }];
  const db = openAppDb(dataDir);
  try {
    db.setSetting('models.cache', JSON.stringify({ codex: { models: cached, at: 11 } }));
  } finally {
    db.close();
  }
  await startClaudeHub('initialize-only.ndjson');
  const client = await connect();
  const { settings } = await client.next('snapshot');

  client.send({ type: 'ctlModelList', requestId: 1, provider: 'claude' });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 1, ok: true, modelSource: 'live',
    modelsAt: expect.any(Number), models: [{ value: 'test-claude', label: 'Test Claude', efforts: ['low', 'high'], isDefault: true }] });
  client.send({ type: 'ctlModelList', requestId: 2, provider: 'agy', refresh: true });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 2, ok: false, error: 'cli-not-found', detail: 'agy' });
  client.send({ type: 'ctlModelList', requestId: 3, provider: 'codex', refresh: true });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 3, ok: true, modelSource: 'cache', modelsAt: 11, models: cached });

  client.send({ type: 'settings', settings: { ...settings, enabledProviders: { ...settings.enabledProviders, claude: false } } });
  await client.next('settings');
  client.send({ type: 'ctlModelList', requestId: 4, provider: 'claude' });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 4, ok: false, error: 'unsupported' });
  client.push({ type: 'ctlModelList', requestId: 5, provider: 'claude', refresh: 'yes' });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 5, ok: false, error: 'invalid-input' });
});

test('hub treats a stale resolved binary that fails to spawn as missing unless it has cached models', async () => {
  const missing = join(home, 'missing-claude.exe');
  vi.spyOn(binaries, 'resolveClaudeBinary').mockReturnValue(missing);
  const running = await startHub();
  const client = await connect();
  await client.next('snapshot');
  client.send({ type: 'ctlModelList', requestId: 1, provider: 'claude' });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 1, ok: false, error: 'cli-not-found', detail: 'claude' });

  const models = [{ value: 'saved', label: 'Saved' }];
  running['db']!.setSetting('models.cache', JSON.stringify({ claude: { models, at: 42 } }));
  client.send({ type: 'ctlModelList', requestId: 2, provider: 'claude', refresh: true });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 2, ok: true, models, modelSource: 'cache', modelsAt: 42 });
});

test('hub discards live results for the old binary when the configured path changes', async () => {
  const firstBinary = join(home, 'first-claude.exe');
  const nextBinary = join(home, 'next-claude.exe');
  const firstModels = [{ value: 'first-model', label: 'First model' }];
  const nextModels = [{ value: 'next-model', label: 'Next model' }];
  let finish!: (models: ModelOption[]) => void;
  const pending = new Promise<ModelOption[]>(resolve => { finish = resolve; });
  vi.spyOn(binaries, 'resolveClaudeBinary').mockImplementation(path => path || firstBinary);
  const probe = vi.spyOn(modelProbe, 'probeModels').mockResolvedValueOnce(firstModels)
    .mockReturnValueOnce(pending).mockResolvedValue(nextModels);
  try {
    await startHub();
    const client = await connect();
    const { settings } = await client.next('snapshot');
    client.send({ type: 'ctlModelList', requestId: 1, provider: 'claude' });
    expect(await client.next('ctlReply')).toMatchObject({ requestId: 1, ok: true, models: firstModels, modelSource: 'live' });

    client.send({ type: 'ctlModelList', requestId: 2, provider: 'claude', refresh: true });
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
    client.send({ type: 'settings', settings: { ...settings, claudePath: nextBinary } });
    await client.next('settings');
    client.send({ type: 'ctlModelList', requestId: 3, provider: 'claude' });
    await Promise.resolve();
    expect(probe).toHaveBeenCalledTimes(2);
    finish(firstModels);
    const replies = [await client.next('ctlReply'), await client.next('ctlReply')];
    expect(replies).toEqual(expect.arrayContaining([2, 3].map(requestId => expect.objectContaining({
      requestId, ok: true, models: nextModels, modelSource: 'live',
    }))));
    expect(probe).toHaveBeenCalledTimes(3);
    expect(probe).toHaveBeenLastCalledWith('claude', { command: nextBinary, prefixArgs: [] }, expect.any(AbortSignal));
  } finally {
    finish(firstModels);
  }
});

async function startClaudeHub(fixtureName: string) {
  const created = new CoreHub({ home, dataDir, claudeCommand: [process.execPath, fakeClaude, '--fixture', fixture(fixtureName)] });
  hub = created;
  await created.start();
  return created;
}
async function waitCtl(client: Conn, pred: (s: ControlledSession) => boolean, timeout = 5000) {
  let found: ControlledSession | undefined;
  await vi.waitFor(() => {
    found = client.inbox.filter(m => m.type === 'ctl').map(m => (m as Extract<ServerMsg, { type: 'ctl' }>).session).find(pred);
    expect(found).toBeDefined();
  }, { timeout, interval: 10 });
  return found!;
}
async function createSession(client: Conn, requestId = 1) {
  client.send({ type: 'ctlCreate', requestId, provider: 'claude', cwd: home, model: null, effort: null, permissionMode: 'ask' });
  const reply = await client.next('ctlReply', 5000);
  expect(reply).toMatchObject({ requestId, ok: true });
  return reply.sessionId!;
}

test('publishes orchestration availability and falls back when the MCP listener cannot bind', async () => {
  await startClaudeHub('new-session.ndjson');
  const client = await connect();
  const id = await createSession(client);
  expect(await waitCtl(client, s => s.id === id && s.status === 'starting')).toMatchObject({ orchestration: 'checking' });
  expect(await waitCtl(client, s => s.id === id && s.status === 'idle')).toMatchObject({ orchestration: 'available' });
  await hub!.stop();

  const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(mcpServer, 'startSessionMcpServer').mockRejectedValueOnce(new Error('bind failed /private folder fixture-secret'));
  await startClaudeHub('new-session.ndjson');
  expect(log.mock.calls).toEqual([['Dashboard MCP listener could not bind.']]);
  log.mockRestore();
  const fallback = await connect();
  const fallbackId = await createSession(fallback);
  expect(await waitCtl(fallback, s => s.id === fallbackId && s.status === 'idle')).toMatchObject({ orchestration: 'local-server-unavailable' });
});

function observeMcpLeases() {
  const leases: mcpServer.McpLease[] = [];
  const start = mcpServer.startSessionMcpServer;
  vi.spyOn(mcpServer, 'startSessionMcpServer').mockImplementation(async register => {
    const server = await start(register);
    return { ...server, issue(parentId, generation) {
      const lease = server.issue(parentId, generation);
      leases.push(lease);
      return lease;
    } };
  });
  return leases;
}

test('agy session/load retires the Dashboard lease and keeps the session usable', async () => {
  const id = await seedSession(1, 'agy');
  const leases = observeMcpLeases();
  const helper = join(__dirname, 'helpers', 'fakeJsonRpc.mjs');
  const fixture = join(__dirname, 'fixtures', 'agy-acp', 'session-mcp-load.ndjson');
  hub = new CoreHub({ home, dataDir, agyCommand: [process.execPath, helper, '--fixture', fixture] });
  await hub.start();
  const client = await connect();
  await client.next('snapshot');
  client.send({ type: 'ctlSend', requestId: 1, sessionId: id, text: 'Follow up' });
  expect(await client.next('ctlReply')).toMatchObject({ ok: true });
  await waitCtl(client, s => s.id === id && s.orchestration === 'unsupported-cli' && s.status === 'idle' && s.live);
  expect(leases[0].signal.aborted).toBe(true);
});

test('ctlRoleSpawn validates input and publishes its reservation and approval on reconnect', async () => {
  await startClaudeHub('new-session.ndjson');
  const client = await connect();
  const { settings } = await client.next('snapshot');
  const sessionId = await createSession(client);
  client.send({ type: 'settings', settings: { ...settings, spawnApprovalMode: 'always' } });
  await client.next('settings');
  client.send({ type: 'ctlRoleSpawn', requestId: 2, sessionId, role: 'reviewer', task: ' ' });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 2, ok: false, error: 'invalid-input' });
  client.send({ type: 'ctlRoleSpawn', requestId: 3, sessionId, role: 'absent', task: 'Plan work' });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 3, ok: false, error: 'unknown-role' });
  client.send({ type: 'ctlRoleSpawn', requestId: 4, sessionId, role: 'REVIEWER', task: 'Review work' });
  const reply = await client.next('ctlReply');
  expect(reply).toMatchObject({ requestId: 4, ok: true, agentId: expect.any(String) });
  const reserved = await client.next('agentRun');
  expect(reserved.agent).toMatchObject({ id: reply.agentId, parentId: sessionId, state: 'pending-approval' });
  const snapshot = await (await connect()).next('snapshot');
  expect(snapshot.agentRuns).toEqual([reserved.agent]);
  const card = snapshot.controlled.find(session => session.id === sessionId)?.pending[0];
  expect(card).toMatchObject({ kind: 'spawn', spawn: { agentId: reply.agentId } });
  client.send({ type: 'ctlApprove', requestId: 5, sessionId, approvalId: card!.id, answer: { decision: 'deny' } });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 5, ok: true });
  expect(await client.next('agentRun')).toMatchObject({ agent: { id: reply.agentId, state: 'cancelled', error: 'approval-denied' } });
  client.send({ type: 'settings', settings: { ...settings, enabledProviders: { ...settings.enabledProviders, claude: false } } });
  await client.next('settings');
  client.send({ type: 'ctlRoleSpawn', requestId: 6, sessionId, role: 'reviewer', task: 'Review work' });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 6, ok: false, error: 'cli-not-found', spawnError: 'provider-disabled' });
});

test('ctlHandoff replies before completion and broadcasts the published target using Claude transcript fallback', async () => {
  let finishDiff!: (text: string | null) => void;
  vi.spyOn(handoffSummary, 'readWorkspaceDiffSummary').mockReturnValue(new Promise(resolve => { finishDiff = resolve; }));
  const helper = join(__dirname, 'helpers', 'fakeJsonRpc.mjs');
  const codexFixture = join(__dirname, 'fixtures', 'codex-app-server', 'new-thread.ndjson');
  hub = new CoreHub({ home, dataDir, claudeCommand: [process.execPath, fakeClaude, '--fixture', fixture('new-session.ndjson')],
    codexCommand: [process.execPath, helper, '--fixture', codexFixture] });
  await hub.start();
  const client = await connect();
  await client.next('snapshot');
  const id = await createSession(client);
  const source = await waitCtl(client, s => s.id === id && s.status === 'idle');
  client.push({ type: 'ctlHandoff', sessionId: id, provider: 'invalid', requestId: 2 });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 2, ok: false, error: 'invalid-input' });
  client.send({ type: 'ctlHandoff', sessionId: id, provider: 'codex', requestId: 3 });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 3, ok: true });
  expect(await waitCtl(client, s => s.id === id && s.handoffPending)).toBeDefined();
  expect(client.inbox.some(msg => msg.type === 'handoffDone')).toBe(false);
  client.send({ type: 'ctlHandoff', sessionId: id, provider: 'codex', requestId: 4 });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 4, ok: false, error: 'busy' });
  const other = await connect();
  expect((await other.next('snapshot')).controlled).toEqual([expect.objectContaining({ id, handoffPending: true })]);
  finishDiff(null);
  const done = await client.next('handoffDone', 5000);
  expect(done).toMatchObject({ requestId: 3, sourceSessionId: id, targetSessionId: expect.any(String), error: null });
  await vi.waitFor(() => expect(other.inbox).toContainEqual(done));
  const targetPublished = other.inbox.findIndex(msg => msg.type === 'ctl' && msg.session.id === done.targetSessionId);
  expect(targetPublished).toBeGreaterThanOrEqual(0);
  expect(targetPublished).toBeLessThan(other.inbox.findIndex(msg => msg.type === 'handoffDone'));
  expect(await waitCtl(other, s => s.id === done.targetSessionId)).toMatchObject({ workspaceId: source.workspaceId, handoffSourceSessionId: id });
  expect(await waitCtl(other, s => s.id === id && !s.handoffPending)).toMatchObject({ endedAt: null, live: true });
  const manager = (hub as unknown as { manager: SessionManager }).manager;
  expect(manager.page(id, null).items).toEqual([]);
  expect(manager.page(done.targetSessionId!, null).items[0]).toMatchObject({
    kind: 'user', text: 'No recent conversation was recorded.',
  });
});

test('ctlHandoff acknowledges acceptance before reentrant cancellation can report completion', async () => {
  vi.spyOn(binaries, 'resolveCodexBinary').mockReturnValue(process.execPath);
  await startClaudeHub('new-session.ndjson');
  const client = await connect();
  const id = await createSession(client);
  const send = client.client.send;
  vi.spyOn(client.client, 'send').mockImplementation(message => {
    send(message);
    if (message.type === 'ctl' && message.session.id === id && message.session.handoffPending) {
      client.send({ type: 'ctlEnd', sessionId: id });
    }
  });
  client.send({ type: 'ctlHandoff', sessionId: id, provider: 'codex', requestId: 17 });
  await vi.waitFor(() => expect(client.inbox.some(message => message.type === 'ctlReply' && message.requestId === 17)).toBe(true));
  const replies = client.inbox.filter(message => message.type === 'ctlReply' || message.type === 'handoffDone');
  expect(replies).toEqual([
    { type: 'ctlReply', requestId: 17, ok: true, sessionId: id },
    { type: 'handoffDone', requestId: 17, sourceSessionId: id, targetSessionId: null, error: 'ended' },
  ]);
});

test('a failure in an accepted hand-off listener cannot turn acceptance into a refusal', async () => {
  hub = new CoreHub({ home, dataDir, claudeCommand: [process.execPath, fakeClaude, '--fixture', fixture('new-session.ndjson')],
    codexCommand: [process.execPath, join(__dirname, 'helpers', 'fakeJsonRpc.mjs'), '--fixture',
      join(__dirname, 'fixtures', 'codex-app-server', 'new-thread.ndjson')] });
  await hub.start();
  const client = await connect();
  const id = await createSession(client);
  const manager = (hub as unknown as { manager: SessionManager }).manager;
  const options = (manager as unknown as { opts: { publish: (session: ControlledSession) => void } }).opts;
  const publish = options.publish;
  vi.spyOn(options, 'publish').mockImplementation(session => {
    if (session.id === id && session.handoffPending) throw new Error('publish listener failed');
    publish(session);
  });
  const warn = console.warn;
  vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    if (String(args[0]).startsWith('[sessions] publish listener threw:')) throw new Error('logging listener failed');
    warn(...args);
  });
  client.send({ type: 'ctlHandoff', sessionId: id, provider: 'codex', requestId: 18 });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 18, ok: true, sessionId: id });
  const done = await client.next('handoffDone', 5000);
  expect(done).toMatchObject({ requestId: 18, sourceSessionId: id });
});

test('stop closes a manager constructed by an overlapping start', async () => {
  hub = new CoreHub({ home, dataDir });
  const load = vi.spyOn(SessionManager.prototype, 'load');
  const close = vi.spyOn(SessionManager.prototype, 'closeAll');
  let stop: Promise<void> | undefined;
  const create = workspaceRepos.createWorkspaceRepo;
  vi.spyOn(workspaceRepos, 'createWorkspaceRepo').mockImplementationOnce(db => {
    stop = hub!.stop();
    return create(db);
  });
  const start = hub.start();
  await expect(start).rejects.toThrow();
  await expect(stop).resolves.toBeUndefined();
  expect(load).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
});

test('a hand-off whose target CLI cannot be found names the target provider', async () => {
  vi.spyOn(binaries, 'resolveCodexBinary').mockReturnValue(null);
  await startClaudeHub('new-session.ndjson');
  const client = await connect();
  const id = await createSession(client);
  client.send({ type: 'ctlHandoff', sessionId: id, provider: 'codex', requestId: 2 });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 2, ok: false, error: 'cli-not-found', detail: 'codex' });
});

test('workspace commands validate and broadcast', async () => {
  await startClaudeHub('approval-allow.ndjson');
  const client = await connect();
  const other = await connect();
  await client.next('snapshot');
  await other.next('snapshot');
  let requestId = 0;
  async function request(message: object) {
    client.push({ ...message, requestId: ++requestId });
    const reply = await client.next('ctlReply');
    expect(reply.requestId).toBe(requestId);
    return reply;
  }

  const badAdd = await request({ type: 'ctlWorkspaceAdd', path: join(home, 'missing') });
  expect(badAdd.error).toBe('invalid-cwd');
  const added = await request({ type: 'ctlWorkspaceAdd', path: home });
  expect(added).toMatchObject({ ok: true, workspaceId: expect.any(String) });
  const workspaceId = added.workspaceId!;
  const malformedRename = await request({ type: 'ctlWorkspaceRename', workspaceId, name: '   ' });
  expect(malformedRename.error).toBe('invalid-input');
  expect(await request({ type: 'ctlWorkspaceRename', workspaceId, name: '  Renamed  ' }))
    .toMatchObject({ ok: true, workspaceId });
  await other.next('workspaces'); // add
  const [renamed] = (await other.next('workspaces')).workspaces;
  expect(renamed).toMatchObject({ id: workspaceId, name: 'Renamed', archived: false });
  const otherSnapshot = await (await connect()).next('snapshot');
  expect(otherSnapshot.workspaces).toContainEqual(renamed);

  expect(await request({ type: 'ctlWorkspaceArchive', workspaceId: 'missing' }))
    .toMatchObject({ ok: false, error: 'unknown-workspace' });
  const archive = () => request({ type: 'ctlWorkspaceArchive', workspaceId });
  expect(await archive()).toMatchObject({ ok: true, workspaceId });
  const archived = { ...renamed, archived: true };
  expect(await request({ type: 'ctlWorkspaceList' })).toMatchObject({ ok: true, workspaces: [archived] });
  expect(await request({ type: 'ctlWorkspaceRecent' })).toMatchObject({ ok: true, recentFolders: [archived] });
  expect(await request({ type: 'ctlWorkspaceAdd', path: home })).toMatchObject({ ok: true, workspaceId });
  expect(await request({ type: 'ctlWorkspaceList' }))
    .toMatchObject({ workspaces: [expect.objectContaining({ id: workspaceId, name: 'Renamed', archived: false })] });
  const sessionId = await createSession(client, ++requestId);
  const archivingOpen = await archive();
  expect(archivingOpen.error).toBe('busy');
  expect(await waitCtl(client, s => s.id === sessionId)).toMatchObject({ workspaceId });
});

test('publishes cached worktree availability for plain, bare, unborn and committed checkouts', async () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=', ...args], {
    cwd, timeout: 5000, windowsHide: true,
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key))),
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, 'no-config'), GIT_TERMINAL_PROMPT: '0' },
  });
  const plain = join(home, 'plain');
  const bare = join(home, 'bare');
  const unborn = join(home, 'unborn');
  const checkout = join(home, 'checkout');
  for (const folder of [plain, bare, unborn, checkout]) await mkdir(folder);
  git(bare, 'init', '--bare', '--initial-branch=main');
  git(unborn, 'init', '--initial-branch=main');
  git(checkout, 'init', '--initial-branch=main');
  const commit = (cwd: string) => git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'Base');
  commit(checkout);

  await startHub();
  const client = await connect();
  await client.next('snapshot');
  const expected: Pick<Workspace, 'id' | 'path' | 'worktreeAvailable'>[] = [];
  let requestId = 0;
  for (const [path, worktreeAvailable] of [[plain, false], [bare, false], [unborn, false], [checkout, true]] as const) {
    client.send({ type: 'ctlWorkspaceAdd', requestId: ++requestId, path });
    const added = await client.next('ctlReply');
    expect(added.ok).toBe(true);
    expected.push({ id: added.workspaceId!, path, worktreeAvailable });
  }
  const [initial] = (await client.next('workspaces')).workspaces;
  expect(initial.worktreeAvailable).toBeUndefined();
  const lastWorkspaces = () => client.inbox.findLast(message => message.type === 'workspaces')?.workspaces;
  await vi.waitFor(() => {
    expect(lastWorkspaces()).toEqual(expect.arrayContaining(expected.map(workspace => expect.objectContaining(workspace))));
  });

  client.send({ type: 'ctlWorkspaceList', requestId: ++requestId });
  expect((await client.next('ctlReply')).workspaces).toEqual(expect.arrayContaining(expected.map(workspace => expect.objectContaining(workspace))));
}, 10_000);

test('queues at most two worktree probes and publishes one update for a burst of results', async () => {
  const started = await startHub();
  const pending: ((available: boolean) => void)[] = [];
  const available = vi.spyOn(started['manager']!['worktrees']!, 'available').mockImplementation(() =>
    new Promise(resolve => pending.push(resolve)));
  const client = await connect();
  await client.next('snapshot');
  const folders = ['one', 'two', 'three', 'four', 'five'].map(name => join(home, name));
  await Promise.all(folders.map(folder => mkdir(folder)));
  for (const [index, path] of folders.entries()) client.send({ type: 'ctlWorkspaceAdd', requestId: index, path });
  const lastMutation = client.inbox.findLast(message => message.type === 'workspaces');
  const workspaceId = lastMutation?.workspaces.find(workspace => workspace.path === folders[0])?.id;
  expect(workspaceId).toBeDefined();
  client.inbox.length = 0;
  await (await connect()).next('snapshot');
  expect(available).toHaveBeenCalledTimes(2);

  pending.shift()!(false);
  await vi.waitFor(() => expect(available).toHaveBeenCalledTimes(3), { interval: 1 });
  pending.shift()!(true);
  await vi.waitFor(() => expect(available).toHaveBeenCalledTimes(4), { interval: 1 });
  pending.shift()!(true);
  await vi.waitFor(() => expect(available).toHaveBeenCalledTimes(5), { interval: 1 });
  for (const finish of pending) finish(true);
  const update = await client.next('workspaces');
  expect(update.workspaces).toHaveLength(folders.length);
  expect(update.workspaces).toEqual(expect.arrayContaining(folders.map((path, index) =>
    expect.objectContaining({ path, worktreeAvailable: index !== 0 }))));
  client.send({ type: 'refreshWorktreeAvailability', workspaceId: workspaceId! });
  await (await connect()).next('snapshot');
  expect(available).toHaveBeenCalledTimes(5);
  expect(client.inbox.filter(message => message.type === 'workspaces')).toEqual([]);
});

test('a workspace mutation succeeds when publication fails after commit', async () => {
  const started = await startHub();
  const client = await connect();
  const other = await connect();
  await client.next('snapshot');
  await other.next('snapshot');
  const list = vi.spyOn(started['workspaces']!, 'list').mockImplementationOnce(() => {
    throw new Error('workspace listing failed');
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});

  client.send({ type: 'ctlWorkspaceAdd', requestId: 1, path: home });
  const added = await client.next('ctlReply');
  expect(added).toMatchObject({ requestId: 1, ok: true, workspaceId: expect.any(String) });
  expect(list).toHaveBeenCalled();
  expect(other.inbox.some(message => message.type === 'workspaces')).toBe(false);

  client.send({ type: 'ctlWorkspaceList', requestId: 2 });
  expect(await client.next('ctlReply')).toMatchObject({
    requestId: 2, ok: true, workspaces: [expect.objectContaining({ id: added.workspaceId, path: home })],
  });
});

test('workspace rename bounds the raw name before trimming it', async () => {
  await startHub();
  const client = await connect();
  await client.next('snapshot');
  client.send({ type: 'ctlWorkspaceAdd', requestId: 1, path: home });
  const { workspaceId } = await client.next('ctlReply');

  client.send({ type: 'ctlWorkspaceRename', requestId: 2, workspaceId: workspaceId!, name: ' '.repeat(1024) + 'x' });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 2, ok: false, error: 'invalid-input' });

  const name = 'x'.repeat(120);
  client.send({ type: 'ctlWorkspaceRename', requestId: 3, workspaceId: workspaceId!, name: ' '.repeat(904) + name });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 3, ok: true, workspaceId });
  client.send({ type: 'ctlWorkspaceList', requestId: 4 });
  expect(await client.next('ctlReply')).toMatchObject({
    requestId: 4, ok: true, workspaces: [expect.objectContaining({ id: workspaceId, name })],
  });
});

test('control request IDs must be non-negative safe integers', async () => {
  await startHub();
  const client = await connect();
  await client.next('snapshot');
  for (const requestId of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '1']) {
    client.push({ type: 'ctlWorkspaceAdd', requestId, path: home });
  }
  expect(client.inbox.filter(message => message.type === 'ctlReply' || message.type === 'workspaces')).toEqual([]);

  for (const requestId of [0, Number.MAX_SAFE_INTEGER]) {
    client.push({ type: 'ctlWorkspaceAdd', requestId });
    expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId, ok: false, error: 'invalid-input' });
    client.send({ type: 'ctlWorkspaceList', requestId });
    expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId, ok: true, workspaces: [] });
  }

  client.push({ type: 'ctlUnknown', requestId: 7 });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 7, ok: false, error: 'invalid-input' });
});

test('reader pages only echo non-negative safe-integer request IDs', async () => {
  await startHub();
  const client = await connect();
  await client.next('snapshot');

  client.send({ type: 'older', targetId, beforeSeq: 5, requestId: -1 });
  expect((await client.next('conv')).requestId).toBeUndefined();
  client.send({ type: 'older', targetId, beforeSeq: 5, requestId: 0 });
  expect((await client.next('conv')).requestId).toBe(0);
});

test('ctlCreate attaches and lists a recent folder before ctl publication', async () => {
  await startClaudeHub('approval-allow.ndjson');
  const client = await connect();
  await client.next('snapshot');
  const id = await createSession(client);
  const ctl = await waitCtl(client, s => s.id === id);
  const workspaceUpdate = client.inbox.findIndex(m => m.type === 'workspaces');
  const sessionUpdate = client.inbox.findIndex(m => m.type === 'ctl');
  expect(workspaceUpdate).toBeGreaterThanOrEqual(0);
  expect(workspaceUpdate).toBeLessThan(sessionUpdate);
  const [workspace] = (await client.next('workspaces')).workspaces;
  expect(ctl.workspaceId).toBe(workspace.id);
  client.push({ type: 'ctlWorkspaceRecent', requestId: 2 });
  const { recentFolders } = await client.next('ctlReply');
  expect(recentFolders![0].id).toBe(workspace.id);
});

test('snapshot includes controlled sessions with pending approvals', async () => {
  await startClaudeHub('approval-allow.ndjson');
  const client = await connect();
  expect((await client.next('snapshot')).controlled).toEqual([]);
  const id = await createSession(client);
  await waitCtl(client, s => s.id === id && s.status === 'idle');
  client.send({ type: 'ctlSend', sessionId: id, text: 'Create a file hello.txt containing hi. Use the Write tool.' });
  const waiting = await waitCtl(client, s => s.id === id && s.status === 'waiting');
  expect(waiting.pending).toEqual([expect.objectContaining({ tool: 'Write', kind: 'tool', sessionId: id })]);
  // a renderer reload: a fresh client gets the pending approval in its snapshot and can answer it
  client.close();
  const reloaded = await connect();
  const snap = await reloaded.next('snapshot');
  expect(snap.controlled).toEqual([expect.objectContaining({ id, status: 'waiting', live: true, pending: waiting.pending })]);
  reloaded.send({ type: 'chatSubscribe', sessionId: id });
  expect((await reloaded.next('chat')).items.map(i => i.kind)).toContain('user');
  reloaded.send({ type: 'ctlApprove', sessionId: id, approvalId: waiting.pending[0].id, answer: { decision: 'allow' } });
  await waitCtl(reloaded, s => s.id === id && s.status === 'idle' && s.pending.length === 0);
  await vi.waitFor(() => {
    const appended = reloaded.inbox.filter(m => m.type === 'chat' && !m.reset).flatMap(m => (m as Extract<ServerMsg, { type: 'chat' }>).items);
    expect(appended.map(i => i.kind)).toEqual(expect.arrayContaining(['approval', 'toolResult', 'assistant', 'turn']));
  });
  // the fake CLI answers with the requested session id: no spurious fork
  const all = reloaded.inbox.filter(m => m.type === 'chat').flatMap(m => (m as Extract<ServerMsg, { type: 'chat' }>).items);
  expect(all.filter(i => i.kind === 'notice' && i.code === 'forked')).toEqual([]);
  expect((await waitCtl(reloaded, s => s.id === id)).nativeId).toBe(id);
});

test('ctlCreate replies cli-not-found when the binary cannot be resolved and the hub keeps serving', async () => {
  await startHub();
  const client = await connect();
  const snap = await client.next('snapshot');
  const missing = process.platform === 'win32' ? join(home, 'missing', 'claude.exe') : join(home, 'missing', 'claude');
  client.send({ type: 'settings', settings: { ...snap.settings, claudePath: missing } });
  expect((await client.next('settings')).settings.claudePath).toBe(missing);
  client.send({ type: 'ctlCreate', requestId: 4, provider: 'claude', cwd: home, model: null, effort: null, permissionMode: 'ask' });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 4, ok: false, error: 'cli-not-found', detail: 'claude' });
  client.send({ type: 'ctlCreate', requestId: 5, provider: 'claude', cwd: join(home, 'nope'), model: null, effort: null, permissionMode: 'ask' });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 5, ok: false, error: 'invalid-cwd' });
  expect((await (await connect()).next('snapshot')).controlled).toEqual([]);
});

async function seedSession(count: number, provider: 'claude' | 'agy' = 'claude') {
  const db = openAppDb(dataDir);
  const repo = createSessionRepo(db);
  const id = '00000000-0000-4000-8000-0000000000aa';
  repo.insert({ id, provider, nativeId: id, cwd: home, model: null, effort: null, permissionMode: 'ask',
    parentId: null, title: 'seeded', createdAt: 1, updatedAt: 1, endedAt: null,
    workspaceId: null, handoffSourceSessionId: null });
  for (let seq = 0; seq < count; seq++) repo.appendItem(id, { seq, ts: seq, kind: 'user', text: `m${seq}` });
  db.close();
  return id;
}

test('chatSubscribe returns the latest page', async () => {
  const id = await seedSession(450);
  await startHub();
  const client = await connect();
  const snap = await client.next('snapshot');
  expect(snap.controlled).toEqual([expect.objectContaining({ id, status: 'idle', live: false, title: 'seeded' })]);
  client.send({ type: 'chatSubscribe', sessionId: id });
  const page = await client.next('chat');
  expect(page).toMatchObject({ sessionId: id, reset: true, older: false, hasMore: true });
  expect(page.items.map(i => i.seq)).toEqual(Array.from({ length: 200 }, (_, i) => 250 + i));
  // unknown sessions are ignored
  client.send({ type: 'chatSubscribe', sessionId: 'nope' });
  await delay(30);
  expect(client.inbox.filter(m => m.type === 'chat')).toEqual([]);
});

test('workspace history rejects archived workspaces', async () => {
  await startHub();
  const client = await connect();
  await client.next('snapshot');
  client.send({ type: 'ctlWorkspaceAdd', path: home, requestId: 1 });
  const added = await client.next('ctlReply');
  expect(added).toMatchObject({ ok: true, workspaceId: expect.any(String) });
  const workspaceId = added.workspaceId!;
  client.send({ type: 'ctlWorkspaceArchive', workspaceId, requestId: 2 });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 2, ok: true });

  client.send({ type: 'ctlWorkspaceHistory', workspaceId, query: '', requestId: 3 });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 3, ok: false, error: 'unknown-workspace' });
});

test('reopen after hub restart checks membership', async () => {
  const id = await seedSession(3);
  const db = openAppDb(dataDir);
  const workspaceRepo = createWorkspaceRepo(db);
  const workspaceId = workspaceRepo.attachSession(id, existingWorkspacePath(home)!, 1);
  const otherWorkspaceId = workspaceRepo.upsert(existingWorkspacePath(dataDir)!, 1).id;
  createSessionRepo(db).insert({
    id: 'no-native-id', provider: 'claude', nativeId: '', cwd: home, model: null, effort: null,
    permissionMode: 'ask', parentId: null, title: 'no native id', createdAt: 1, updatedAt: 1,
    endedAt: 1, workspaceId, handoffSourceSessionId: null,
  });
  db.close();

  const running = await startHub();
  const first = await connect();
  await first.next('snapshot');
  first.send({ type: 'ctlEnd', sessionId: id, requestId: 1 });
  expect(await first.next('ctlReply')).toMatchObject({ requestId: 1, ok: true });
  first.close();
  await running.stop();

  const reactivatedAt = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(reactivatedAt);
  await startHub();
  const client = await connect();
  expect((await client.next('snapshot')).controlled).toEqual([]);
  client.push({ type: 'ctlWorkspaceHistory', workspaceId, query: 'm0', requestId: 2 });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 2, ok: true, workspaceId, history: [
    { sessionId: id, provider: 'claude', title: 'seeded', firstUserText: 'm0', endedAt: expect.any(Number), canResume: true },
  ] });
  client.push({ type: 'ctlWorkspaceHistory', workspaceId, query: 'x'.repeat(257), requestId: 3 });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 3, error: 'invalid-input' });
  client.push({ type: 'ctlHistoryResume', workspaceId: otherWorkspaceId, sessionId: id, requestId: 4 });
  const wrong = await client.next('ctlReply');
  expect(wrong.error).toBe('unknown-session');
  client.push({ type: 'ctlHistoryResume', workspaceId, sessionId: 'no-native-id', requestId: 5 });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 5, error: 'unsupported' });
  client.send({ type: 'ctlWorkspaceArchive', workspaceId, requestId: 6 });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 6, ok: true });
  await client.next('workspaces');
  client.push({ type: 'ctlHistoryResume', workspaceId, sessionId: id, requestId: 7 });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 7, error: 'unknown-workspace' });
  client.send({ type: 'ctlWorkspaceAdd', path: home, requestId: 8 });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 8, ok: true, workspaceId });
  const reactivated = (await client.next('workspaces')).workspaces.find(w => w.id === workspaceId)!;

  clock.mockReturnValue(reactivatedAt + 1000);
  client.push({ type: 'ctlHistoryResume', workspaceId, sessionId: id, requestId: 9 });
  const reopened = await client.next('ctlReply');
  expect(reopened.sessionId).toBe(id);
  const opened = await waitCtl(client, s => s.id === id);
  expect(opened.live).toBe(false);
  expect(opened).toMatchObject({ status: 'idle', workspaceId, endedAt: null, nativeId: id });
  const touched = (await client.next('workspaces')).workspaces.find(w => w.id === workspaceId)!;
  expect(touched.lastUsedAt).toBeGreaterThan(reactivated.lastUsedAt);
  client.send({ type: 'chatSubscribe', sessionId: id });
  expect((await client.next('chat')).items.map(item => item.seq)).toEqual([0, 1, 2]);
});

test('history reopen reports success if activation fails after the database commits', async () => {
  const id = await seedSession(1);
  const db = openAppDb(dataDir);
  const workspaceId = createWorkspaceRepo(db).attachSession(id, existingWorkspacePath(home)!, 1);
  createSessionRepo(db).update(id, { endedAt: 2 });
  db.close();
  await startHub();
  const client = await connect();
  await client.next('snapshot');
  const logger = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(SessionManager.prototype as unknown as { publish: () => void }, 'publish').mockImplementationOnce(() => {
    throw new Error('fixture activation failure');
  });
  client.send({ type: 'ctlHistoryResume', workspaceId, sessionId: id, requestId: 1 });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 1, ok: true, sessionId: id });
  expect(logger).toHaveBeenCalledWith(expect.stringContaining('fixture activation failure'));
});

test('a history reopen replies with confirmation and running-elsewhere errors on its first send', async () => {
  const id = await seedSession(1);
  const db = openAppDb(dataDir);
  const workspaceId = createWorkspaceRepo(db).attachSession(id, existingWorkspacePath(home)!, 1);
  createSessionRepo(db).update(id, { endedAt: 2 });
  db.close();
  const foreign = vi.spyOn(external, 'hasForeignSessionProcess').mockResolvedValueOnce(null).mockResolvedValueOnce(true);
  await startHub();
  const client = await connect();
  await client.next('snapshot');
  client.send({ type: 'ctlHistoryResume', workspaceId, sessionId: id, requestId: 1 });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 1, ok: true, sessionId: id });
  expect(foreign).not.toHaveBeenCalled();
  client.send({ type: 'ctlSend', sessionId: id, text: 'continue', requestId: 2 });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 2, ok: false, error: 'confirm-required' });
  client.send({ type: 'ctlSend', sessionId: id, text: 'continue', requestId: 3, confirm: true });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 3, ok: false, error: 'busy', detail: 'running-elsewhere' });
});

test('chatOlder pages back', async () => {
  const id = await seedSession(450);
  await startHub();
  const client = await connect();
  await client.next('snapshot');
  client.send({ type: 'chatOlder', sessionId: id, beforeSeq: 250, requestId: 7 });
  const older = await client.next('chat');
  expect(older).toMatchObject({ sessionId: id, reset: false, older: true, hasMore: true, requestId: 7 });
  expect(older.items.map(i => i.seq)).toEqual(Array.from({ length: 200 }, (_, i) => 50 + i));
  client.send({ type: 'chatOlder', sessionId: id, beforeSeq: 50 });
  const first = await client.next('chat');
  expect(first).toMatchObject({ older: true, hasMore: false });
  expect(first.items.map(i => i.seq)).toEqual(Array.from({ length: 50 }, (_, i) => i));
});

test('invalid ctl messages are ignored and the client keeps working', async () => {
  const id = await seedSession(3);
  await startHub();
  const client = await connect();
  await client.next('snapshot');
  for (const msg of [
    // without a safe-integer requestId nobody waits for an answer
    { type: 'ctlCreate' },
    { type: 'ctlCreate', requestId: 1.5, provider: 'claude', cwd: home, model: null, effort: null, permissionMode: 'ask' },
    { type: 'ctlCreate', requestId: 2 ** 60, provider: 'codex', cwd: home, model: null, effort: null, permissionMode: 'ask' },
    { type: 'ctlSend', sessionId: id, text: 5 }, { type: 'ctlSend', sessionId: id, text: '' }, { type: 'ctlSend', text: 'x' },
    { type: 'ctlApprove', sessionId: id, approvalId: 'a', answer: { decision: 'maybe' } },
    { type: 'ctlApprove', sessionId: id, approvalId: 'a', answer: { decision: 'answer', answers: { q: 1 } } },
    { type: 'ctlSet', sessionId: id, model: ' x' }, { type: 'ctlSet', sessionId: id, permissionMode: 'root' },
    { type: 'ctlInterrupt' }, { type: 'ctlEnd', sessionId: 9 }, { type: 'ctlRestart', sessionId: '' },
    { type: 'chatOlder', sessionId: id, beforeSeq: 'x' }, { type: 'chatOlder', sessionId: id, beforeSeq: 1.5 },
    { type: 'chatSubscribe' }, { type: 'ctlSend', sessionId: id, text: 'x', requestId: 'r' },
  ]) {
    expect(() => client.push(msg)).not.toThrow();
  }
  await delay(50);
  expect(client.inbox.filter(m => ['ctl', 'ctlReply', 'chat', 'chatDelta'].includes(m.type))).toEqual([]);
  // valid messages still work, including error replies
  client.send({ type: 'ctlSend', sessionId: 'nope', text: 'x', requestId: 9 });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 9, ok: false, error: 'unknown-session' });
  client.send({ type: 'chatSubscribe', sessionId: id });
  expect((await client.next('chat')).items.map(i => i.seq)).toEqual([0, 1, 2]);
  client.send({ type: 'ctlEnd', sessionId: id, requestId: 10 });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 10, ok: true, sessionId: id });
  expect((await waitCtl(client, s => s.status === 'ended')).id).toBe(id);
});

test('stop() closes live sessions before the db', async () => {
  await startClaudeHub('approval-allow.ndjson');
  const client = await connect();
  await client.next('snapshot');
  const id = await createSession(client);
  await waitCtl(client, s => s.id === id && s.status === 'idle' && s.live);
  const order: string[] = [];
  const closeAll = SessionManager.prototype.closeAll;
  vi.spyOn(SessionManager.prototype, 'closeAll').mockImplementation(async function (this: SessionManager) {
    order.push('closeAll');
    await closeAll.call(this);
    order.push('closeAll done');
  });
  const db = (hub as unknown as { db: AppDb }).db;
  const dbClose = db.close.bind(db);
  vi.spyOn(db, 'close').mockImplementation(() => { order.push('db.close'); dbClose(); });
  await hub!.stop();
  expect(order).toEqual(['closeAll', 'closeAll done', 'db.close']);
  // closeAll does not end the session
  const reopened = openAppDb(dataDir);
  try {
    expect(createSessionRepo(reopened).open().map(r => r.id)).toEqual([id]);
  } finally { reopened.close(); }
});

// ---- review fixes, batch A ----

test('A6: an invalid ctl message with a safe-integer requestId gets invalid-input', async () => {
  const id = await seedSession(1);
  await startHub();
  const client = await connect();
  await client.next('snapshot');
  const bad: object[] = [
    { type: 'ctlCreate', requestId: 1, provider: 'gemini', cwd: home, model: null, effort: null, permissionMode: 'ask' },
    { type: 'ctlCreate', requestId: 2, provider: 'claude', cwd: home, model: '--evil', effort: null, permissionMode: 'ask' },
    { type: 'ctlSend', sessionId: id, text: 'x'.repeat(200_001), requestId: 3 },
    { type: 'ctlApprove', sessionId: id, approvalId: 'a', answer: { decision: 'deny', message: 'y'.repeat(4001) }, requestId: 4 },
    { type: 'ctlSet', sessionId: id, permissionMode: 'root', requestId: 5 },
  ];
  for (const msg of bad) client.push(msg);
  for (const requestId of [1, 2, 3, 4, 5]) {
    expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId, ok: false, error: 'invalid-input' });
  }
  // chat messages answer with chat pages, never with a ctlReply
  client.push({ type: 'chatOlder', sessionId: id, beforeSeq: 'x', requestId: 6 });
  await delay(30);
  expect(client.inbox.filter(m => m.type === 'ctlReply')).toEqual([]);
});

test('A6: a manager call that throws replies ok:false with the error detail and the hub keeps serving', async () => {
  const id = await seedSession(1);
  await startHub();
  const client = await connect();
  await client.next('snapshot');
  const end = vi.spyOn(SessionManager.prototype, 'end').mockImplementationOnce(() => { throw new Error('disk I/O error'); });
  client.send({ type: 'ctlEnd', sessionId: id, requestId: 7 });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 7, ok: false, detail: 'disk I/O error' });
  end.mockRestore();
  client.send({ type: 'ctlEnd', sessionId: id, requestId: 8 });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 8, ok: true, sessionId: id });
});

test('A9/A10: ctlSet and ctlInterrupt reply after the CLI answered', async () => {
  const id = await seedSession(1);
  await startHub();
  const client = await connect();
  await client.next('snapshot');
  const set = vi.spyOn(SessionManager.prototype, 'setConfirmed').mockResolvedValueOnce({ detail: 'set_model timed out' });
  client.send({ type: 'ctlSet', sessionId: id, model: 'opus', requestId: 1 });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 1, ok: false, detail: 'set_model timed out' });
  expect(set).toHaveBeenCalledWith(id, { model: 'opus', effort: undefined, permissionMode: undefined });
  const interrupt = vi.spyOn(SessionManager.prototype, 'interruptConfirmed').mockResolvedValueOnce({ detail: 'interrupt timed out' });
  client.send({ type: 'ctlInterrupt', sessionId: id, requestId: 2 });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 2, ok: false, detail: 'interrupt timed out' });
  expect(interrupt).toHaveBeenCalledWith(id);
  client.send({ type: 'ctlInterrupt', sessionId: id, requestId: 3 });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 3, ok: true, sessionId: id });
  client.send({ type: 'ctlSet', sessionId: 'nope', model: 'opus', requestId: 4 });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 4, ok: false, error: 'unknown-session' });
});

// ---- phase 3: provider-neutral core ----

const claudeInfo = {
  provider: 'claude', enabled: true, available: true, efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  capabilities: { permissionModes: ['ask', 'acceptEdits', 'plan', 'bypass'], liveModel: true, liveEffort: false, livePermissionMode: true, allowSession: true, chooseSessionId: true },
};

test('snapshot lists providers with availability', async () => {
  vi.spyOn(binaries, 'resolveCodexBinary').mockReturnValue(null);
  await startClaudeHub('approval-allow.ndjson');
  const client = await connect();
  const snap = await client.next('snapshot');
  expect(snap.providers.map(p => p.provider)).toEqual(['claude', 'codex', 'agy']);
  expect(snap.providers[0]).toEqual(claudeInfo);
  expect(snap.providers[1].available).toBe(false);
  expect(snap.providers[2].available).toBe(resolveAgyBinary('', process.env) !== null);
  for (const p of snap.providers) expect(p.capabilities.chooseSessionId).toBe(p.provider === 'claude');
  expect(snap.providers.find(p => p.provider === 'agy')!.capabilities.allowSession).toBe(false);
});

test('closed providers remain editable but disappear from active roles', async () => {
  const agy = vi.spyOn(binaries, 'resolveAgyBinary').mockReturnValue(join(home, 'agy'));
  await startHub();
  const client = await connect();
  const snapshot = await client.next('snapshot');
  const researcher = snapshot.roles!.find(role => role.name === 'researcher')!;
  expect(researcher.inactiveReason).toBeNull();

  let usageSignal: AbortSignal | undefined;
  vi.mocked(runAgyUsage).mockImplementationOnce(signal => {
    usageSignal = signal;
    return new Promise(resolve => signal!.addEventListener('abort', () => resolve(''), { once: true }));
  });
  client.send({ type: 'refreshAgy' });
  await vi.waitFor(() => expect(usageSignal).toBeDefined());
  expect(runAgyUsage).toHaveBeenLastCalledWith(usageSignal, join(home, 'agy'));

  client.send({ type: 'settings', settings: { ...snapshot.settings, enabledProviders: { ...snapshot.settings.enabledProviders, agy: false } } });
  const disabled = (await client.next('settings')).settings;
  expect(usageSignal?.aborted).toBe(true);
  expect((await client.next('providers')).providers.find(info => info.provider === 'agy')).toMatchObject({ enabled: false, available: true });
  let roles = (await client.next('roles')).roles;
  expect(roles.find(role => role.id === researcher.id)).toMatchObject({ inactiveReason: 'provider-disabled' });
  expect(roles.filter(role => role.inactiveReason === null).some(role => role.provider === 'agy')).toBe(false);
  vi.mocked(runAgyUsage).mockClear();
  client.send({ type: 'refreshAgy' });
  client.send({ type: 'ctlCreate', requestId: 1, provider: 'agy', cwd: home, model: null, effort: null, permissionMode: 'ask' });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 1, ok: false, error: 'cli-not-found', detail: 'agy' });
  expect(runAgyUsage).not.toHaveBeenCalled();

  const { id, inactiveReason: _inactiveReason, ...role } = researcher;
  client.send({ type: 'ctlRoleSave', requestId: 2, id, role: { ...role, instructions: 'Collect evidence.' } });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 2, ok: true, roleId: id });
  expect((await client.next('roles')).roles.find(saved => saved.id === id))
    .toMatchObject({ instructions: 'Collect evidence.', inactiveReason: 'provider-disabled' });

  client.send({ type: 'settings', settings: { ...disabled, enabledProviders: snapshot.settings.enabledProviders } });
  await client.next('settings');
  expect((await client.next('roles')).roles.find(saved => saved.id === id)?.inactiveReason).toBeNull();
  client.send({ type: 'refreshAgy' });
  await vi.waitFor(() => expect(runAgyUsage).toHaveBeenCalledTimes(1));
  agy.mockReturnValue(null);
  client.send({ type: 'refreshProviders' });
  roles = (await client.next('roles')).roles;
  expect(roles.find(saved => saved.id === id)?.inactiveReason).toBe('cli-not-found');
});

test('unsupported tool constraints block role launch', async () => {
  vi.spyOn(binaries, 'resolveAgyBinary').mockReturnValue(join(home, 'agy'));
  await startHub();
  const client = await connect();
  const snapshot = await client.next('snapshot');
  const { id, inactiveReason, ...role } = snapshot.roles!.find(saved => saved.name === 'researcher')!;
  expect(inactiveReason).toBeNull();
  client.send({ type: 'ctlRoleSave', requestId: 1, id, role: { ...role, allowedTools: ['read_file'] } });
  expect(await client.next('ctlReply')).toMatchObject({ ok: true });
  expect((await client.next('roles')).roles.find(saved => saved.id === id))
    .toMatchObject({ inactiveReason: 'unsupported-role-policy' });
});

test('restart removes abandoned Claude MCP configs and preserves other live leases', async () => {
  const root = join(dataDir, 'tmp', 'claude-mcp');
  const nonce = '0'.repeat(32);
  const deadPid = 2147483647;
  const abandoned = join(root, `lease-${deadPid}-${nonce}-${nonce}`);
  const live = join(root, `lease-${process.pid}-${nonce}-${nonce}`);
  const unrelated = join(root, 'unrelated');
  for (const directory of [abandoned, live, unrelated]) await put(join(directory, 'mcp.json'), '{}');
  const old = new Date(Date.now() - 60 * 60 * 1000);
  await Promise.all([utimes(abandoned, old, old), utimes(live, old, old)]);
  const kill = process.kill.bind(process);
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid === deadPid && signal === 0) throw Object.assign(new Error('process missing'), { code: 'ESRCH' });
    return kill(pid, signal);
  });
  await startHub();
  expect(existsSync(abandoned)).toBe(false);
  expect(existsSync(join(live, 'mcp.json'))).toBe(true);
  expect(existsSync(join(unrelated, 'mcp.json'))).toBe(true);
});

test('role commands reject duplicate folded names and unknown update ids', async () => {
  await startHub();
  const client = await connect();
  await client.next('snapshot');
  const role: RoleInput = { name: ' Editor ', provider: 'claude', model: null, effort: null, instructions: '',
    permissionMode: 'ask', allowedTools: null, workingFolder: 'shared', appearanceId: null };
  client.send({ type: 'ctlRoleSave', requestId: 1, id: null, role });
  const created = await client.next('ctlReply');
  expect(created).toMatchObject({ requestId: 1, ok: true, roleId: expect.any(String) });
  const id = created.roleId!;
  expect((await client.next('roles')).roles).toContainEqual(expect.objectContaining({ id, name: 'Editor' }));
  client.send({ type: 'ctlRoleSave', requestId: 2, id: null, role: { ...role, name: 'eDITOR' } });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 2, ok: false, error: 'role-name-taken' });
  client.send({ type: 'ctlRoleSave', requestId: 20, id, role: { ...role, name: 'SCOUT' } });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 20, ok: false, error: 'role-name-taken' });
  client.send({ type: 'ctlRoleSave', requestId: 3, id: 'missing', role: { ...role, name: 'Other' } });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 3, ok: false, error: 'unknown-role' });
  client.send({ type: 'ctlRoleSave', requestId: 4, id, role: { ...role, name: 'bad-' } });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 4, ok: false, error: 'invalid-input' });
  client.send({ type: 'ctlRoleList', requestId: 5 });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 5, ok: true, roles: expect.arrayContaining([expect.objectContaining({ id, name: 'Editor' })]) });
  client.send({ type: 'ctlRoleDelete', requestId: 6, id });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 6, ok: true, roleId: id });
  const update = await client.next('roles');
  expect(update.roles.some(saved => saved.id === id)).toBe(false);
  expect((await (await connect()).next('snapshot')).roles).toEqual(update.roles);
  client.send({ type: 'ctlRoleDelete', requestId: 7, id });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 7, ok: false, error: 'unknown-role' });
});

test('providers re-sent after settings change', async () => {
  await startHub();
  const client = await connect();
  const snap = await client.next('snapshot');
  const missing = process.platform === 'win32' ? join(home, 'missing', 'claude.exe') : join(home, 'missing', 'claude');
  client.send({ type: 'settings', settings: { ...snap.settings, claudePath: missing, codexPath: join(home, 'codex.exe') } });
  const settings = await client.next('settings');
  expect(settings.settings).toMatchObject({ claudePath: missing, codexPath: join(home, 'codex.exe'), agyPath: '' });
  const providers = await client.next('providers');
  expect(providers.providers.map(p => [p.provider, p.available])).toEqual([
    ['claude', false], ['codex', false], ['agy', resolveAgyBinary('', process.env) !== null],
  ]);
  const missingAgy = process.platform === 'win32' ? join(home, 'missing', 'agy.exe') : join(home, 'missing', 'agy');
  client.send({ type: 'settings', settings: { ...settings.settings, agyPath: missingAgy } });
  await client.next('settings');
  expect((await client.next('providers')).providers.find(p => p.provider === 'agy')!.available).toBe(false);
});

test('disabled provider suspends live sessions and restores them lazily when enabled', async () => {
  await startClaudeHub('approval-allow.ndjson');
  const client = await connect();
  const { settings } = await client.next('snapshot');
  const id = await createSession(client);
  await waitCtl(client, session => session.id === id && session.status === 'idle');
  const original = 'Create a file hello.txt containing hi. Use the Write tool.';
  client.send({ type: 'ctlSend', sessionId: id, text: original });
  await waitCtl(client, session => session.id === id && session.status === 'waiting');
  client.send({ type: 'settings', settings: { ...settings, enabledProviders: { ...settings.enabledProviders, claude: false } } });
  await client.next('settings');
  const suspended = await waitCtl(client, session => session.id === id && !session.live && session.endedAt === null);
  expect(suspended.pending).toEqual([]);
  client.send({ type: 'ctlSend', requestId: 2, sessionId: id, text: 'Must not be delivered' });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 2, ok: false, error: 'cli-not-found', detail: 'claude' });
  client.send({ type: 'ctlHandoff', requestId: 4, sessionId: id, provider: 'codex' });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 4, ok: false, error: 'cli-not-found', detail: 'claude' });

  client.send({ type: 'settings', settings });
  await client.next('settings');
  const reattached = await connect();
  expect((await reattached.next('snapshot')).controlled).toContainEqual(expect.objectContaining({ id, live: false, endedAt: null }));
  reattached.send({ type: 'chatSubscribe', sessionId: id });
  const initial = await reattached.next('chat');
  expect(initial.items.filter(item => item.kind === 'user').map(item => item.text)).toEqual([original]);
  client.send({ type: 'ctlSend', requestId: 3, sessionId: id, text: 'Make a shell change' });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 3, ok: true });
  await waitCtl(reattached, session => session.id === id && session.live);
  await vi.waitFor(() => {
    const appended = reattached.inbox.flatMap(msg => msg.type === 'chat' ? msg.items : []);
    expect(appended.filter(item => item.kind === 'user').map(item => item.text)).toEqual(['Make a shell change']);
  });
});

test('ctlCreate accepts codex and agy', async () => {
  vi.spyOn(binaries, 'resolveCodexBinary').mockReturnValue(null);
  await startHub();
  const client = await connect();
  const snap = await client.next('snapshot');
  const missingAgy = process.platform === 'win32' ? join(home, 'missing', 'agy.exe') : join(home, 'missing', 'agy');
  client.send({ type: 'settings', settings: { ...snap.settings, agyPath: missingAgy } });
  await client.next('settings');
  client.send({ type: 'ctlCreate', requestId: 1, provider: 'codex', cwd: home, model: null, effort: null, permissionMode: 'ask' });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 1, ok: false, error: 'cli-not-found', detail: 'codex' });
  client.send({ type: 'ctlCreate', requestId: 2, provider: 'agy', cwd: home, model: null, effort: null, permissionMode: 'ask' });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 2, ok: false, error: 'cli-not-found', detail: 'agy' });
});

test('ctlCreate starts the configured Codex app-server and adopts its thread id', async () => {
  const helper = join(__dirname, 'helpers', 'fakeJsonRpc.mjs');
  const fixture = join(__dirname, 'fixtures', 'codex-app-server', 'new-thread.ndjson');
  hub = new CoreHub({ home, dataDir, codexCommand: [process.execPath, helper, '--fixture', fixture] });
  await hub.start();
  const client = await connect();
  expect((await client.next('snapshot')).providers.find(p => p.provider === 'codex')?.available).toBe(true);
  client.send({ type: 'ctlCreate', requestId: 1, provider: 'codex', cwd: home, model: null, effort: null, permissionMode: 'ask' });
  const reply = await client.next('ctlReply');
  expect(reply).toMatchObject({ requestId: 1, ok: true });
  await vi.waitFor(() => {
    const session = client.inbox.find(msg => msg.type === 'ctl' && msg.session.id === reply.sessionId && msg.session.nativeId);
    expect(session).toMatchObject({ session: { provider: 'codex', status: 'idle', live: true } });
  }, { timeout: 3000 });
});

test('a send whose CLI cannot be found names the provider', async () => {
  const id = await seedSession(1);
  await startHub();
  const client = await connect();
  const snap = await client.next('snapshot');
  const missing = process.platform === 'win32' ? join(home, 'missing', 'claude.exe') : join(home, 'missing', 'claude');
  client.send({ type: 'settings', settings: { ...snap.settings, claudePath: missing } });
  await client.next('settings');
  client.send({ type: 'ctlSend', sessionId: id, text: 'hi', requestId: 3 });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 3, ok: false, error: 'cli-not-found', detail: 'claude' });
});

test('Codex model discovery broadcasts the updated efforts to connected clients', async () => {
  const helper = join(__dirname, 'helpers', 'fakeJsonRpc.mjs');
  const fixture = join(__dirname, 'fixtures', 'codex-app-server', 'new-thread.ndjson');
  hub = new CoreHub({ home, dataDir, codexCommand: [process.execPath, helper, '--fixture', fixture] });
  await hub.start();
  const first = await connect();
  const second = await connect();
  const snapshot = await first.next('snapshot');
  expect(snapshot.providers.find(p => p.provider === 'codex')?.efforts).toEqual(['low', 'medium', 'high', 'xhigh']);
  first.send({ type: 'ctlCreate', requestId: 1, provider: 'codex', cwd: home, model: null, effort: null, permissionMode: 'ask' });
  expect(await first.next('ctlReply')).toMatchObject({ requestId: 1, ok: true });
  for (const message of await Promise.all([first.next('providers'), second.next('providers')])) {
    expect(message.providers.find(p => p.provider === 'codex')?.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  }
});

test('binary resolution caches misses and rechecks only for a path change or an explicit refresh', async () => {
  const codex = vi.spyOn(binaries, 'resolveCodexBinary').mockReturnValue(null);
  const claude = vi.spyOn(binaries, 'resolveClaudeBinary').mockReturnValue(null);
  const agy = vi.spyOn(binaries, 'resolveAgyBinary').mockReturnValue(null);
  const running = await startHub();
  const client = await connect();
  const snap = await client.next('snapshot');
  const pathKey = Object.keys(process.env).find(k => process.platform === 'win32' ? k.toUpperCase() === 'PATH' : k === 'PATH') ?? 'PATH';
  try {
    expect(codex).toHaveBeenCalledTimes(1);
    const changed = join(home, 'codex.exe');
    codex.mockReturnValue(changed);
    client.send({ type: 'settings', settings: { ...snap.settings, codexPath: changed } });
    expect((await client.next('providers')).providers[1].available).toBe(true);
    running.store.snapshot();
    expect(codex).toHaveBeenCalledTimes(2);
    expect(claude).toHaveBeenCalledTimes(1);
    expect(agy).toHaveBeenCalledTimes(1);
    vi.stubEnv(pathKey, home);
    running.store.snapshot();
    expect(codex).toHaveBeenCalledTimes(3);
    expect(claude).toHaveBeenCalledTimes(2);
    expect(agy).toHaveBeenCalledTimes(2);
    codex.mockReturnValue(null);
    client.send({ type: 'refreshProviders' });
    expect((await client.next('providers')).providers[1].available).toBe(false);
    expect(codex).toHaveBeenCalledTimes(4);
  } finally {
    vi.unstubAllEnvs();
  }
});

test('ctlExternalHandoff accepts a reader target before broadcasting its completed hand-off', async () => {
  const sourceId = 'claude:reader';
  await put(join(paths(home).claudeProjects, 'fixture', 'reader.jsonl'), row('reader prompt'));
  vi.spyOn(handoffSummary, 'readWorkspaceDiffSummary').mockResolvedValue('demo.ts | 1 +');
  const helper = join(__dirname, 'helpers', 'fakeJsonRpc.mjs');
  const codexFixture = join(__dirname, 'fixtures', 'codex-app-server', 'new-thread.ndjson');
  hub = new CoreHub({ home, dataDir, codexCommand: [process.execPath, helper, '--fixture', codexFixture] });
  await hub.start();
  const client = await connect();
  await client.next('snapshot');
  client.push({ type: 'ctlExternalResume', targetId: sourceId, confirm: 'yes', requestId: 50 });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 50, ok: false, error: 'invalid-input' });
  client.send({ type: 'ctlExternalHandoff', targetId: sourceId, provider: 'codex', requestId: 51 });
  await vi.waitFor(() => expect(client.inbox.some(message => message.type === 'handoffDone')).toBe(true), { timeout: 5000 });
  const replies = client.inbox.filter(message => message.type === 'ctlReply' || message.type === 'handoffDone');
  expect(replies).toEqual([
    expect.objectContaining({ type: 'ctlReply', requestId: 51, ok: true }),
    expect.objectContaining({ type: 'handoffDone', requestId: 51, sourceSessionId: sourceId, targetSessionId: expect.any(String), error: null }),
  ]);
});

test('workspace history lists external metadata and a valid ctlExternalResume replaces it with a controlled row', async () => {
  const nativeId = '00000000-0000-4000-8000-000000000002';
  const targetId = 'claude:' + nativeId;
  const transcript = join(paths(home).claudeProjects, 'fixture', nativeId + '.jsonl');
  await put(transcript, row('reader phrase'));
  const old = new Date(Date.now() - 180_000);
  await utimes(transcript, old, old);
  vi.spyOn(external, 'hasForeignSessionProcess').mockResolvedValue(false);
  hub = new CoreHub({ home, dataDir, claudeCommand: [process.execPath] });
  await hub.start();
  const client = await connect();
  await client.next('snapshot');

  client.send({ type: 'ctlWorkspaceAdd', requestId: 60, path: home });
  const added = await client.next('ctlReply');
  expect(added).toMatchObject({ ok: true, requestId: 60, workspaceId: expect.any(String) });
  if (!added.ok || !added.workspaceId) throw new Error('workspace missing');
  const workspaceId = added.workspaceId;
  const diffs = vi.spyOn(ClaudeTranscript.prototype, 'diffs');
  const conv = vi.spyOn(ClaudeTranscript.prototype, 'conv');
  client.send({ type: 'ctlWorkspaceHistory', requestId: 61, workspaceId, query: 'READER PHRASE' });
  expect(await client.next('ctlReply')).toMatchObject({ ok: true, requestId: 61, history: [
    { targetId, source: 'external', liveness: 'stopped', canResume: true },
  ] });
  expect(diffs).not.toHaveBeenCalled();
  expect(conv).not.toHaveBeenCalled();

  client.send({ type: 'ctlExternalResume', requestId: 62, targetId });
  const reply = await client.next('ctlReply');
  expect(reply).toMatchObject({ ok: true, requestId: 62, sessionId: expect.any(String) });
  expect(await client.next('ctl')).toMatchObject({ session: { status: 'idle', live: false, workspaceId } });
  client.send({ type: 'ctlWorkspaceHistory', requestId: 63, workspaceId, query: '' });
  expect(await client.next('ctlReply')).toMatchObject({ ok: true, requestId: 63, history: [] });
});

test('broadcasts a request-less automatic hand-off after publishing the ended source and replacement', async () => {
  vi.spyOn(handoffSummary, 'readWorkspaceDiffSummary').mockResolvedValue(null);
  const cli = [
    "const args = process.argv.slice(1);",
    "if (args.includes('--resume')) { console.error('No conversation found'); process.exitCode = 1; }",
    "else { const session_id = args[args.indexOf('--session-id') + 1];",
    "console.log(JSON.stringify({type:'system', subtype:'init', session_id, model:'model', permissionMode:'default', cwd:process.cwd(), tools:[]})); process.stdin.resume(); }",
  ].join(' ');
  const start = async () => {
    hub = new CoreHub({ home, dataDir, claudeCommand: [process.execPath, '-e', cli, '--'] });
    await hub.start();
  };
  await start();
  const initial = await connect();
  const id = await createSession(initial);
  await waitCtl(initial, s => s.id === id && s.status === 'idle');
  initial.send({ type: 'ctlSend', requestId: 2, sessionId: id, text: 'Original request' });
  expect(await initial.next('ctlReply')).toMatchObject({ requestId: 2, ok: true });
  await hub!.stop();
  await start();
  const client = await connect();
  const observer = await connect();
  await client.next('snapshot');
  await observer.next('snapshot');
  client.send({ type: 'ctlSend', requestId: 3, sessionId: id, text: 'Keep this prompt' });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 3, ok: true });
  const done = await client.next('handoffDone', 5000);
  expect(done).toMatchObject({ requestId: -1, sourceSessionId: id, targetSessionId: expect.any(String), error: null });
  const observed = await observer.next('handoffDone');
  expect(observed).toEqual(done);
  expect(observer.inbox.find(msg => msg.type === 'ctl' && msg.session.id === id && msg.session.endedAt !== null)).toBeDefined();
  expect(observer.inbox.find(msg => msg.type === 'ctl' && msg.session.id === done.targetSessionId)).toBeDefined();
  const manager = (hub as unknown as { manager: SessionManager }).manager;
  expect(manager.page(done.targetSessionId!, null).items).toContainEqual(expect.objectContaining({ kind: 'user', text: expect.stringContaining('Keep this prompt') }));
}, 15_000);

test('hub broadcasts layouts after save/rename/delete and includes them in the snapshot', async () => {
  await startHub();
  const client = await connect();
  expect(await client.next('snapshot')).toMatchObject({ layouts: [], currentLayout: null, currentLayoutCorrupt: false });
  const doc = { v: 1, dock: { arbitrary: ['opaque'] } } as const;
  client.send({ type: 'ctlLayoutSave', requestId: 1, id: null, name: 'Office', doc });
  const saved = await client.next('ctlReply');
  expect(saved).toEqual({ type: 'ctlReply', requestId: 1, ok: true, layoutId: expect.any(String) });
  const id = saved.layoutId!;
  expect((await client.next('layouts')).layouts).toEqual([{ id, name: 'Office', updatedAt: expect.any(Number) }]);

  client.send({ type: 'ctlLayoutGet', requestId: 2, id });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 2, ok: true, layout: doc });
  const current = { layoutId: id, doc };
  client.send({ type: 'ctlLayoutSetCurrent', requestId: 3, current });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 3, ok: true });
  expect(client.inbox.some(message => message.type === 'layouts')).toBe(false);

  const observer = await connect();
  const snapshot = await observer.next('snapshot');
  expect(snapshot.layouts).toEqual([{ id, name: 'Office', updatedAt: expect.any(Number) }]);
  expect(snapshot.currentLayout).toEqual(current);
  expect(snapshot.currentLayoutCorrupt).toBe(false);

  client.send({ type: 'ctlLayoutRename', requestId: 4, id, name: 'Work' });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 4, ok: true });
  expect((await observer.next('layouts')).layouts).toEqual([{ id, name: 'Work', updatedAt: expect.any(Number) }]);
  client.send({ type: 'ctlLayoutDelete', requestId: 5, id });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 5, ok: true });
  expect((await observer.next('layouts')).layouts).toEqual([]);
  client.send({ type: 'ctlLayoutGet', requestId: 6, id });
  expect(await client.next('ctlReply')).toEqual({
    type: 'ctlReply', requestId: 6, ok: false, error: 'layout-not-found',
  });
  client.send({ type: 'ctlLayoutSave', requestId: 7, id: null, name: 'Bad\tname', doc });
  expect(await client.next('ctlReply')).toEqual({
    type: 'ctlReply', requestId: 7, ok: false, error: 'layout-name-invalid',
  });
});

test('layout get reports missing, corrupt and storage failure with code-only replies', async () => {
  const started = await startHub();
  const client = await connect();
  const get = async (id: string) => {
    client.send({ type: 'ctlLayoutGet', requestId: 1, id });
    return client.next('ctlReply');
  };
  const failure = { type: 'ctlReply', requestId: 1, ok: false };
  expect(await get('missing')).toEqual({ ...failure, error: 'layout-not-found' });
  const insert = started['db']!.raw().prepare('INSERT INTO layouts VALUES (?, ?, ?, 1, 1)');
  insert.run('bad-json', 'Bad JSON', '{');
  insert.run('bad-schema', 'Bad schema', '{"v":2,"dock":{}}');
  insert.run('too-big', 'Too big', JSON.stringify({ v: 1, dock: { text: 'x'.repeat(256 * 1024) } }));
  for (const id of ['bad-json', 'bad-schema', 'too-big']) {
    expect(await get(id)).toEqual({ ...failure, error: 'layout-corrupt' });
  }
  vi.spyOn(started['layouts']!, 'get').mockImplementationOnce(() => { throw new Error('Internal storage details'); });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(await get('bad-json')).toEqual({ ...failure, error: 'layout-storage-failed' });
});

test('a corrupt current layout is visible in the snapshot and clears after replacing it', async () => {
  const started = await startHub();
  started['db']!.setSetting('layout.current', '{');
  const client = await connect();
  expect(await client.next('snapshot')).toMatchObject({ currentLayout: null, currentLayoutCorrupt: true });
  const current = { template: 'mixed' } as const;
  client.send({ type: 'ctlLayoutSetCurrent', requestId: 1, current });
  expect(await client.next('ctlReply')).toMatchObject({ ok: true });
  expect(await (await connect()).next('snapshot')).toMatchObject({ currentLayout: current, currentLayoutCorrupt: false });
});

function officeDoc(extra: Record<string, unknown> = {}) {
  const cols = 16, rows = 12;
  const tiles = Array.from({ length: cols * rows }, (_, i) => {
    const x = i % cols, y = Math.floor(i / cols);
    return x === 0 || y === 0 || x === cols - 1 || y === rows - 1 ? 'w' : 'f';
  }).join('');
  return {
    v: 1 as const, cols, rows, tiles, palette: ['woodWarm', 'wallCream'],
    paint: Array.from(tiles, ch => (ch === 'w' ? 1 : 0)),
    furniture: [{ id: 'd1', kind: 'desk', x: 2, y: 2, rot: 0 as const, use: 'main:claude' as const }],
    appearances: { 'main:claude': 'char1' }, ...extra,
  };
}

async function addOfficeWorkspace(client: Awaited<ReturnType<typeof connect>>, requestId = 100) {
  client.send({ type: 'ctlWorkspaceAdd', requestId, path: home });
  const added = await client.next('ctlReply');
  expect(added).toMatchObject({ ok: true, workspaceId: expect.any(String) });
  return added.workspaceId!;
}

test('ctlOfficeSave on an unknown or archived workspace is unknown-workspace', async () => {
  const started = await startHub();
  const client = await connect();
  await client.next('snapshot');
  const layout = officeDoc();
  client.send({ type: 'ctlOfficeSave', requestId: 1, workspaceId: 'missing', layout });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 1, ok: false, error: 'unknown-workspace' });
  client.send({ type: 'ctlOfficeReset', requestId: 2, workspaceId: 'missing' });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 2, ok: false, error: 'unknown-workspace' });
  client.send({ type: 'ctlOfficeGet', requestId: 3, workspaceId: 'missing' });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 3, ok: false, error: 'unknown-workspace' });

  const workspaceId = await addOfficeWorkspace(client);
  client.send({ type: 'ctlOfficeSave', requestId: 4, workspaceId, layout });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 4, ok: true });
  client.send({ type: 'ctlWorkspaceArchive', requestId: 5, workspaceId });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 5, ok: true });
  const other = officeDoc({ furniture: [] });
  client.send({ type: 'ctlOfficeSave', requestId: 6, workspaceId, layout: other });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 6, ok: false, error: 'unknown-workspace' });
  client.send({ type: 'ctlOfficeReset', requestId: 7, workspaceId });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 7, ok: false, error: 'unknown-workspace' });
  // Archiving keeps the row, and Get still answers for the archived workspace.
  client.send({ type: 'ctlOfficeGet', requestId: 8, workspaceId });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 8, ok: true, officeLayout: layout });
  // Rejected requests write nothing and broadcast nothing; only the committed save broadcast.
  const rows = started['db']!.raw().prepare('SELECT workspace_id FROM office_layouts').all();
  expect(rows).toEqual([{ workspace_id: workspaceId }]);
  expect(client.inbox.filter(m => m.type === 'officeLayout')).toHaveLength(1);
});

test('save broadcasts officeLayout to every client', async () => {
  await startHub();
  const client = await connect();
  const observer = await connect();
  await client.next('snapshot');
  await observer.next('snapshot');
  const workspaceId = await addOfficeWorkspace(client);
  const layout = officeDoc();

  client.send({ type: 'ctlOfficeGet', requestId: 1, workspaceId });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 1, ok: true, officeLayout: null });
  expect(client.inbox.some(m => m.type === 'officeLayout')).toBe(false);

  client.send({ type: 'ctlOfficeSave', requestId: 2, workspaceId, layout });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 2, ok: true });
  expect(await client.next('officeLayout')).toEqual({ type: 'officeLayout', workspaceId, layout });
  expect(await observer.next('officeLayout')).toEqual({ type: 'officeLayout', workspaceId, layout });
  client.send({ type: 'ctlOfficeGet', requestId: 3, workspaceId });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 3, ok: true, officeLayout: layout });
  expect(observer.inbox.some(m => m.type === 'officeLayout')).toBe(false);

  client.send({ type: 'ctlOfficeReset', requestId: 4, workspaceId });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 4, ok: true });
  expect(await observer.next('officeLayout')).toEqual({ type: 'officeLayout', workspaceId, layout: null });
  client.send({ type: 'ctlOfficeGet', requestId: 5, workspaceId });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 5, ok: true, officeLayout: null });
});

test('office save too large and storage failures reply with codes and do not broadcast', async () => {
  const started = await startHub();
  const client = await connect();
  await client.next('snapshot');
  const workspaceId = await addOfficeWorkspace(client);
  const furniture = Array.from({ length: 400 }, (_, i) => ({
    id: `${'a'.repeat(60)}${String(i).padStart(4, '0')}`, kind: 'k'.repeat(64), x: 1, y: 1, rot: 0 as const, use: `role:${'r'.repeat(128)}` as const,
  }));
  const appearances = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`role:${'r'.repeat(120)}${String(i).padStart(3, '0')}`, 'c'.repeat(64)]));
  client.send({ type: 'ctlOfficeSave', requestId: 1, workspaceId, layout: officeDoc({ furniture, appearances }) });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 1, ok: false, error: 'office-layout-too-large' });
  vi.spyOn(started['officeLayouts']!, 'save').mockImplementationOnce(() => { throw new Error('Internal storage details'); });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  client.send({ type: 'ctlOfficeSave', requestId: 2, workspaceId, layout: officeDoc() });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 2, ok: false, error: 'office-storage-failed' });
  expect(client.inbox.some(m => m.type === 'officeLayout')).toBe(false);
  vi.spyOn(started['officeLayouts']!, 'reset').mockImplementationOnce(() => { throw new Error('Internal storage details'); });
  client.send({ type: 'ctlOfficeReset', requestId: 3, workspaceId });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 3, ok: false, error: 'office-storage-failed' });
  vi.spyOn(started['officeLayouts']!, 'get').mockImplementationOnce(() => { throw new Error('Internal storage details'); });
  client.send({ type: 'ctlOfficeGet', requestId: 4, workspaceId });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 4, ok: false, error: 'office-storage-failed' });
  // A failing workspace lookup is a storage failure too, not a raw error reply.
  vi.spyOn(started['workspaces']!, 'get').mockImplementationOnce(() => { throw new Error('database is locked'); });
  client.send({ type: 'ctlOfficeGet', requestId: 5, workspaceId });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 5, ok: false, error: 'office-storage-failed' });
  expect(client.inbox.some(m => m.type === 'officeLayout')).toBe(false);
});

test('get on a corrupt row replies office-layout-corrupt', async () => {
  const started = await startHub();
  const client = await connect();
  await client.next('snapshot');
  const workspaceId = await addOfficeWorkspace(client);
  started['db']!.raw().prepare('INSERT INTO office_layouts VALUES (?, ?, ?)').run(workspaceId, '{', 1);
  client.send({ type: 'ctlOfficeGet', requestId: 1, workspaceId });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 1, ok: false, error: 'office-layout-corrupt' });
  // Only an explicit Save replaces it.
  client.send({ type: 'ctlOfficeSave', requestId: 2, workspaceId, layout: officeDoc() });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 2, ok: true });
  client.send({ type: 'ctlOfficeGet', requestId: 3, workspaceId });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 3, ok: true, officeLayout: officeDoc() });
});

test('invalid ctlOffice message with a request id gets invalid-input', async () => {
  await startHub();
  const client = await connect();
  await client.next('snapshot');
  const workspaceId = await addOfficeWorkspace(client);
  const bad = [
    { type: 'ctlOfficeGet', workspaceId: '' },
    { type: 'ctlOfficeGet', workspaceId: 5 },
    { type: 'ctlOfficeSave', workspaceId, layout: { ...officeDoc(), tiles: 'f' } },
    { type: 'ctlOfficeSave', workspaceId, layout: { ...officeDoc(), extra: true } },
    { type: 'ctlOfficeSave', workspaceId },
    { type: 'ctlOfficeReset' },
  ];
  for (const [index, message] of bad.entries()) {
    const requestId = 10 + index;
    client.send({ ...message, requestId } as unknown as ClientMsg);
    expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId, ok: false, error: 'invalid-input' });
  }
  client.send({ type: 'ctlOfficeGet', requestId: 40, workspaceId });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 40, ok: true, officeLayout: null });
});

// ---- terminals (phase 9 Task 2) ----

async function termHub() {
  await startHub();
  const client = await connect();
  await client.next('snapshot');
  client.send({ type: 'ctlWorkspaceAdd', requestId: 900, path: home });
  const added = await client.next('ctlReply');
  return { client, workspaceId: added.workspaceId! };
}
async function openShell(client: Awaited<ReturnType<typeof connect>>, workspaceId: string, requestId = 901) {
  client.send({ type: 'ctlTermOpen', requestId, open: { kind: 'shell', workspaceId }, cols: 80, rows: 24 });
  const reply = await client.next('ctlReply');
  expect(reply).toMatchObject({ requestId, ok: true, terminalId: expect.stringMatching(/^term-[0-9a-f-]{36}$/) });
  return reply.terminalId!;
}

test('open rejects unknown keys and any command field', async () => {
  const { client, workspaceId } = await termHub();
  const bad: unknown[] = [
    { type: 'ctlTermOpen', requestId: 1, open: { kind: 'shell', workspaceId, file: 'x' }, cols: 80, rows: 24 },
    { type: 'ctlTermOpen', requestId: 2, open: { kind: 'shell', workspaceId }, cols: 80, rows: 24, command: 'calc.exe' },
    { type: 'ctlTermOpen', requestId: 3, open: { kind: 'install', provider: 'claude', args: ['x'] }, cols: 80, rows: 24 },
    { type: 'ctlTermOpen', requestId: 4, open: { kind: 'shell', workspaceId, cwd: home }, cols: 80, rows: 24 },
    { type: 'ctlTermOpen', requestId: 5, open: { kind: 'run', workspaceId }, cols: 80, rows: 24 },
    { type: 'ctlTermOpen', requestId: 6, open: { kind: 'install', provider: 'bash' }, cols: 80, rows: 24 },
    { type: 'ctlTermOpen', requestId: 7, open: { kind: 'shell', workspaceId }, cols: 1, rows: 24 },
    { type: 'ctlTermOpen', requestId: 8, open: { kind: 'shell', workspaceId }, cols: 80, rows: 201 },
    { type: 'ctlTermClose', requestId: 9, terminalId: '../x' },
  ];
  for (const msg of bad) {
    client.push(msg);
    expect(await client.next('ctlReply'), JSON.stringify(msg)).toMatchObject({ ok: false, error: 'invalid-input' });
  }
  expect(ptyMock.ptys).toHaveLength(0);
});

test('shell open needs a known non-archived workspace', async () => {
  const { client, workspaceId } = await termHub();
  client.send({ type: 'ctlTermOpen', requestId: 1, open: { kind: 'shell', workspaceId: 'missing' }, cols: 80, rows: 24 });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 1, ok: false, error: 'unknown-workspace' });
  client.send({ type: 'ctlWorkspaceArchive', requestId: 2, workspaceId });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 2, ok: true });
  client.send({ type: 'ctlTermOpen', requestId: 3, open: { kind: 'shell', workspaceId }, cols: 80, rows: 24 });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 3, ok: false, error: 'unknown-workspace' });
  expect(ptyMock.ptys).toHaveLength(0);
});

test('missing folder is invalid-cwd', async () => {
  await startHub();
  const client = await connect();
  await client.next('snapshot');
  const folder = join(home, 'gone');
  await mkdir(folder);
  client.send({ type: 'ctlWorkspaceAdd', requestId: 1, path: folder });
  const { workspaceId } = await client.next('ctlReply');
  await rm(folder, { recursive: true });
  client.send({ type: 'ctlTermOpen', requestId: 2, open: { kind: 'shell', workspaceId: workspaceId! }, cols: 80, rows: 24 });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 2, ok: false, error: 'invalid-cwd' });
  expect(ptyMock.ptys).toHaveLength(0);
});

test('an unavailable pty replies terminal-unavailable', async () => {
  ptyMock.available = false;
  const { client, workspaceId } = await termHub();
  client.send({ type: 'ctlTermOpen', requestId: 1, open: { kind: 'shell', workspaceId }, cols: 80, rows: 24 });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 1, ok: false, error: 'terminal-unavailable' });
});

test('opener is attached and receives replay then data', async () => {
  const { client, workspaceId } = await termHub();
  const id = await openShell(client, workspaceId);
  const pty = ptyMock.ptys[0];
  expect(pty.opts).toMatchObject({ cwd: existingWorkspacePath(home)!.path, cols: 80, rows: 24 });
  expect(pty.opts.env['TERM']).toBe('xterm-256color');
  expect(Object.keys(pty.opts.env).some(k => /^(AD_|ELECTRON_|NODE_OPTIONS$)/i.test(k))).toBe(false);
  const terminals = await client.next('terminals');
  expect(terminals.terminals).toEqual([expect.objectContaining({ id, kind: 'shell', workspaceId, exited: false })]);
  pty.emit('hello');
  await vi.waitFor(() => expect(client.inbox.some(m => m.type === 'termData')).toBe(true));
  expect(client.inbox.filter(m => m.type === 'termReplay' || m.type === 'termData')).toEqual([
    { type: 'termReplay', terminalId: id, data: '', truncated: false }, { type: 'termData', terminalId: id, data: 'hello' },
  ]);
  const late = await connect();
  await late.next('snapshot');
  late.send({ type: 'termAttach', terminalId: id });
  expect(await late.next('termReplay')).toEqual({ type: 'termReplay', terminalId: id, data: 'hello', truncated: false });
  pty.emit(' world');
  expect(await late.next('termData')).toEqual({ type: 'termData', terminalId: id, data: ' world' });
  // input and resize are validated and forwarded
  client.send({ type: 'termInput', terminalId: id, data: 'dir\r' });
  client.push({ type: 'termInput', terminalId: id, data: 'x'.repeat(65_537) });
  client.push({ type: 'termInput', terminalId: id, data: 'x', extra: 1 });
  client.push({ type: 'termInput', terminalId: 'term-00000000-0000-0000-0000-000000000000', data: 'x' });
  client.send({ type: 'termResize', terminalId: id, cols: 100, rows: 30 });
  client.push({ type: 'termResize', terminalId: id, cols: 501, rows: 30 });
  client.push({ type: 'termResize', terminalId: id, cols: 100, rows: 0 });
  await vi.waitFor(() => expect(pty.sizes).toEqual([[100, 30]]));
  expect(pty.written).toEqual(['dir\r']);
  // exit keeps it listed and tells attached clients
  pty.exit(7);
  pty.emit('final bytes');
  expect(await late.next('termData')).toMatchObject({ data: 'final bytes' });
  expect(await client.next('termExit')).toEqual({ type: 'termExit', terminalId: id, exitCode: 7 });
  expect(await late.next('termExit')).toEqual({ type: 'termExit', terminalId: id, exitCode: 7 });
  await vi.waitFor(() => expect(client.inbox.some(m => m.type === 'terminals' && m.terminals[0]?.exited)).toBe(true));
  // close removes it
  client.send({ type: 'ctlTermClose', requestId: 5, terminalId: id });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 5, ok: true, terminalId: id });
  await vi.waitFor(() => expect(client.inbox.some(m => m.type === 'terminals' && m.terminals.length === 0)).toBe(true));
  client.send({ type: 'ctlTermClose', requestId: 6, terminalId: id });
  expect(await client.next('ctlReply')).toEqual({ type: 'ctlReply', requestId: 6, ok: false, error: 'unknown-terminal' });
});

test('unattached client receives no termData', async () => {
  const { client, workspaceId } = await termHub();
  const other = await connect();
  await other.next('snapshot');
  const id = await openShell(client, workspaceId);
  ptyMock.ptys[0].emit('one');
  await client.next('termData');
  await other.next('terminals');
  other.send({ type: 'termAttach', terminalId: id });
  await other.next('termReplay');
  other.send({ type: 'termDetach', terminalId: id });
  ptyMock.ptys[0].emit('two');
  expect(await client.next('termData')).toMatchObject({ data: 'two' });
  await delay(40);
  expect(other.inbox.some(m => m.type === 'termData')).toBe(false);
});

test('the limit is 8 terminals and a client can attach to all of them', async () => {
  const { client, workspaceId } = await termHub();
  const ids: string[] = [];
  for (let i = 0; i < 8; i++) ids.push(await openShell(client, workspaceId, 910 + i));
  client.send({ type: 'ctlTermOpen', requestId: 999, open: { kind: 'shell', workspaceId }, cols: 80, rows: 24 });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 999, ok: false, error: 'terminal-limit' });
  const other = await connect();
  await other.next('snapshot');
  for (const id of ids) other.send({ type: 'termAttach', terminalId: id });
  await vi.waitFor(() => expect(other.inbox.filter(m => m.type === 'termReplay')).toHaveLength(8));
});

test('client disconnect keeps the terminal running', async () => {
  const { client, workspaceId } = await termHub();
  const id = await openShell(client, workspaceId);
  client.close();
  expect(ptyMock.ptys[0].kills).toBe(0);
  ptyMock.ptys[0].emit('still here');
  await delay(40); // past the 16 ms coalescing tick: the output is in the replay ring
  const next = await connect();
  const snapshot = await next.next('snapshot');
  expect(snapshot.terminals).toEqual([expect.objectContaining({ id, exited: false })]);
  next.send({ type: 'termAttach', terminalId: id });
  await vi.waitFor(() => expect(next.inbox.some(m => m.type === 'termReplay' && m.data === 'still here')).toBe(true));
});

test('snapshot lists terminals', async () => {
  const { client, workspaceId } = await termHub();
  expect((await connect().then(c => c.next('snapshot'))).terminals).toEqual([]);
  const id = await openShell(client, workspaceId);
  const snapshot = await connect().then(c => c.next('snapshot'));
  expect(snapshot.terminals).toEqual([expect.objectContaining({ id, kind: 'shell', provider: null, workspaceId, cols: 80, rows: 24 })]);
});

test('failed terminal close replies with an error and accepts a retry', async () => {
  const { client, workspaceId } = await termHub();
  const id = await openShell(client, workspaceId);
  terminalCleanup.mockImplementationOnce(() => { throw new Error('access denied'); });
  client.send({ type: 'ctlTermClose', terminalId: id, requestId: 1 });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 1, ok: false, error: 'terminal-unavailable' });
  expect((await (await connect()).next('snapshot')).terminals).toEqual([expect.objectContaining({ id })]);
  ptyMock.ptys[0].emit('still attached');
  await vi.waitFor(() => expect(client.inbox).toContainEqual({ type: 'termData', terminalId: id, data: 'still attached' }));
  client.send({ type: 'ctlTermClose', terminalId: id, requestId: 2 });
  expect(await client.next('ctlReply')).toMatchObject({ requestId: 2, ok: true });
});

test('hub stop closes every terminal', async () => {
  const { client, workspaceId } = await termHub();
  await openShell(client, workspaceId, 1);
  await openShell(client, workspaceId, 2);
  terminalCleanup.mockClear();
  await hub!.stop();
  expect(terminalCleanup).toHaveBeenCalledTimes(2);
  expect(ptyMock.ptys.map(p => p.kills)).toEqual([0, 0]);
});

test('ctlSetupDetect replies a status per provider and setup terminals use the home folder', async () => {
  const rpc = join(__dirname, 'helpers', 'fakeJsonRpc.mjs');
  hub = new CoreHub({ home, dataDir, claudeCommand: [process.execPath, fakeClaude],
    codexCommand: [process.execPath, rpc], agyCommand: [process.execPath, rpc, '--provider', 'agy'],
    setup: { readRegistryPath: async () => [] } });
  await hub.start();
  const client = await connect();
  const { settings } = await client.next('snapshot');
  client.send({ type: 'settings', settings: { ...settings, enabledProviders: { claude: false, codex: false, agy: false } } });
  client.send({ type: 'ctlSetupDetect', requestId: 1 });
  const { setup } = await client.next('ctlReply', 7000);
  expect(setup?.map(s => [s.provider, s.version, s.signIn])).toEqual([
    ['claude', '9.9.9', 'signed-in'], ['codex', '9.9.9', 'signed-in'], ['agy', '9.9.9', 'unknown'],
  ]);
  for (const kind of ['install', 'login'] as const) {
    client.send({ type: 'ctlTermOpen', requestId: 2, open: { kind, provider: 'claude' }, cols: 80, rows: 24 });
    expect(await client.next('ctlReply')).toMatchObject({ ok: true });
    expect((await client.next('terminals')).terminals.at(-1)).toMatchObject({ kind, provider: 'claude', workspaceId: null, cwd: home });
  }
  expect(ptyMock.ptys[0].args.at(-1)).toBe(setup![0].installCommand);
  expect(ptyMock.ptys[1]).toMatchObject({ file: process.execPath, args: [fakeClaude, 'auth', 'login'] });
});

test('setup detection re-reads the registry PATH and publishes newly found binaries', async () => {
  const installed = join(dataDir, 'new-bin');
  const fakeCodex = join(installed, process.platform === 'win32' ? 'codex.exe' : 'codex');
  vi.spyOn(binaries, 'resolveCodexBinary').mockImplementation((_configured, env) =>
    binaries.binarySearchPath(env).some(value => value.includes(installed)) ? fakeCodex : null);
  const run = vi.fn(async (_file: string, args: string[]) =>
    ({ code: 0, stdout: args.includes('--version') ? '9.9.9' : 'Logged in', stderr: '', timedOut: false }));
  const readRegistryPath = vi.fn(async () => [installed]);
  hub = new CoreHub({ home, dataDir, claudeCommand: ['fake-claude'], agyCommand: ['fake-agy'], setup: { run, readRegistryPath } });
  await hub.start();
  const client = await connect();
  const { providers } = await client.next('snapshot');
  expect(providers.find(p => p.provider === 'codex')?.available).toBe(false);
  client.inbox.length = 0;
  client.send({ type: 'ctlSetupDetect', requestId: 1 });
  const { setup } = await client.next('ctlReply');
  expect(setup?.find(s => s.provider === 'codex')).toMatchObject({ installed: true, version: '9.9.9', signIn: 'signed-in' });
  expect(run.mock.calls.some(call => call[0] === fakeCodex)).toBe(true);
  expect(readRegistryPath).toHaveBeenCalledTimes(1);
  expect((await client.next('providers')).providers.find(p => p.provider === 'codex')?.available).toBe(true);
});

test('setup detection with the registry PATH refresh off (E2E) never reads the registry', async () => {
  const run = vi.fn(async () => ({ code: 0, stdout: '1.0.0', stderr: '', timedOut: false }));
  const readRegistryPath = vi.fn(async () => [join(dataDir, 'host-bin')]);
  hub = new CoreHub({ home, dataDir, claudeCommand: ['fake-claude'], setup: { run, readRegistryPath, registryPath: false } });
  await hub.start();
  const client = await connect();
  await client.next('snapshot');
  client.send({ type: 'ctlSetupDetect', requestId: 1 });
  const { setup } = await client.next('ctlReply');
  expect(setup).toHaveLength(3);
  expect(readRegistryPath).not.toHaveBeenCalled();
});

test('stop aborts in-flight setup probes', async () => {
  const signals: AbortSignal[] = [];
  const run = vi.fn((_file: string, _args: string[], _timeout: number, signal?: AbortSignal) => {
    signals.push(signal!);
    return new Promise<{ code: null; stdout: string; stderr: string; timedOut: boolean }>(resolve =>
      signal?.addEventListener('abort', () => resolve({ code: null, stdout: '', stderr: '', timedOut: false })));
  });
  hub = new CoreHub({ home, dataDir, claudeCommand: ['fake-claude'], setup: { run, readRegistryPath: async () => [] } });
  await hub.start();
  const client = await connect();
  await client.next('snapshot');
  client.send({ type: 'ctlSetupDetect', requestId: 1 });
  await vi.waitFor(() => expect(signals.length).toBeGreaterThan(0));
  await hub.stop();
  expect(signals.every(signal => signal.aborted)).toBe(true);
});

test('login open without a binary is cli-not-found', async () => {
  vi.spyOn(binaries, 'resolveCodexBinary').mockReturnValue(null);
  const { client } = await termHub();
  client.send({ type: 'ctlTermOpen', requestId: 1, open: { kind: 'login', provider: 'codex' }, cols: 80, rows: 24 });
  expect(await client.next('ctlReply')).toMatchObject({ ok: false, error: 'cli-not-found' });
  expect(ptyMock.ptys).toHaveLength(0);
});

test('install without a verified launch is setup-unavailable', async () => {
  vi.spyOn(await import('../src/onboarding/cliSetup'), 'installLaunch').mockReturnValueOnce(null);
  const { client } = await termHub();
  client.send({ type: 'ctlTermOpen', requestId: 1, open: { kind: 'install', provider: 'codex' }, cols: 80, rows: 24 });
  expect(await client.next('ctlReply')).toMatchObject({ ok: false, error: 'setup-unavailable' });
  expect(ptyMock.ptys).toHaveLength(0);
});
