import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { ConvLine, ServerMsg } from '../../shared/types';
import { AgyUsagePoller, runAgyUsage } from './agyUsage';
import { installBridge, uninstallBridge } from './bridge/statusline';
import { DailyTokens } from './daily';
import { paths } from './paths';
import { loadSettings, parseSettings, saveSettings } from './settings';
import { Store } from './store';
import { DashboardWatcher, localDay } from './watcher';

interface Options { home: string; port: number; dataDir: string; installBridge: boolean; distDir?: string; devOrigins?: boolean }
const defaultDist = fileURLToPath(new URL('../../web/dist/', import.meta.url));
const portInUse = 'Port 4317 kullanımda';
// SIGHUP = console window closed, SIGBREAK = Ctrl+Break on Windows. Windows kills
// the process a few seconds after a console close, so shutdown is bounded.
const shutdownSignals = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const;
const shutdownTimeoutMs = 8000;
const wsCloseTimeoutMs = 1000;
const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.webp': 'image/webp',
};

async function serve(dist: string, req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }
  let handle;
  try {
    const url = decodeURIComponent((req.url ?? '').split('?')[0]);
    const parts = (url === '/' ? '/index.html' : url).slice(1).split('/');
    if (!url.startsWith('/') || parts.some(s => !s || /[. ]$|[\\:\x00-\x1f]/.test(s) ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s))) {
      res.writeHead(404).end();
      return;
    }
    const root = await realpath(dist);
    const file = await realpath(path.join(root, ...parts));
    const rel = path.relative(root, file);
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      res.writeHead(404).end();
      return;
    }
    handle = await open(file, 'r');
    if (!(await handle.stat()).isFile()) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': contentTypes[path.extname(file)] ?? 'application/octet-stream' });
    if (req.method === 'HEAD') res.end();
    else await pipeline(handle.createReadStream(), res);
  } catch {
    if (!res.headersSent && !res.destroyed) res.writeHead(404).end();
    else res.destroy();
  } finally { await handle?.close(); }
}

function send(socket: WebSocket, message: ServerMsg) {
  if (socket.readyState !== WebSocket.OPEN) return;
  // A stalled terminal must not retain a growing queue of transcript frames.
  if (socket.bufferedAmount > 4 * 1024 * 1024) { socket.terminate(); return; }
  try { socket.send(JSON.stringify(message), error => { if (error) socket.terminate(); }); }
  catch { socket.terminate(); }
}

function lowerBound(lines: ConvLine[], seq: number) {
  let lo = 0, hi = lines.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (lines[mid].seq < seq) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const pageSize = 500;
// Without beforeSeq this is the latest page and replaces the client's view (reset).
function page(socket: WebSocket, targetId: string, lines: ConvLine[], beforeSeq?: number, requestId?: number) {
  const older = beforeSeq !== undefined;
  const end = older ? lowerBound(lines, beforeSeq) : lines.length;
  const start = Math.max(0, end - pageSize);
  send(socket, { type: 'conv', targetId, lines: lines.slice(start, end), older, reset: !older, hasMore: start > 0, requestId });
}

export async function startServer(opts: Options) {
  const home = path.resolve(opts.home);
  const roots = paths(home);
  const backup = path.join(opts.dataDir, 'statusline.ps1.bak');
  const settingsFile = path.join(opts.dataDir, 'settings.json');
  const abort = new AbortController();
  const http = createServer((req, res) => {
    if (!ready) { res.writeHead(503).end(); return; }
    void serve(opts.distDir ?? defaultDist, req, res).catch(() => res.destroy());
  });
  const ws = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const connections = new Set<Socket>();
  http.on('connection', socket => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
  });
  const subscriptions = new Map<WebSocket, Map<string, number>>();
  let ready = false;
  let owner = false;
  let daily: DailyTokens | undefined;
  const store = new Store(() => daily?.last7(localDay(Date.now())) ?? []);
  let watcher: DashboardWatcher | undefined;
  let poller: AgyUsagePoller | undefined;
  let tick: NodeJS.Timeout | undefined;
  let closing: Promise<void> | undefined;

  function broadcast(message: ServerMsg) {
    if (!ready) return;
    for (const client of ws.clients) send(client, message);
  }

  function stream(targetId: string, reset: boolean) {
    if (!ready) return;
    const target = watcher?.targets.get(targetId);
    if (!target) return;
    let lines: ConvLine[] | undefined;
    let files: ReturnType<typeof target.model.diffs> | undefined;
    for (const [client, cursors] of subscriptions) {
      const seq = cursors.get(targetId);
      if (seq === undefined || client.readyState !== WebSocket.OPEN) continue;
      lines ??= target.model.conv();
      // reset: the transcript was replaced or lines at or below the cursor changed in place.
      if (reset) page(client, targetId, lines);
      else {
        const first = lowerBound(lines, seq + 1);
        for (let i = first; i < lines.length && client.readyState === WebSocket.OPEN; i += pageSize) {
          send(client, { type: 'conv', targetId, lines: lines.slice(i, i + pageSize), older: false, reset: false, hasMore: i > 0 });
        }
      }
      cursors.set(targetId, lines.at(-1)?.seq ?? -1);
      files ??= target.model.diffs();
      send(client, { type: 'diff', targetId, files });
    }
  }

  async function initialize() {
    try {
      http.listen(opts.port, '127.0.0.1');
      await once(http, 'listening');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        console.error(portInUse);
        throw new Error(portInUse, { cause: error });
      }
      throw error;
    }
    abort.signal.throwIfAborted();
    if (opts.installBridge) owner = (await installBridge(roots.statuslinePs1, roots.claudeStatuslineDir, backup)).owner;
    abort.signal.throwIfAborted();
    daily = new DailyTokens(path.join(opts.dataDir, 'daily-tokens.json'));
    let settings = loadSettings(settingsFile);
    store.applySettings(settings);
    watcher = new DashboardWatcher(roots, home, store, daily, stream);
    await watcher.start(abort.signal);
    abort.signal.throwIfAborted();
    const sources = watcher;
    poller = new AgyUsagePoller({ run: () => runAgyUsage(abort.signal), onResult: agy => store.setLimits({ agy }) });
    const usage = poller;
    const configure = () => {
      usage.configure(settings.agyIntervalMin, settings.agyOnlyWhenRunning);
      usage.setAgyRunning(sources.agyRunning(settings.stuckMinutes));
    };
    configure();
    tick = setInterval(() => {
      store.tick(Date.now());
      sources.publishDaily();
      usage.setAgyRunning(sources.agyRunning(settings.stuckMinutes));
    }, 5000);

    function receive(client: WebSocket, cursors: Map<string, number>, data: RawData) {
      if (!ready) return;
      const msg: unknown = JSON.parse(data.toString());
      if (!msg || typeof msg !== 'object' || !('type' in msg)) return;
      if (msg.type === 'refreshAgy') {
        void usage.refresh().catch(error => console.error('agy:', error));
      } else if (msg.type === 'settings' && 'settings' in msg) {
        const next = parseSettings(msg.settings, 'reject');
        saveSettings(settingsFile, next);
        settings = next;
        store.applySettings(next);
        store.tick(Date.now());
        configure();
      } else if ('targetId' in msg && typeof msg.targetId === 'string') {
        const id = msg.targetId;
        if (msg.type === 'unsubscribe') { cursors.delete(id); return; }
        const target = sources.targets.get(id);
        if (msg.type === 'subscribe') {
          if (!cursors.has(id) && cursors.size >= 64) { client.close(1008); return; }
          const lines = target?.model.conv() ?? [];
          cursors.set(id, lines.at(-1)?.seq ?? -1);
          page(client, id, lines);
          send(client, { type: 'diff', targetId: id, files: target?.model.diffs() ?? [] });
        } else if (msg.type === 'older' && 'beforeSeq' in msg &&
            typeof msg.beforeSeq === 'number' && Number.isSafeInteger(msg.beforeSeq)) {
          page(client, id, target?.model.conv() ?? [], msg.beforeSeq,
            'requestId' in msg && typeof msg.requestId === 'number' ? msg.requestId : undefined);
        }
      }
    }
    ws.on('connection', client => {
      const cursors = new Map<string, number>();
      subscriptions.set(client, cursors);
      client.on('error', () => client.terminate());
      client.once('close', () => subscriptions.delete(client));
      client.on('message', (data, binary) => {
        if (binary) return;
        try { receive(client, cursors, data); }
        catch (error) {
          if (!(error instanceof SyntaxError || error instanceof RangeError)) console.error('WebSocket:', error);
        }
      });
      send(client, store.snapshot());
    });
    const address = http.address();
    if (!address || typeof address === 'string') throw new Error('Missing TCP address');
    // Only pages served by this server may connect: any other site, including another
    // local app on a different port, must not read transcripts or write settings.
    // Vite origins are accepted only in development. Non-browser clients can omit Origin.
    const origins = new Set([`http://127.0.0.1:${address.port}`, `http://localhost:${address.port}`].map(o => new URL(o).origin));
    const devOrigins = opts.devOrigins ? new Set(['http://localhost:5173', 'http://127.0.0.1:5173']) : undefined;
    http.on('upgrade', (req, socket, head) => {
      if (!ready || req.url !== '/ws') { socket.destroy(); return; }
      const origin = req.headers.origin;
      if (origin !== undefined && !devOrigins?.has(origin)) {
        let allowed = false;
        try { allowed = origins.has(new URL(origin).origin); } catch { /* malformed or "null" */ }
        if (!allowed) { socket.destroy(); return; }
      }
      ws.handleUpgrade(req, socket, head, client => ws.emit('connection', client));
    });
    store.on('msg', broadcast);
    ready = true;
    return address.port;
  }

  // A signal can arrive at any await, including while the bridge acquires its
  // lock. Release resources only after initialization has recorded ownership.
  const starting = initialize();
  async function dispose() {
    await starting.catch(() => {});
    const errors: unknown[] = [];
    async function attempt(fn: () => unknown) {
      try { await fn(); } catch (error) { errors.push(error); }
    }
    clearInterval(tick);
    store.off('msg', broadcast);
    // Restore the user's statusline first: a console close leaves only seconds.
    if (owner) await attempt(() => uninstallBridge(roots.statuslinePs1, backup));
    await attempt(() => poller?.stop());
    await attempt(() => watcher?.close());
    await attempt(() => daily?.save());
    await attempt(async () => {
      let timer: NodeJS.Timeout | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          timer = setTimeout(resolve, wsCloseTimeoutMs);
          ws.close(error => error ? reject(error) : resolve());
          for (const client of ws.clients) client.close();
        });
      } finally {
        clearTimeout(timer);
      }
    });
    for (const client of ws.clients) await attempt(() => client.terminate());
    // Also cover incomplete HTTP requests and upgrades whose WS shutdown failed.
    for (const socket of connections) await attempt(() => socket.destroy());
    subscriptions.clear();
    // Keep the port reserved until restoration and persistence have finished.
    if (http.listening) await attempt(() => new Promise<void>((resolve, reject) => {
      http.close(error => error ? reject(error) : resolve());
      http.closeAllConnections();
    }));
    for (const name of shutdownSignals) process.off(name, signal);
    if (errors.length) throw new AggregateError(errors, 'Dashboard shutdown failed');
  }
  function close() {
    ready = false;
    abort.abort();
    return closing ??= dispose();
  }
  let signaled = false;
  function signal(name: NodeJS.Signals) {
    if (signaled) {
      console.error(`${name}: forcing exit`);
      process.exit(1);
      return;
    }
    signaled = true;
    // Kept referenced: a stalled shutdown with no other handles must still exit 1
    // here rather than drain silently. Cleared before the normal exit below.
    const timer = setTimeout(() => {
      console.error('Shutdown timed out: forcing exit');
      process.exit(1);
    }, shutdownTimeoutMs);
    void close().then(() => undefined, error => { console.error(error); return 1; }).then(code => {
      clearTimeout(timer);
      process.exit(code);
    });
  }
  for (const name of shutdownSignals) process.on(name, signal);
  try {
    const port = await starting;
    abort.signal.throwIfAborted();
    return { store, port, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Same file after resolving junctions/symlinks; drive letter and case insensitive on win32. */
export function sameFile(a: string, b: string, platform = process.platform) {
  try {
    const [x, y] = [realpathSync(path.resolve(a)), realpathSync(path.resolve(b))];
    return platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
  } catch { return false; }
}

if (process.argv[1] && sameFile(process.argv[1], fileURLToPath(import.meta.url))) {
  const home = homedir();
  const devOrigins = process.env.npm_lifecycle_event === 'dev:server' && process.argv[2] === '--dev-origins';
  void startServer({ home, port: 4317, dataDir: paths(home).dataDir, installBridge: true, devOrigins }).catch(error => {
    if (error instanceof Error && error.name === 'AbortError') return;
    if (!(error instanceof Error && error.message === portInUse)) console.error(error);
    process.exitCode = 1;
  });
}
