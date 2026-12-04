import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair, Readable } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { afterEach, expect, test, vi } from 'vitest';
import { CoreHub } from '../src/hub';
import * as mcpServer from '../src/mcp/server';
import { mcpRequestSignal, startSessionMcpServer, type McpLease } from '../src/mcp/server';
import { memoryClient } from './helpers/memoryClient';

vi.mock('node:http', async importOriginal => {
  const http = await importOriginal<typeof import('node:http')>();
  return { ...http, createServer: vi.fn(http.createServer) };
});

afterEach(() => vi.mocked(createServer).mockClear());

const toolCall = JSON.stringify({
  jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'scope', arguments: {} },
});
const initialize = JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-03-26', clientInfo: { name: 'loopback-test', version: '1.0.0' }, capabilities: {} },
});

type TestHeaders = Record<string, string | string[] | number | undefined>;

function listenerFor(url: string | URL) {
  const address = new URL(url);
  const listener = vi.mocked(createServer).mock.results.map(({ value }) => value).find(server => {
    const bound = server.address();
    return bound && typeof bound !== 'string' && bound.port === Number(address.port);
  });
  if (!listener) throw new Error('Expected a listening MCP server');
  return listener;
}

function openRequest(url: string | URL, method: string, headers: TestHeaders, signal?: AbortSignal, realTcp = false) {
  let disconnect = () => outgoing.destroy();
  const rawHeaders = Object.entries(headers).flatMap(([name, value]) => {
    if (value === undefined) return [];
    return Array.isArray(value) ? value.flatMap(item => [name, item]) : [name, String(value)];
  });
  if (!Object.keys(headers).some(name => name.toLowerCase() === 'host')) rawHeaders.push('Host', new URL(url).host);
  const outgoing = request(url, {
    method, headers: rawHeaders, signal, agent: realTcp ? false : undefined,
    // Drive Node's real HTTP parser where the sandbox denies TCP connects.
    createConnection: realTcp ? undefined : () => {
      const [client, peer] = duplexPair();
      listenerFor(url).emit('connection', peer);
      disconnect = () => { peer.destroy(); return outgoing.destroy(); };
      return client;
    },
  });
  const response = new Promise<IncomingMessage>((resolve, reject) => {
    outgoing.once('response', resolve);
    outgoing.once('error', reject);
  });
  return { outgoing, response, disconnect: () => disconnect() };
}

function auth(lease: McpLease) {
  return `Bearer ${lease.bearerToken}`;
}

function postHeaders(lease: McpLease, sessionId?: string): TestHeaders {
  return {
    authorization: auth(lease), 'mcp-session-id': sessionId,
    accept: 'application/json, text/event-stream', 'content-type': 'application/json',
  };
}

async function status(url: string, method: string, headers: TestHeaders, body?: string) {
  const { outgoing, response } = openRequest(url, method, headers);
  outgoing.end(body);
  const incoming = await response;
  incoming.resume();
  return incoming.statusCode;
}

async function connect(lease: McpLease) {
  const client = new Client({ name: 'loopback-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(lease.url), {
    requestInit: { headers: { authorization: auth(lease) } },
    async fetch(input, init) {
      const { outgoing, response } = openRequest(
        input, init?.method ?? 'GET', Object.fromEntries(new Headers(init?.headers)), init?.signal ?? undefined,
      );
      outgoing.end(init?.body);
      const incoming = await response;
      const code = incoming.statusCode!;
      const headers = new Headers();
      for (const [name, values] of Object.entries(incoming.headersDistinct)) {
        for (const value of values ?? []) headers.append(name, value);
      }
      const body = code === 204 ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
      return new Response(body, { status: code, headers });
    },
  });
  try {
    await client.connect(transport, { timeout: 2_000 });
  } catch (error) {
    await client.close();
    throw error;
  }
  return { client, transport, sessionId: transport.sessionId! };
}

async function openStream(lease: McpLease, sessionId: string, realTcp = false) {
  const { outgoing, response } = openRequest(lease.url, 'GET', {
    authorization: auth(lease), 'mcp-session-id': sessionId, accept: 'text/event-stream',
  }, undefined, realTcp);
  outgoing.end();
  return response;
}

function watchDisconnect(stream: IncomingMessage) {
  stream.on('error', () => {});
  const closed = new Promise<void>(resolve => stream.once('close', resolve));
  stream.resume();
  return closed;
}

test('real MCP lease revocation cancels MCP reservations and hub.stop closes the listener', async () => {
  const leases: McpLease[] = [];
  const start = startSessionMcpServer;
  const spy = vi.spyOn(mcpServer, 'startSessionMcpServer').mockImplementation(async register => {
    const server = await start(register);
    return { ...server, issue(parentId, generation) {
      const lease = server.issue(parentId, generation);
      leases.push(lease);
      return lease;
    } };
  });
  const home = await mkdtemp(join(tmpdir(), 'dashboard-mcp-hub-'));
  const helper = join(__dirname, 'helpers', 'fakeClaude.mjs');
  const fixture = join(__dirname, 'fixtures', 'claude-stream', 'new-session.ndjson');
  const hub = new CoreHub({ home, dataDir: join(home, 'data'), claudeCommand: [process.execPath, helper, '--fixture', fixture] });
  const renderer = memoryClient();
  const snapshot = () => hub.store.snapshot();
  async function createParent(requestId: number) {
    renderer.push({ type: 'ctlCreate', requestId, provider: 'claude', cwd: home, model: null, effort: null, permissionMode: 'ask' });
    let id: string | undefined;
    await vi.waitFor(() => {
      const reply = renderer.received.find(message => message.type === 'ctlReply' && message.requestId === requestId);
      id = reply?.type === 'ctlReply' ? reply.sessionId : undefined;
      expect(snapshot().controlled).toContainEqual(expect.objectContaining({ id, status: 'idle' }));
    });
    return id!;
  }
  try {
    await hub.start();
    hub.attach(renderer.client);
    renderer.push({ type: 'settings', settings: { ...snapshot().settings, spawnApprovalMode: 'always' } });
    const parentId = await createParent(1);
    const lease = leases[0];
    const { client } = await connect(lease);
    try {
      expect((await client.listTools()).tools).toHaveLength(5);
      const reply = await client.callTool({ name: 'spawn_agent', arguments: { role: 'reviewer', task: 'Review the patch' } });
      const agentId = (reply.structuredContent as { id?: string } | undefined)?.id;
      expect(reply.structuredContent).toEqual({ id: expect.any(String), state: 'pending-approval' });
      renderer.push({ type: 'ctlRoleSpawn', requestId: 2, sessionId: parentId, role: 'reviewer', task: 'Renderer review' });
      await vi.waitFor(() => expect(renderer.received).toContainEqual(expect.objectContaining({ type: 'ctlReply', requestId: 2, ok: true })));
      await lease.revoke();
      expect(snapshot().controlled).toContainEqual(expect.objectContaining({ id: parentId, orchestration: 'local-server-unavailable' }));
      expect(snapshot().agentRuns).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: agentId, state: 'cancelled', error: 'cancelled' }),
        expect.objectContaining({ taskPreview: 'Renderer review', state: 'pending-approval' }),
      ]));
    } finally {
      await client.close();
    }
    await createParent(3);
    const active = leases[1];
    const listener = listenerFor(active.url);
    await hub.stop();
    expect(active.signal.aborted).toBe(true);
    expect(listener.address()).toBeNull();
  } finally {
    spy.mockRestore();
    await hub.stop();
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

function rawPost(lease: McpLease, headers: string[], body = '') {
  const { pathname, host } = new URL(lease.url);
  return [
    `POST ${pathname} HTTP/1.1`, `Host: ${host}`, 'Accept: application/json, text/event-stream',
    'Content-Type: application/json', ...headers, '', body,
  ].join('\r\n');
}

async function rawExchange(lease: McpLease, bytes: string): Promise<string> {
  const [client, peer] = duplexPair();
  client.setEncoding('utf8');
  let output = '';
  client.on('data', chunk => { output += chunk; });
  try {
    const ended = once(client, 'end', { signal: AbortSignal.timeout(2_000) });
    listenerFor(lease.url).emit('connection', peer);
    client.write(bytes);
    await ended;
    return output;
  } finally {
    client.destroy();
  }
}

test('disconnect aborts an in-flight tool without revoking its lease', async () => {
  const called = vi.fn();
  const cancelled = vi.fn();
  const server = await startSessionMcpServer(mcp => {
    mcp.registerTool('scope', {}, async () => {
      const signal = mcpRequestSignal()!;
      called();
      if (!signal.aborted) await once(signal, 'abort');
      cancelled();
      return { content: [] };
    });
  });
  try {
    const lease = server.issue('parent', 1);
    const connection = await connect(lease);
    try {
      const { outgoing, response, disconnect } = openRequest(lease.url, 'POST', postHeaders(lease, connection.sessionId));
      outgoing.end(toolCall);
      const incoming = await response;
      const closed = watchDisconnect(incoming);
      await vi.waitFor(() => expect(called).toHaveBeenCalledOnce());
      disconnect();
      await closed;
      await vi.waitFor(() => expect(cancelled).toHaveBeenCalledOnce());
      expect(lease.signal.aborted).toBe(false);
      expect((await connection.client.listTools()).tools.map(tool => tool.name)).toEqual(['scope']);
    } finally {
      await connection.client.close();
    }
  } finally {
    await server.close();
  }
});

test('rejects foreign host, origin, credential and MCP session id', async () => {
  const called = vi.fn();
  const register = vi.fn<Parameters<typeof startSessionMcpServer>[0]>();
  register.mockImplementation((mcp, parentId, generation) => {
    mcp.registerTool('scope', {}, () => {
      called(parentId, generation);
      return { content: [{ type: 'text', text: `${parentId}:${generation}` }] };
    });
  });
  const server = await startSessionMcpServer(register);
  try {
    const lease = server.issue('parent', 7);
    const sibling = server.issue('sibling', 8);
    const first = await connect(lease);
    try {
      const second = await connect(sibling);
      try {
        const result = await first.client.callTool({ name: 'scope', arguments: {} });
        expect(result.content).toEqual([{ type: 'text', text: 'parent:7' }]);
        expect(called.mock.calls).toEqual([['parent', 7]]);
        expect(lease.bearerToken.length === 64 && lease.bearerToken !== sibling.bearerToken).toBe(true);
        expect(lease.url.includes(lease.bearerToken)).toBe(false);

        const { host, port } = new URL(lease.url);
        const headers = postHeaders(lease, first.sessionId);
        expect(listenerFor(lease.url).address()).toMatchObject({ address: '127.0.0.1' });
        const rejections: Array<[TestHeaders, number]> = [
          [{ authorization: undefined }, 401],
          [{ authorization: 'Bearer short' }, 401],
          [{ authorization: auth(sibling) }, 401],
          [{ authorization: [auth(lease), auth(lease)] }, 401],
          [{ Authorization: auth(lease) }, 401],
          [{ host: `localhost:${port}` }, 403],
          [{ host: `127.0.0.1.:${port}` }, 403],
          [{ host: `[::1]:${port}` }, 403],
          [{ host: [host, host] }, 403],
          [{ Origin: 'https://example.invalid' }, 403],
          [{ origin: 'null' }, 403],
          [{ origin: `http://${host}` }, 403],
          [{ origin: '' }, 403],
          [{ 'mcp-session-id': second.sessionId }, 404],
          [{ 'mcp-session-id': [first.sessionId, first.sessionId] }, 400],
        ];
        for (const [override, expected] of rejections) {
          const attempt = { ...headers, ...override };
          if (attempt.authorization === undefined) delete attempt.authorization;
          expect(await status(lease.url, 'POST', attempt, toolCall)).toBe(expected);
        }
        expect(await status(`${lease.url}-unknown`, 'POST', headers, toolCall)).toBe(404);
        expect(await status(`${lease.url}-unknown`, 'GET', {})).toBe(401);
        expect(await status(`${lease.url}-unknown`, 'GET', { authorization: 'Basic invalid' })).toBe(401);
        expect(await status(lease.url, 'GET', { accept: 'text/event-stream' })).toBe(401);
        expect(await status(lease.url, 'DELETE', { authorization: auth(sibling) })).toBe(401);
        expect(called.mock.calls).toEqual([['parent', 7]]);
        expect(register.mock.calls.map(([, parent, generation]) => [parent, generation]))
          .toEqual([['parent', 7], ['sibling', 8]]);

        await first.transport.terminateSession();
        expect(await status(lease.url, 'POST', headers, toolCall)).toBe(404);
        const restarted = await connect(lease);
        try {
          expect(restarted.sessionId).not.toBe(first.sessionId);
          expect(register).toHaveBeenCalledTimes(3);
        } finally {
          await restarted.client.close();
        }
      } finally {
        await second.client.close();
      }
    } finally {
      await first.client.close();
    }
  } finally {
    await server.close();
  }
});

test('revocation aborts a pending tool call and disconnects its POST and standalone GET streams', async () => {
  let markEntered!: () => void;
  let markAborted!: () => void;
  let leaseSignal!: AbortSignal;
  const entered = new Promise<void>(resolve => { markEntered = resolve; });
  const aborted = new Promise<void>(resolve => { markAborted = resolve; });
  const server = await startSessionMcpServer((mcp, _parentId, _generation, signal) => {
    leaseSignal = signal;
    mcp.registerTool('wait', {}, async () => {
      signal.addEventListener('abort', markAborted, { once: true });
      markEntered();
      await aborted;
      return { content: [] };
    });
  });
  try {
    const lease = server.issue('parent', 1);
    const { client, sessionId } = await connect(lease);
    // Free the SDK client's standalone stream so both streams can be observed directly.
    await client.close();
    const get = await openStream(lease, sessionId);
    const getClosed = watchDisconnect(get);
    const { outgoing, response } = openRequest(lease.url, 'POST', postHeaders(lease, sessionId));
    outgoing.end(toolCall.replace('scope', 'wait'));
    const post = await response;
    const postClosed = watchDisconnect(post);
    await entered;
    expect([get.statusCode, post.statusCode]).toEqual([200, 200]);
    expect([get.complete, post.complete]).toEqual([false, false]);

    const revoking = lease.revoke();
    expect(leaseSignal.aborted).toBe(true);
    expect(lease.revoke()).toBe(revoking);
    await Promise.all([revoking, aborted, getClosed, postClosed]);
    expect(post.complete).toBe(false);
    expect(await status(lease.url, 'POST', postHeaders(lease, sessionId), toolCall)).toBe(404);
  } finally {
    await server.close();
  }
});

test.each(['initialize', 'tools/call'])('returns 404 when revoked during the %s body read', async method => {
  const called = vi.fn();
  const register = vi.fn<Parameters<typeof startSessionMcpServer>[0]>(mcp => {
    mcp.registerTool('scope', {}, () => { called(); return { content: [] }; });
  });
  const server = await startSessionMcpServer(register);
  try {
    const lease = server.issue('parent', 1);
    const active = method === 'tools/call' ? await connect(lease) : undefined;
    const body = active ? toolCall : initialize;
    try {
      const { outgoing, response } = openRequest(lease.url, 'POST', {
        ...postHeaders(lease, active?.sessionId), 'content-length': Buffer.byteLength(body), expect: '100-continue',
      });
      const continued = once(outgoing, 'continue');
      void continued.catch(() => {});
      outgoing.write(body.slice(0, 10));
      await Promise.race([continued, response.then(() => { throw new Error('Expected 100 Continue'); })]);
      await lease.revoke();
      outgoing.end(body.slice(10));
      const incoming = await response;
      incoming.resume();
      expect(incoming.statusCode).toBe(404);
      expect(register).toHaveBeenCalledTimes(active ? 1 : 0);
      expect(called).not.toHaveBeenCalled();
    } finally {
      await active?.client.close();
    }
  } finally {
    await server.close();
  }
});

test('starts transport close immediately and awaits an in-flight revocation on shutdown', async () => {
  const server = await startSessionMcpServer(() => {});
  const lease = server.issue('parent', 1);
  const active = await connect(lease);
  const originalClose = WebStandardStreamableHTTPServerTransport.prototype.close;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const close = vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, 'close')
    .mockImplementation(async function (this: WebStandardStreamableHTTPServerTransport) {
      await originalClose.call(this);
      await gate;
    });
  try {
    const revoking = lease.revoke();
    expect(close).toHaveBeenCalledTimes(1);
    let closed = false;
    const closing = server.close().then(() => { closed = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(closed).toBe(false);
    release();
    await Promise.all([revoking, closing]);
    expect(closed).toBe(true);
  } finally {
    release();
    close.mockRestore();
    await active.client.close();
    await server.close();
  }
});

test('checks initialize media types before registration and caps concurrent sessions per lease', async () => {
  const register = vi.fn();
  const server = await startSessionMcpServer(register);
  try {
    const lease = server.issue('parent', 1);
    const headers = postHeaders(lease);
    expect(await status(lease.url, 'POST', { ...headers, accept: 'application/json' }, initialize)).toBe(406);
    expect(await status(lease.url, 'POST', { ...headers, 'content-type': 'text/plain' }, initialize)).toBe(415);
    expect(register).not.toHaveBeenCalled();

    const results = await Promise.all(Array.from({ length: 5 }, () => status(lease.url, 'POST', headers, initialize)));
    expect(results.sort()).toEqual([200, 200, 200, 200, 429]);
    expect(register).toHaveBeenCalledTimes(4);
    expect(await status(lease.url, 'POST', headers, initialize)).toBe(429);
    expect(register).toHaveBeenCalledTimes(4);
  } finally {
    await server.close();
  }
});

test('initializes and calls a tool over real loopback TCP, then closes an open stream', async ({ skip }) => {
  const server = await startSessionMcpServer(mcp => {
    mcp.registerTool('scope', {}, () => ({ content: [{ type: 'text', text: 'loopback' }] }));
  });
  try {
    const lease = server.issue('parent', 1);
    async function post(body: string, sessionId?: string) {
      const { outgoing, response } = openRequest(lease.url, 'POST', postHeaders(lease, sessionId),
        AbortSignal.timeout(2_000), true);
      outgoing.end(body);
      const incoming = await response;
      incoming.setEncoding('utf8');
      let text = '';
      for await (const chunk of incoming) text += chunk;
      return { incoming, text };
    }
    function result({ incoming, text }: Awaited<ReturnType<typeof post>>) {
      expect(incoming.statusCode).toBe(200);
      const event = text.split(/\r?\n/).find(line => line.startsWith('data: '));
      if (!event) throw new Error('Expected an MCP response event');
      return JSON.parse(event.slice('data: '.length)).result;
    }

    const initialized = await post(initialize);
    expect(result(initialized).serverInfo.name).toBe('agent-dashboard');
    const sessionId = initialized.incoming.headersDistinct['mcp-session-id']?.[0];
    if (!sessionId) throw new Error('Expected an MCP session ID');
    const notified = await post(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), sessionId);
    expect(notified.incoming.statusCode).toBe(202);
    const called = await post(toolCall, sessionId);
    expect(result(called).content).toEqual([{ type: 'text', text: 'loopback' }]);
    const stream = await openStream(lease, sessionId, true);
    const disconnected = watchDisconnect(stream);
    const listener = listenerFor(lease.url);
    expect(stream.statusCode).toBe(200);
    expect(stream.complete).toBe(false);
    await Promise.all([server.close(), server.close(), disconnected]);
    expect(listener.address()).toBeNull();
  } catch (error) {
    const connectionError = error as NodeJS.ErrnoException;
    if (connectionError.syscall === 'connect' && ['EACCES', 'EPERM'].includes(connectionError.code ?? '')) {
      skip(true, 'The environment denied the TCP loopback connection');
    }
    throw error;
  } finally {
    await server.close();
  }
});

test('caps declared and chunked bodies at 128 KiB before dispatch', async () => {
  const called = vi.fn();
  const server = await startSessionMcpServer(mcp => {
    mcp.registerTool('scope', {}, () => {
      called();
      return { content: [] };
    });
  });
  try {
    const lease = server.issue('parent', 1);
    const { client, sessionId } = await connect(lease);
    try {
      const headers = postHeaders(lease, sessionId);
      const cap = 128 * 1024;
      const bodyAtCap = toolCall.padEnd(cap, ' ');
      expect(await status(lease.url, 'POST', headers, bodyAtCap)).toBe(200);
      expect(called).toHaveBeenCalledTimes(1);

      const declared = openRequest(lease.url, 'POST', { ...headers, 'content-length': cap + 1 });
      try {
        declared.outgoing.flushHeaders();
        const incoming = await declared.response;
        incoming.resume();
        expect(incoming.statusCode).toBe(413);
        expect(incoming.headers.connection).toBe('close');
      } finally {
        declared.outgoing.destroy();
      }

      const chunked = openRequest(lease.url, 'POST', { ...headers, 'transfer-encoding': 'chunked' });
      try {
        chunked.outgoing.write(bodyAtCap);
        chunked.outgoing.write(' ');
        // Wait for the rejection without sending the end of the body.
        const incoming = await chunked.response;
        incoming.resume();
        expect(incoming.statusCode).toBe(413);
        expect(incoming.headers.connection).toBe('close');
      } finally {
        chunked.outgoing.destroy();
      }
      expect(called).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
    }
  } finally {
    await server.close();
  }
});

test('drops a pipelined request after rejecting an oversized chunked body', async () => {
  const register = vi.fn();
  const server = await startSessionMcpServer(register);
  try {
    const lease = server.issue('parent', 1);
    const authorization = `Authorization: ${auth(lease)}`;
    const oversized = ' '.repeat(128 * 1024 + 1);
    const first = rawPost(lease, [authorization, 'Transfer-Encoding: chunked'],
      `${oversized.length.toString(16)}\r\n${oversized}\r\n0\r\n\r\n`);
    const second = rawPost(lease, [authorization, `Content-Length: ${initialize.length}`], initialize);
    const response = await rawExchange(lease, first + second);
    expect(response.match(/^HTTP\/1\.1 \d{3}/gm)).toEqual(['HTTP/1.1 413']);
    expect(register).not.toHaveBeenCalled();
  } finally {
    await server.close();
  }
});

test('rejects an unauthorized Expect request without sending 100 Continue', async () => {
  const register = vi.fn();
  const server = await startSessionMcpServer(register);
  try {
    const lease = server.issue('parent', 1);
    const response = await rawExchange(lease, rawPost(lease, [
      `Authorization: Bearer ${'0'.repeat(64)}`, 'Expect: 100-continue', `Content-Length: ${initialize.length}`,
    ]));
    expect(response.match(/^HTTP\/1\.1 \d{3}/gm)).toEqual(['HTTP/1.1 401']);
    expect(register).not.toHaveBeenCalled();
  } finally {
    await server.close();
  }
});

test.each([
  { kind: 'duplicate', lengths: ['Content-Length: 2', 'Content-Length: 2'] },
  { kind: 'non-numeric', lengths: ['Content-Length: abc'] },
])(
  'rejects $kind Content-Length before sending 100 Continue',
  async ({ lengths }) => {
    const register = vi.fn();
    const server = await startSessionMcpServer(register);
    try {
      const lease = server.issue('parent', 1);
      const response = await rawExchange(lease, rawPost(lease, [
        `Authorization: ${auth(lease)}`, 'Expect: 100-continue', ...lengths,
      ]));
      expect(response.match(/^HTTP\/1\.1 \d{3}/gm)).toEqual(['HTTP/1.1 400']);
      expect(register).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  },
);
