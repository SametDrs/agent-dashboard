import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ClientMsg, ServerMsg } from '../../shared/types';
import * as bridge from '../src/bridge/statusline';
import { CoreHub } from '../src/hub';
import { paths } from '../src/paths';
import { JsonlTail } from '../src/util/jsonlTail';
import { DatabaseSync } from '../src/util/sqlite';
import { localDay } from '../src/watcher';
import { aiStep, buildAgyDb, errStep, genRow, userStep, type FixtureStep } from './helpers/agyFixture';
import { memoryClient } from './helpers/memoryClient';

vi.mock('../src/agyUsage', async importOriginal => ({
  ...await importOriginal<typeof import('../src/agyUsage')>(),
  runAgyUsage: vi.fn(async () => ''),
}));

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
function row(text: string, date = new Date()) {
  return JSON.stringify({ type: 'user', timestamp: date.toISOString(), cwd: home, message: { content: text } }) + '\n';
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
beforeEach(async () => {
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
    expect(snap.settings).toMatchObject({ language: 'en', statuslineBridge: false, projectsRoot: '' });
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
  expect((await (await connect()).next('snapshot')).settings).toMatchObject({ language: 'en', statuslineBridge: false, projectsRoot: '' });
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
