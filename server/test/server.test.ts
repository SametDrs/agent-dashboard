import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { get, Server as HttpServer } from 'node:http';
import { connect as connectPipe, createServer as createPipeServer, type Server as PipeServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ClientMsg, ServerMsg } from '../../shared/types';
import * as bridge from '../src/bridge/statusline';
import { startServer } from '../src/index';
import { paths } from '../src/paths';
import { JsonlTail } from '../src/util/jsonlTail';
import { buildAgyDb, genRow, userStep } from './helpers/agyFixture';

vi.mock('../src/agyUsage', async importOriginal => ({
  ...await importOriginal<typeof import('../src/agyUsage')>(),
  runAgyUsage: vi.fn(async () => ''),
}));

let home: string;
let server: Awaited<ReturnType<typeof startServer>> | undefined;
let ipc: PipeServer | undefined;
let pipe: string;
const original = Buffer.from('\uFEFF$raw = [Console]::In.ReadToEnd()\r\nWrite-Output $raw\r\n');
const sockets: WebSocket[] = [];
const targetId = 'claude:worker';

async function put(file: string, contents: string | Buffer) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, contents);
}
function options() {
  return { home, port: 0, dataDir: join(home, 'data'), distDir: join(home, 'web', 'dist'), installBridge: true };
}
function row(text: string, date = new Date()) {
  return JSON.stringify({ type: 'user', timestamp: date.toISOString(), cwd: home, message: { content: text } }) + '\n';
}
function usage(id: string, date: Date) {
  return JSON.stringify({ type: 'assistant', timestamp: date.toISOString(),
    message: { id, usage: { input_tokens: 3, output_tokens: 2, cache_read_input_tokens: 90 } } }) + '\n';
}
async function connect() {
  const ws = new WebSocket(`ws://127.0.0.1:${server!.port}/ws`, { createConnection: () => connectPipe(pipe) });
  sockets.push(ws);
  const inbox: ServerMsg[] = [];
  let failure: Error | undefined;
  ws.on('message', bytes => inbox.push(JSON.parse(bytes.toString())));
  ws.on('error', error => { failure = error; });
  async function next<T extends ServerMsg['type']>(type: T, timeout = 2000) {
    await vi.waitFor(() => {
      if (failure) throw failure;
      expect(inbox.some(m => m.type === type), 'waiting for ' + type).toBe(true);
    }, { timeout, interval: 10 });
    return inbox.splice(inbox.findIndex(m => m.type === type), 1)[0] as Extract<ServerMsg, { type: T }>;
  }
  return { ws, next, inbox, send: (msg: ClientMsg) => ws.send(JSON.stringify(msg)) };
}
// Exercise the actual HTTP parser, WS upgrade and frames without an outbound TCP connection.
async function enableIpc() {
  const listen = vi.spyOn(HttpServer.prototype, 'listen');
  pipe = process.platform === 'win32' ? '\\\\.\\pipe\\' + home.split(/[\\/]/).pop() : join(home, 'http.sock');
  ipc = createPipeServer(socket => {
    const http = listen.mock.contexts.at(-1);
    if (http instanceof HttpServer && http.listening) http.emit('connection', socket);
    else socket.destroy();
  });
  const ready = once(ipc, 'listening');
  ipc.listen(pipe);
  await ready;
}
function request(path: string) {
  return new Promise<[number, string]>((resolve, reject) => {
    get({ socketPath: pipe, path, agent: false }, res => {
      let body = '';
      res.setEncoding('utf8').on('data', chunk => { body += chunk; });
      res.on('end', () => resolve([res.statusCode!, body])).on('error', reject);
    }).on('error', reject);
  });
}
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'dashboard-server-'));
  await put(paths(home).statuslinePs1, original);
});
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  try { await server?.close(); } finally {
    server = undefined;
    if (ipc) await new Promise<void>(resolve => ipc!.close(() => resolve()));
    ipc = undefined;
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  }
});

test('scans recent sources, links agents, streams complete UTF-8 lines and pages a shared history', async () => {
  await enableIpc();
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
  server = await startServer(options());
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
  expect(latest).toMatchObject({ older: false, hasMore: true });
  client.send({ type: 'older', targetId, beforeSeq: latest.lines[0].seq });
  const older = await client.next('conv');
  expect(older).toMatchObject({ older: true, hasMore: true });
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
  expect((await client.next('conv')).lines).toEqual([expect.objectContaining({ seq: 1005, text: 'split 🐾' })]);
  client.send({ type: 'unsubscribe', targetId });
  client.send({ type: 'settings', settings: { ...snap.settings, stuckMinutes: 12 } });
  expect((await client.next('settings')).settings.stuckMinutes).toBe(12);
  await appendFile(transcript, row('unsubscribed') + usage('c', today));
  expect((await client.next('daily')).daily.at(-1)?.claude).toBe(10);
  expect(client.inbox.some(m => m.type === 'conv')).toBe(false);
  await Promise.all([server.close(), server.close()]);
  expect(await readFile(roots.statuslinePs1)).toEqual(original);
  server = await startServer(options());
  const restarted = await (await connect()).next('snapshot');
  expect(restarted.settings.stuckMinutes).toBe(12);
  expect(restarted.daily.slice(-2).map(d => d.claude)).toEqual([5, 10]);
});

test('a bind failure leaves the first server and its bridge intact', async () => {
  server = await startServer(options());
  const installed = await readFile(paths(home).statuslinePs1);
  expect(installed).not.toEqual(original);
  const install = vi.spyOn(bridge, 'installBridge');
  const uninstall = vi.spyOn(bridge, 'uninstallBridge');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  await expect(startServer({ ...options(), port: server.port })).rejects.toThrow('Port 4317 kullanımda');
  expect(log).toHaveBeenCalledWith('Port 4317 kullanımda');
  expect(install).not.toHaveBeenCalled();
  expect(uninstall).not.toHaveBeenCalled();
  expect(await readFile(paths(home).statuslinePs1)).toEqual(installed);
  await server.close();
  expect(uninstall).toHaveBeenCalledTimes(1);
  expect(await readFile(paths(home).statuslinePs1)).toEqual(original);
});

test('a signal during install waits for ownership, restores once, and releases listeners', async () => {
  const realInstall = bridge.installBridge;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const install = vi.spyOn(bridge, 'installBridge').mockImplementation(async (...args) => {
    await gate;
    return realInstall(...args);
  });
  const uninstall = vi.spyOn(bridge, 'uninstallBridge');
  const before = process.listenerCount('SIGTERM');
  const starting = startServer(options());
  try {
    await vi.waitFor(() => expect(install).toHaveBeenCalledOnce());
    process.emit('SIGTERM', 'SIGTERM');
    process.emit('SIGINT', 'SIGINT');
  } finally { release(); }
  await expect(starting).rejects.toThrow();
  expect(uninstall).toHaveBeenCalledTimes(1);
  expect(await readFile(paths(home).statuslinePs1)).toEqual(original);
  expect(process.listenerCount('SIGTERM')).toBe(before);
});

test('serves assets inside dist, returns 404 for a missing build or escaped path, and respects nonownership', async () => {
  await enableIpc();
  vi.spyOn(bridge, 'installBridge').mockResolvedValue({ installed: false, owner: false });
  const uninstall = vi.spyOn(bridge, 'uninstallBridge');
  server = await startServer(options());
  expect((await request('/'))[0]).toBe(404);
  const dist = options().distDir;
  await put(join(dist, 'index.html'), 'fixture index');
  await put(join(dist, 'assets', 'main.js'), 'fixture asset');
  await put(join(home, 'web', 'outside.txt'), 'private fixture');
  expect(await request('/')).toEqual([200, 'fixture index']);
  expect(await request('/assets/main.js?v=1')).toEqual([200, 'fixture asset']);
  for (const path of ['/../outside.txt', '/%2e%2e%2foutside.txt', '/..%5coutside.txt', '/bad%']) {
    expect((await request(path))[0]).toBe(404);
  }
  await server.close();
  expect(uninstall).not.toHaveBeenCalled();
});

test('rejects a static asset reached through a directory junction outside dist', async ctx => {
  const dist = options().distDir;
  await put(join(home, 'outside', 'file.txt'), 'outside');
  await mkdir(dist, { recursive: true });
  try { await symlink(join(home, 'outside'), join(dist, 'linked'), 'junction'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return ctx.skip();
    throw error;
  }
  await enableIpc();
  server = await startServer(options());
  expect((await request('/linked/file.txt'))[0]).toBe(404);
});

test('an append during the initial scan reaches the same history and daily cache once', async () => {
  await enableIpc();
  const file = join(paths(home).claudeProjects, 'demo', 'race.jsonl');
  const today = new Date();
  await put(file, row('baseline') + usage('a', today));
  server = await startServer(options());
  await server.close();
  const readNew = JsonlTail.prototype.readNew;
  vi.spyOn(JsonlTail.prototype, 'readNew').mockImplementationOnce(async function (this: JsonlTail) {
    await appendFile(file, row('racing append') + usage('b', today));
    const rows = await readNew.call(this);
    await appendFile(file, row('after read') + usage('c', today));
    return rows;
  });
  server = await startServer(options());
  await vi.waitFor(() => expect(server!.store.snapshot().daily.at(-1)?.claude).toBe(15));
  const client = await connect();
  await client.next('snapshot');
  client.send({ type: 'subscribe', targetId: 'claude:race' });
  expect((await client.next('conv')).lines.map(l => l.text)).toEqual(['baseline', 'racing append', 'after read']);
});

test('shutdown finishes remaining cleanup when bridge restoration reports an error', async () => {
  const count = process.listenerCount('SIGTERM');
  server = await startServer(options());
  const port = server.port;
  const restore = bridge.uninstallBridge;
  vi.spyOn(bridge, 'uninstallBridge').mockImplementationOnce(async (...args) => {
    await restore(...args);
    throw new Error('fixture restoration failure');
  });
  const closing = server.close();
  expect(server.close()).toBe(closing);
  await expect(closing).rejects.toThrow();
  server = undefined;
  expect(process.listenerCount('SIGTERM')).toBe(count);
  expect(await readFile(join(options().dataDir, 'daily-tokens.json'), 'utf8')).toBe('{}');
  server = await startServer({ ...options(), port });
});
