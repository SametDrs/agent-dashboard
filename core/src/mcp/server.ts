import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { isJsonContentType } from '@modelcontextprotocol/sdk/shared/mediaType.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

export interface McpLease {
  readonly url: string;
  readonly bearerToken: string;
  readonly signal: AbortSignal;
  revoke(): Promise<void>;
}

export interface SessionMcpServer {
  issue(parentId: string, generation: number): McpLease;
  close(): Promise<void>;
}

const LOOPBACK = '127.0.0.1';
const MAX_BODY_BYTES = 128 * 1024;
const MAX_SESSIONS_PER_LEASE = 4;
const CLOSE_SOCKET_STATUSES = new Set([400, 401, 403, 404, 413, 417]);

type Transport = WebStandardStreamableHTTPServerTransport;

interface LeaseState {
  parentId: string;
  generation: number;
  secret: Buffer;
  abort: AbortController;
  sessions: Map<string, Transport>;
  transports: Set<Transport>;
  responses: Set<ServerResponse>;
  revoke(): Promise<void>;
}

function bearer(values: string[] | undefined): Buffer | undefined {
  if (values?.length !== 1) return;
  const match = /^Bearer ([a-f0-9]{64})$/i.exec(values[0]);
  if (match) return Buffer.from(match[1]);
}

async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Leave the socket writable on overflow so the client can receive the 413.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function respond(res: ServerResponse, response: Response): Promise<void> {
  const body = response.body;
  try {
    if (res.destroyed) {
      await body?.cancel();
      return;
    }
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (!body) {
      res.end();
      return;
    }
    res.flushHeaders();
    if (res.destroyed) await body.cancel();
    else await pipeline(body as ReadableStream<Uint8Array>, res);
  } catch (error) {
    // Pipeline cancels a body it has acquired. Cancel here as well if writing
    // headers failed before the pipeline could take ownership.
    await body?.cancel().catch(() => {});
    throw error;
  }
}

async function waitForAll(work: Promise<void>[]): Promise<void> {
  const results = await Promise.allSettled(work);
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
}

const requestSignals = new AsyncLocalStorage<AbortSignal>();

export function mcpRequestSignal(): AbortSignal | undefined {
  return requestSignals.getStore();
}

function destroySoon(socket: Duplex): void {
  setTimeout(() => socket.destroy(), 50).unref();
}

export async function startSessionMcpServer(
  register: (server: McpServer, parentId: string, generation: number, signal: AbortSignal) => void,
): Promise<SessionMcpServer> {
  const routes = new Map<string, LeaseState>();
  const closingSockets = new WeakSet<Duplex>();
  const pendingRequests = new WeakMap<Duplex, Promise<void>>();
  const activeResponses = new WeakMap<Duplex, ServerResponse>();
  const revocations = new Set<Promise<void>>();
  let closePromise: Promise<void> | undefined;
  let host: string;

  function closeAfterResponse(socket: Duplex, res: ServerResponse): void {
    closingSockets.add(socket);
    res.setHeader('Connection', 'close');
    res.once('finish', () => destroySoon(socket));
  }

  function reject(req: IncomingMessage, res: ServerResponse, status: number): void {
    closeAfterResponse(req.socket, res);
    if (status === 401) res.setHeader('WWW-Authenticate', 'Bearer');
    if (status === 405) res.setHeader('Allow', 'GET, POST, DELETE');
    res.writeHead(status).end();
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Only the issued numeric authority is valid, including for DNS rebinding.
    const headers = req.headersDistinct;
    if (headers.host?.length !== 1 || headers.host[0] !== host || headers.origin !== undefined) {
      reject(req, res, 403);
      return;
    }
    const supplied = bearer(headers.authorization);
    if (!supplied) return reject(req, res, 401);
    const path = req.url ?? '';
    const lease = routes.get(path);
    if (!lease) return reject(req, res, 404);
    if (supplied.length !== lease.secret.length || !timingSafeEqual(supplied, lease.secret)) {
      return reject(req, res, 401);
    }

    const sessionIds = headers['mcp-session-id'];
    if (sessionIds && (sessionIds.length !== 1 || !sessionIds[0])) return reject(req, res, 400);
    const sessionId = sessionIds?.[0];
    const session = sessionId ? lease.sessions.get(sessionId) : undefined;
    if (sessionId && !session) return reject(req, res, 404);

    const method = req.method;
    if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') return reject(req, res, 405);
    const lengths = headers['content-length'];
    if (lengths) {
      if (lengths.length !== 1 || !/^\d+$/.test(lengths[0])) return reject(req, res, 400);
      if (Number(lengths[0]) > MAX_BODY_BYTES) return reject(req, res, 413);
    }
    if (headers.expect) {
      if (headers.expect.length !== 1 || headers.expect[0].toLowerCase() !== '100-continue') {
        return reject(req, res, 417);
      }
      res.writeContinue();
    }

    let body: unknown;
    if (method === 'POST' || lengths || headers['transfer-encoding']) {
      const bytes = await readBody(req);
      // A parser error or timeout may have ended the socket while the body was read.
      if (res.destroyed || closingSockets.has(req.socket)) return;
      // Keep body readers off the open response set so they can return 404 if
      // the lease is revoked before the request reaches MCP.
      if (routes.get(path) !== lease || lease.abort.signal.aborted) return reject(req, res, 404);
      if (!bytes) return reject(req, res, 413);
      if (method === 'POST') {
        try {
          body = JSON.parse(bytes.toString('utf8'));
        } catch {
          return reject(req, res, 400);
        }
      }
    }
    if (sessionId && lease.sessions.get(sessionId) !== session) return reject(req, res, 404);

    // Pass protocol headers to the SDK without exposing the lease credential to tools.
    const sdkHeaders = new Headers();
    for (const name of ['accept', 'content-type', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']) {
      for (const value of headers[name] ?? []) sdkHeaders.append(name, value);
    }
    const request = new Request(`http://${host}${path}`, { method, headers: sdkHeaders });
    if (!session) {
      if (method !== 'POST' || !isInitializeRequest(body)) return reject(req, res, 400);
      const accept = sdkHeaders.get('accept');
      if (!accept?.includes('application/json') || !accept.includes('text/event-stream')) {
        return reject(req, res, 406);
      }
      if (!isJsonContentType(sdkHeaders.get('content-type'))) return reject(req, res, 415);
      if (lease.transports.size >= MAX_SESSIONS_PER_LEASE) return reject(req, res, 429);
    }

    lease.responses.add(res);
    res.once('close', () => lease.responses.delete(res));

    async function serve(transport: Transport): Promise<void> {
      const disconnected = new AbortController();
      const cancel = () => { if (!res.writableFinished) disconnected.abort(); };
      res.once('close', cancel);
      if (res.destroyed) cancel();
      try {
        const response = await requestSignals.run(disconnected.signal,
          () => transport.handleRequest(request, { parsedBody: body }));
        if (!res.destroyed && CLOSE_SOCKET_STATUSES.has(response.status)) {
          closeAfterResponse(req.socket, res);
        }
        await respond(res, response);
      } finally {
        res.off('close', cancel);
      }
    }

    if (session) return serve(session);

    // Register once per MCP session. A lease can reconnect with fresh SDK state,
    // while every session retains the same parent, generation and revocation signal.
    const mcp = new McpServer({ name: 'agent-dashboard', version: '1.0.0' });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: id => { lease.sessions.set(id, transport); },
    });
    lease.transports.add(transport);
    transport.onclose = () => {
      lease.transports.delete(transport);
      if (transport.sessionId) lease.sessions.delete(transport.sessionId);
    };
    try {
      register(mcp, lease.parentId, lease.generation, lease.abort.signal);
      if (lease.abort.signal.aborted || res.destroyed) return;
      await mcp.connect(transport);
      if (lease.abort.signal.aborted || res.destroyed) return;
      await serve(transport);
    } finally {
      if (!lease.abort.signal.aborted && (!transport.sessionId || (res.destroyed && !res.writableFinished))) {
        await transport.close();
      }
    }
  }

  function dispatch(req: IncomingMessage, res: ServerResponse): void {
    const socket = req.socket;
    async function run(): Promise<void> {
      if (socket.destroyed || res.destroyed || closingSockets.has(socket)) return;
      activeResponses.set(socket, res);
      const clearResponse = () => {
        if (activeResponses.get(socket) === res) activeResponses.delete(socket);
      };
      res.once('finish', clearResponse);
      res.once('close', clearResponse);
      try {
        await handle(req, res);
      } catch {
        if (res.destroyed) return;
        if (res.headersSent) res.destroy();
        else reject(req, res, 500);
      }
    }

    // A later pipelined request may already have been parsed when a body or
    // SDK response is rejected. Wait for the preceding request's outcome.
    const preceding = pendingRequests.get(socket);
    const pending = preceding ? preceding.then(run) : run();
    pendingRequests.set(socket, pending);
    const clear = () => {
      if (pendingRequests.get(socket) === pending) pendingRequests.delete(socket);
    };
    void pending.then(clear, clear);
  }

  // These deadlines cover incoming headers and bodies. SDK responses may wait
  // for a tool or keep an SSE connection open until the client or lease closes it.
  const http = createServer({ headersTimeout: 10_000, requestTimeout: 30_000 }, dispatch);
  http.maxConnections = 64;
  http.on('checkContinue', dispatch);
  http.on('checkExpectation', dispatch);
  http.on('clientError', (error: NodeJS.ErrnoException, socket) => {
    // Invalid framing can be rejected by Node before dispatch sees the headers.
    if (!socket.writable || error.code === 'ECONNRESET') {
      socket.destroy();
      return;
    }
    if (closingSockets.has(socket)) return;
    closingSockets.add(socket);
    const active = activeResponses.get(socket);
    if (active?.headersSent) {
      socket.destroy();
      return;
    }
    let status = '400 Bad Request';
    if (error.code === 'HPE_HEADER_OVERFLOW') status = '431 Request Header Fields Too Large';
    if (error.code === 'HPE_CHUNK_EXTENSIONS_OVERFLOW') status = '413 Payload Too Large';
    if (error.code === 'ERR_HTTP_REQUEST_TIMEOUT') status = '408 Request Timeout';
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => destroySoon(socket));
  });
  // Keep handling server errors after the listening promise has settled.
  http.on('error', () => {});
  function stopHttp(): Promise<void> {
    const stopped = new Promise<void>(resolve => http.close(() => resolve()));
    http.closeAllConnections();
    return stopped;
  }
  const listening = once(http, 'listening');
  http.listen(0, LOOPBACK);
  await listening;
  const address = http.address();
  if (!address || typeof address === 'string') {
    await stopHttp();
    throw new Error('Missing MCP listener address');
  }
  host = `${LOOPBACK}:${address.port}`;

  return {
    issue(parentId, generation) {
      if (closePromise) throw new Error('MCP server is closed');
      const path = `/mcp/${randomUUID()}`;
      const bearerToken = randomBytes(32).toString('hex');
      let revoking: Promise<void> | undefined;
      const lease: LeaseState = {
        parentId, generation, secret: Buffer.from(bearerToken), abort: new AbortController(),
        sessions: new Map(), transports: new Set(), responses: new Set(),
        revoke() {
          if (revoking) return revoking;
          let complete!: () => void;
          let fail!: (error: unknown) => void;
          revoking = new Promise<void>((resolve, reject) => { complete = resolve; fail = reject; });
          revocations.add(revoking);
          const pending = revoking;
          const forget = () => { revocations.delete(pending); };
          void pending.then(forget, forget);

          routes.delete(path);
          lease.secret.fill(0);
          void (async () => {
            lease.abort.abort();
            for (const response of lease.responses) response.destroy();
            lease.responses.clear();
            await waitForAll([...lease.transports].map(transport => transport.close()));
          })().then(complete, fail);
          return pending;
        },
      };
      routes.set(path, lease);
      return { url: `http://${host}${path}`, bearerToken, signal: lease.abort.signal, revoke: lease.revoke };
    },
    close() {
      if (closePromise) return closePromise;
      // Revoke synchronously so a body read that finishes later sees no route.
      for (const lease of [...routes.values()]) void lease.revoke();
      closePromise = waitForAll([stopHttp(), ...revocations]);
      return closePromise;
    },
  };
}
