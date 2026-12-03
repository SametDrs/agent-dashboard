import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import type {
  InitializeResponse as AcpInitialize, LoadSessionRequest, McpServer as AcpMcpServer,
  NewSessionRequest, NewSessionResponse, PromptResponse, RequestPermissionRequest,
  RequestPermissionResponse, ResumeSessionRequest, SessionNotification, SystemPrompt,
} from '@agentclientprotocol/sdk'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import { encodeControlRequest, encodeControlResponse, encodeUserMessage, parseClaudeLine, type ClaudeKnown } from '../src/providers/claude/protocol'
import type { InitializeResponse as CodexInitialize } from '../src/providers/codex/generated/InitializeResponse'
import type { McpServerStatusUpdatedNotification } from '../src/providers/codex/generated/v2/McpServerStatusUpdatedNotification'
import type { ThreadResumeParams } from '../src/providers/codex/generated/v2/ThreadResumeParams'
import type { ThreadStartParams } from '../src/providers/codex/generated/v2/ThreadStartParams'
import type { Turn } from '../src/providers/codex/generated/v2/Turn'
import { createRpcPeer, RpcError } from '../src/providers/jsonrpc'
import { createLineReader } from '../src/providers/ndjson'
import { killProcessTree, trackProcessTree } from '../src/providers/processTree'
import { resolveAgyBinary, resolveClaudeBinary, resolveCodexBinary } from '../src/providers/resolveBinary'

const SERVER_NAME = 'dashprobe'
const TOOL_NAME = 'probe_echo'
const PROBE_VALUE = 'phase5-probe'
const PROMPT = `Call the ${TOOL_NAME} MCP tool from ${SERVER_NAME} with value "${PROBE_VALUE}". Reply with its result. If it is unavailable, say so and stop. Use no other tools.`
const DEFAULT_DEADLINE_MS = 180_000
const MAX_TURNS = 4
const resolvers = { claude: resolveClaudeBinary, codex: resolveCodexBinary, agy: resolveAgyBinary }
type Provider = keyof typeof resolvers
type Kind = 'new' | 'resume'
type ProbeEvent = { label: string; method: 'initialize' | 'tools/list' | 'tools/call' | 'probe_echo' | 'rejected' }
type ProbeSpawn = (binary: string, args: string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams

export async function createProbeServer() {
  const token = randomBytes(32).toString('hex')
  const authorization = Buffer.from(`Bearer ${token}`)
  const events: ProbeEvent[] = []
  const routes = new Map<string, Map<string, StreamableHTTPServerTransport>>()
  const active = new Set<McpServer>()

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = req.url?.split('?')[0] ?? ''
    const sessions = routes.get(path)
    const label = sessions ? path.slice('/mcp/'.length) : 'unknown'
    const header = Buffer.from(req.headers.authorization ?? '')
    if (header.length !== authorization.length || !timingSafeEqual(header, authorization)) {
      events.push({ label, method: 'rejected' })
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end()
      return
    }
    if (!sessions) {
      res.writeHead(404).end()
      return
    }

    let body: unknown
    let initializes = false
    if (req.method === 'POST') {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length
        if (size > 128 * 1024) {
          res.writeHead(413, { Connection: 'close' }).end()
          return
        }
        chunks.push(chunk)
      }
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
      catch { res.writeHead(400).end(); return }
      for (const message of Array.isArray(body) ? body : [body]) {
        const method = message?.method
        if (method === 'initialize' || method === 'tools/list' || method === 'tools/call') {
          events.push({ label, method })
          if (method === 'initialize') initializes = true
        }
      }
    }

    const sessionId = req.headers['mcp-session-id']
    const transport = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined
    if (!transport && sessionId === undefined && initializes) {
      const mcp = new McpServer({ name: SERVER_NAME, version: '1.0.0' })
      const connection = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: id => { sessions.set(id, connection) },
      })
      connection.onclose = () => {
        if (connection.sessionId) sessions.delete(connection.sessionId)
        active.delete(mcp)
      }
      mcp.registerTool(TOOL_NAME, { inputSchema: { value: z.string() } }, ({ value }) => {
        if (value === PROBE_VALUE) events.push({ label, method: 'probe_echo' })
        const result = { value }
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }
      })
      active.add(mcp)
      try {
        await mcp.connect(connection)
        await connection.handleRequest(req, res, body)
      } finally {
        if (!connection.sessionId) await mcp.close()
      }
      return
    }
    if (transport) await transport.handleRequest(req, res, body)
    else res.writeHead(sessionId === undefined ? 400 : 404).end()
  }

  const http = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (res.headersSent) res.destroy()
      else res.writeHead(500).end()
    })
  })
  await new Promise<void>((ready, fail) => {
    http.once('error', fail)
    http.listen(0, '127.0.0.1', () => {
      http.off('error', fail)
      ready()
    })
  })
  const address = http.address()
  if (!address || typeof address === 'string') throw new Error('Missing probe listener address')
  const origin = `http://127.0.0.1:${address.port}`
  return {
    http, token, origin, events: events as readonly ProbeEvent[],
    addAttempt(label: string): string {
      const path = `/mcp/${label}`
      if (!/^[a-z0-9-]+$/.test(label) || routes.has(path)) throw new Error('Invalid or duplicate attempt label')
      routes.set(path, new Map())
      return origin + path
    },
    async close(): Promise<void> {
      const closed = new Promise<void>((done, fail) => http.close(error => error ? fail(error) : done()))
      http.closeAllConnections()
      await Promise.all([closed, ...[...active].map(mcp => mcp.close())])
    },
  }
}

export function aggregateAttempt(events: readonly ProbeEvent[], label: string) {
  const methods = events.filter(event => event.label === label).map(event => event.method)
  return {
    authenticatedInitialize: methods.includes('initialize'),
    authenticatedToolsList: methods.includes('tools/list'),
    authenticatedToolsCall: methods.includes('tools/call'),
    echoExecuted: methods.includes('probe_echo'),
    rejectedRequests: methods.filter(method => method === 'rejected').length,
    events: methods,
  }
}

export function createTurnCounter(limit = 2) {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TURNS) throw new Error('--max-turns must be an integer from 1 to 4')
  let charged = 0
  return {
    get charged() { return charged },
    get remaining() { return limit - charged },
    charge(): boolean {
      if (charged >= limit) return false
      charged++
      return true
    },
  }
}

type Redaction = { token: string; url: string; paths?: string[] }

export function redactProbeOutput(value: unknown, { token, url, paths = [] }: Redaction): unknown {
  const { origin, port } = new URL(url)
  const literals = [...new Set([token, url, origin, ...paths])].filter(Boolean).sort((a, b) => b.length - a.length)
  const portPattern = port ? new RegExp(`(?<!\\d)${port}(?!\\d)`, 'g') : undefined
  const scrub = (input: string): string => {
    let text = input
    for (const literal of literals) {
      for (const form of new Set([literal, literal.replaceAll('\\', '/'), JSON.stringify(literal).slice(1, -1)])) {
        text = text.replaceAll(form, '<redacted>')
      }
    }
    text = text.replace(/(\bBearer\s+)[a-z0-9._~+/=-]+/gi, '$1<redacted>')
    return portPattern ? text.replace(portPattern, '<redacted>') : text
  }
  const visit = (input: unknown): unknown => {
    if (typeof input === 'string') return scrub(input)
    if (typeof input === 'number' && String(input) === port) return '<redacted>'
    if (input instanceof Error) return scrub(input.message)
    if (Array.isArray(input)) return input.map(visit)
    if (input && typeof input === 'object') {
      return Object.fromEntries(Object.entries(input).map(([key, entry]) => [scrub(key), visit(entry)]))
    }
    return input
  }
  return visit(value)
}

function pending<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

type LaunchIo = {
  send(line: string): void
  onLine: (line: string) => void
  stop: (reason: Error) => void
  closed: Promise<number | null>
}

async function launch<T>(
  spawnChild: ProbeSpawn, binary: string, argv: string[], cwd: string, env: NodeJS.ProcessEnv,
  deadlineMs: number, errors: string[], run: (io: LaunchIo) => Promise<T>, version = false,
): Promise<T | undefined> {
  const failed = pending<never>()
  const closed = pending<number | null>()
  let child: ChildProcessWithoutNullStreams | undefined
  let exited = false
  let failure: Error | undefined
  let stderr = ''
  let timer: ReturnType<typeof setTimeout> | undefined
  const fail = (reason: Error) => {
    failure ??= reason
    failed.reject(failure)
  }
  const io: LaunchIo = {
    send(line) {
      if (failure) throw failure
      child!.stdin.write(line)
    },
    onLine: () => {},
    stop: () => {},
    closed: closed.promise,
  }
  try {
    child = spawnChild(binary, argv, {
      cwd, env, shell: false, windowsHide: true, stdio: 'pipe', detached: process.platform !== 'win32',
    })
    trackProcessTree(child)
    const reader = createLineReader(line => {
      try { io.onLine(line) } catch (error) { fail(error as Error) }
    }, undefined, 1024 * 1024)
    child.stdout.on('data', (chunk: Buffer) => reader.push(chunk))
    child.stdout.on('end', () => reader.end())
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8192) })
    child.on('error', fail)
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', fail)
    child.once('exit', () => { exited = true })
    child.once('close', (code, signal) => {
      exited = true
      closed.resolve(code)
      if (!version) fail(new Error(`CLI exited before the attempt finished (${code ?? signal ?? 'unknown'})`))
    })
    timer = setTimeout(() => fail(new Error(`CLI launch deadline exceeded (${deadlineMs} ms)`)), deadlineMs)
    return await Promise.race([failed.promise, run(io)])
  } catch (error) {
    const reason = error instanceof Error ? error : new Error(String(error))
    failure ??= reason
    errors.push(reason.message)
    if (stderr.trim()) errors.push(stderr.trim())
  } finally {
    clearTimeout(timer)
    io.stop(failure ?? new Error('Probe launch closed'))
    if (child && !exited) {
      child.stdin.end()
      if (!failure) await waitForClose(closed.promise, 1500)
      if (!exited) {
        await new Promise<void>(done => killProcessTree(child!, (error, delivered) => {
          if (error || !delivered) errors.push(error?.message ?? 'Could not terminate the CLI process tree')
          done()
        }))
        if (!exited) await waitForClose(closed.promise, 1500)
        if (!exited) {
          errors.push('CLI exit was not confirmed after process tree termination')
          child.stdin.destroy()
          child.stdout.destroy()
          child.stderr.destroy()
          child.unref()
        }
      }
    }
  }
}

async function waitForClose(closed: LaunchIo['closed'], ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try { await Promise.race([closed, new Promise<void>(done => { timer = setTimeout(done, ms) })]) }
  finally { clearTimeout(timer) }
}

type AttemptOptions = {
  provider: Provider; label: string; kind: Kind; binary: string; cliVersion: string | null
  cwd: string; url: string; token: string; turns: ReturnType<typeof createTurnCounter>; deadlineMs: number
  nativeId?: string; strictMcpConfig?: boolean; events?: readonly ProbeEvent[]
}

type Evidence = {
  init?: unknown; sessionMethod?: string; sessionMatched?: boolean; instructionHook?: string
  mcpStartup?: { status: string; failureReason: unknown; error: string | null }
  instructionMarkerSeen: boolean | 'unknown'; replyContainsProbeValue: boolean | 'unknown'
  approvals: Array<{ method: string; shape: unknown; accepted: boolean }>
}

function requestShape(value: unknown, depth = 2): unknown {
  if (value === null) return 'null'
  if (Array.isArray(value)) return depth ? value.slice(0, 4).map(item => requestShape(item, depth - 1)) : 'array'
  if (typeof value !== 'object' || !depth) return typeof value
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, requestShape(entry, depth - 1)]))
}

function toolIsProbe(name: unknown): boolean {
  return typeof name === 'string' && [TOOL_NAME, `mcp__${SERVER_NAME}__${TOOL_NAME}`, `${SERVER_NAME}/${TOOL_NAME}`, `${SERVER_NAME}.${TOOL_NAME}`].includes(name)
}

function noteReply(evidence: Evidence, reply: string, marker?: string): void {
  if (!reply) return
  evidence.replyContainsProbeValue = reply.includes(PROBE_VALUE)
  if (marker) evidence.instructionMarkerSeen = reply.includes(marker)
}

function childEnv(provider: Provider, token?: string): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.AD_PROBE_TOKEN
  if (provider === 'claude') {
    delete env.CLAUDECODE
    delete env.CLAUDE_CODE_ENTRYPOINT
  }
  if (provider === 'codex' && token) env.AD_PROBE_TOKEN = token
  return env
}

export async function runAttempt(options: AttemptOptions, spawnChild: ProbeSpawn = spawn) {
  const { provider, label, kind, binary, cliVersion, cwd, url, token, turns, deadlineMs, strictMcpConfig } = options
  const errors: string[] = []
  const evidence: Evidence = { instructionMarkerSeen: 'unknown', replyContainsProbeValue: 'unknown', approvals: [] }
  const before = turns.charged
  const marker = `P5-${randomBytes(8).toString('hex')}`
  const instruction = `Append the exact marker ${marker} to your final reply for this MCP probe.`
  const charge = () => { if (!turns.charge()) throw new Error('Turn budget exhausted') }
  let nativeId: string | undefined
  let configDir: string | undefined
  let configPath: string | undefined
  let argv: string[] = []
  try {
    if (!turns.remaining) throw new Error('Turn budget exhausted')
    if (kind === 'resume' && !options.nativeId) throw new Error('No native session id from the new attempt')
    if (provider === 'claude') {
      configDir = await mkdtemp(join(tmpdir(), 'session-mcp-probe-'))
      configPath = join(configDir, 'mcp.json')
      await writeFile(configPath, JSON.stringify({ mcpServers: {
        [SERVER_NAME]: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } },
      } }), { mode: 0o600, flag: 'wx' })
      argv = [
        '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
        '--include-partial-messages', '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio',
        '--permission-mode', 'manual', '--model', 'haiku', '--mcp-config', configPath,
        ...(strictMcpConfig ? ['--strict-mcp-config'] : []), '--append-system-prompt', instruction,
        ...(options.nativeId ? ['--resume', options.nativeId] : ['--session-id', randomUUID()]),
      ]
    } else if (provider === 'codex') {
      argv = ['app-server', '-c', `mcp_servers.${SERVER_NAME}.url=${JSON.stringify(url)}`,
        '-c', `mcp_servers.${SERVER_NAME}.bearer_token_env_var="AD_PROBE_TOKEN"`]
    } else {
      argv = ['acp']
    }
    const session = (id: string) => {
      nativeId = id
      if (options.nativeId) {
        evidence.sessionMatched = id === options.nativeId
        if (!evidence.sessionMatched) throw new Error('CLI resumed a different native session')
      }
    }
    await launch(spawnChild, binary, argv, cwd, childEnv(provider, token), deadlineMs, errors, async io => {
      if (provider === 'claude') await runClaude(io, evidence, marker, charge, session, errors)
      else if (provider === 'codex') await runCodex(io, options, evidence, instruction, marker, charge, session)
      else await runAgy(io, options, evidence, instruction, marker, charge, session, errors)
    })
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error))
  } finally {
    if (configDir && configPath) {
      try { await rm(configPath, { force: true }); await rmdir(configDir) }
      catch (error) { errors.push(error instanceof Error ? error.message : String(error)) }
    }
  }
  return {
    nativeId,
    report: redactProbeOutput({
      provider, label, kind, cliVersion, strictMcpConfig, argv, chargedTurns: turns.charged - before,
      ...evidence, ...aggregateAttempt(options.events ?? [], label), errors,
    }, { token, url, paths: [cwd, homedir(), binary, configPath ?? '', options.nativeId ?? ''] }),
  }
}

async function runClaude(
  io: LaunchIo, evidence: Evidence, marker: string, charge: () => void,
  session: (id: string) => void, errors: string[],
): Promise<void> {
  evidence.instructionHook = '--append-system-prompt'
  evidence.sessionMethod = 'stream-json'
  type ControlResponse = Extract<ClaudeKnown, { type: 'control_response' }>['response']
  const initialized = pending<ControlResponse>()
  const completed = pending<Extract<ClaudeKnown, { type: 'result' }>>()
  void completed.promise.catch(() => {})
  const requestId = randomUUID()
  let assistantText = ''
  let reportedId: string | undefined
  io.stop = reason => { initialized.reject(reason); completed.reject(reason) }
  io.onLine = line => {
    let parsed: ReturnType<typeof parseClaudeLine>
    try { parsed = parseClaudeLine(line) } catch { return }
    if (!parsed.known) return
    const message = parsed.msg
    if (message.type === 'control_response' && message.response.request_id === requestId) {
      initialized.resolve(message.response)
    } else if (message.type === 'control_request' && message.request.subtype === 'can_use_tool') {
      const accepted = toolIsProbe(message.request.tool_name)
      evidence.approvals.push({ method: 'can_use_tool', shape: requestShape(message.request), accepted })
      io.send(encodeControlResponse(message.request_id, accepted ? { behavior: 'allow', updatedInput: message.request.input }
        : { behavior: 'deny', message: 'Only the probe tool is allowed' }))
    } else if (message.type === 'system' && message.subtype === 'init') {
      reportedId = message.session_id
      const servers = Array.isArray(message.mcp_servers) ? message.mcp_servers : undefined
      evidence.init = {
        ...evidence.init as object, model: message.model, permissionMode: message.permissionMode,
        capabilities: message.capabilities, probeToolListed: message.tools.some(toolIsProbe),
        probeServerStatus: servers?.find(server => server?.name === SERVER_NAME)?.status,
        otherMcpServerCount: servers?.filter(server => server?.name !== SERVER_NAME).length,
      }
    } else if (message.type === 'assistant' && !message.parent_tool_use_id) {
      assistantText = (assistantText + message.message.content
        .filter(block => block.type === 'text').map(block => block.text).join('')).slice(-32_000)
    } else if (message.type === 'result') {
      completed.resolve(message)
    }
  }
  io.send(encodeControlRequest(requestId, { subtype: 'initialize' }))
  const init = await initialized.promise
  evidence.init = { controlSubtype: init.subtype, controlResponseShape: requestShape(init.response) }
  if (init.subtype !== 'success') throw new Error(init.error ?? 'Claude initialize failed')
  charge()
  io.send(encodeUserMessage(PROMPT))
  const result = await completed.promise
  const id = result.session_id ?? reportedId
  if (typeof id === 'string' && id) session(id)
  if (result.is_error) {
    const details = Array.isArray(result.errors) ? result.errors.filter((error: unknown) => typeof error === 'string') : []
    errors.push(...details)
    throw new Error(typeof result.result === 'string' ? result.result : `Claude turn failed (${result.subtype})`)
  }
  noteReply(evidence, typeof result.result === 'string' && result.result ? result.result : assistantText, marker)
  if (!id) throw new Error('Claude did not report a native session id')
}

function rpcForLaunch(io: LaunchIo, jsonrpcField: boolean) {
  const rpc = createRpcPeer({ write: io.send }, { jsonrpcField, log: () => {} })
  io.onLine = rpc.push
  io.stop = reason => { void rpc.close(reason) }
  return rpc
}

async function runCodex(
  io: LaunchIo, options: AttemptOptions, evidence: Evidence, instruction: string, marker: string,
  charge: () => void, session: (id: string) => void,
): Promise<void> {
  const rpc = rpcForLaunch(io, false)
  const completed = pending<{ turn: Turn; text: string }>()
  // The turn-start RPC can fail before its completion waiter is reached.
  void completed.promise.catch(() => {})
  io.stop = reason => { void rpc.close(reason); completed.reject(reason) }
  const text = new Map<string, string>()
  const finished = new Map<string, { turn: Turn; text: string }>()
  let threadId: string | undefined
  let turnId: string | undefined
  rpc.onNotification((method, raw) => {
    if (method === 'mcpServer/startupStatus/updated') {
      const status = raw as McpServerStatusUpdatedNotification | null
      if (status?.name === SERVER_NAME) {
        evidence.mcpStartup = { status: status.status, failureReason: status.failureReason, error: status.error }
      }
      return
    }
    const update = raw as { threadId?: string; turnId?: string; turn?: Turn; delta?: string; item?: { type: string; text?: string } } | null
    if (!threadId || update?.threadId !== threadId) return
    if (method === 'item/agentMessage/delta' && update.turnId && typeof update.delta === 'string') {
      text.set(update.turnId, ((text.get(update.turnId) ?? '') + update.delta).slice(-32_000))
    } else if (method === 'item/completed' && update.turnId && update.item?.type === 'agentMessage' && typeof update.item.text === 'string') {
      text.set(update.turnId, update.item.text)
    } else if (method === 'turn/completed' && update.turn?.id) {
      const outcome = { turn: update.turn, text: text.get(update.turn.id) ?? '' }
      finished.set(update.turn.id, outcome)
      if (update.turn.id === turnId) completed.resolve(outcome)
    }
  })
  rpc.onRequest((method, raw) => {
    const params = raw as { serverName?: string; toolName?: string; tool?: string; mode?: string } | null
    if (method === 'mcpServer/elicitation/request') {
      const accepted = params?.serverName === SERVER_NAME && params.mode !== 'url'
      evidence.approvals.push({ method, shape: requestShape(raw), accepted })
      return Promise.resolve({ action: accepted ? 'accept' : 'decline', content: accepted ? {} : null, _meta: null })
    }
    if (!/approval/i.test(method)) return 'unsupported'
    const accepted = /mcp|\/tool\//i.test(method) && (params?.serverName === SERVER_NAME || toolIsProbe(params?.toolName ?? params?.tool))
    evidence.approvals.push({ method, shape: requestShape(raw), accepted })
    return accepted ? Promise.resolve({ decision: 'accept' }) : 'unsupported'
  })
  const init = await rpc.request<CodexInitialize>('initialize', {
    clientInfo: { name: 'agent-dashboard-session-mcp-probe', title: null, version: '1.0.0' },
    capabilities: { experimentalApi: false, requestAttestation: false },
  }, { timeoutMs: 0 })
  evidence.init = { userAgent: init.userAgent, platformFamily: init.platformFamily, platformOs: init.platformOs }
  rpc.notify('initialized', undefined)
  evidence.instructionHook = 'developerInstructions'
  const params = { cwd: options.cwd, developerInstructions: instruction, model: 'gpt-6-luna', approvalPolicy: 'on-request', sandbox: 'read-only' } satisfies ThreadStartParams
  evidence.sessionMethod = options.nativeId ? 'thread/resume' : 'thread/start'
  const opened = await rpc.request<{ thread?: { id?: string } }>(evidence.sessionMethod,
    options.nativeId ? { ...params, threadId: options.nativeId, excludeTurns: true } satisfies ThreadResumeParams : params,
    { timeoutMs: 0 })
  threadId = opened.thread?.id
  if (!threadId) throw new Error('Codex did not report a native thread id')
  session(threadId)
  charge()
  const started = await rpc.request<{ turn?: Turn }>('turn/start', {
    threadId, input: [{ type: 'text', text: PROMPT, text_elements: [] }],
  }, { timeoutMs: 0 })
  turnId = started.turn?.id
  if (!turnId) throw new Error('Codex did not report a turn id')
  const outcome = started.turn && started.turn.status !== 'inProgress'
    ? { turn: started.turn, text: text.get(turnId) ?? '' } : finished.get(turnId) ?? await completed.promise
  if (outcome.turn.status !== 'completed') throw new Error(outcome.turn.error?.message ?? `Codex turn ${outcome.turn.status}`)
  const finalText = outcome.turn.items?.filter(item => item.type === 'agentMessage').map(item => item.text).join('\n')
  noteReply(evidence, finalText || outcome.text, marker)
}

async function runAgy(
  io: LaunchIo, options: AttemptOptions, evidence: Evidence, instruction: string, marker: string,
  charge: () => void, session: (id: string) => void, errors: string[],
): Promise<void> {
  const rpc = rpcForLaunch(io, true)
  let prompting = false
  let reply = ''
  let sessionId = options.nativeId
  rpc.onNotification((method, raw) => {
    if (method !== 'session/update' || !prompting) return
    const update = raw as SessionNotification | null
    if (update?.sessionId === sessionId && update?.update?.sessionUpdate === 'agent_message_chunk' && update.update.content.type === 'text') {
      reply = (reply + update.update.content.text).slice(-32_000)
    }
  })
  rpc.onRequest((method, raw) => {
    if (method !== 'session/request_permission') return 'unsupported'
    const request = raw as RequestPermissionRequest | null
    const optionId = request?.options?.find(option => option.kind === 'allow_once')?.optionId
    const accepted = Boolean(optionId && sessionId && request?.sessionId === sessionId && prompting)
    evidence.approvals.push({ method, shape: requestShape(raw), accepted })
    return Promise.resolve({ outcome: accepted && optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } } satisfies RequestPermissionResponse)
  })
  const init = await rpc.request<AcpInitialize>('initialize', {
    protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: 'agent-dashboard-session-mcp-probe', version: '1.0.0' },
  }, { timeoutMs: 0 })
  const capabilities = init.agentCapabilities
  const sessionCapabilities = capabilities?.sessionCapabilities
  evidence.init = {
    protocolVersion: init.protocolVersion, agentInfo: init.agentInfo, agentCapabilities: capabilities,
    authMethodCount: init.authMethods?.length,
  }
  if (init.protocolVersion !== 1) throw new Error('agy did not negotiate ACP protocol version 1')
  const server: AcpMcpServer = { type: 'http', name: SERVER_NAME, url: options.url,
    headers: [{ name: 'Authorization', value: `Bearer ${options.token}` }] }
  const params: NewSessionRequest = { cwd: options.cwd, mcpServers: [server] }
  const antigravityMeta = (capabilities?._meta as { antigravity?: { systemPrompt?: { append?: boolean } } } | undefined)?.antigravity
  if (sessionCapabilities?.systemPrompt != null || antigravityMeta?.systemPrompt?.append === true) {
    const systemPrompt: SystemPrompt = { mode: 'append', content: [{ type: 'text', text: instruction }] }
    params.systemPrompt = systemPrompt
    evidence.instructionHook = 'systemPrompt'
  }
  if (!sessionId) {
    evidence.sessionMethod = 'session/new'
    const opened = await rpc.request<NewSessionResponse>('session/new', params, { timeoutMs: 0 })
    sessionId = opened.sessionId
  } else {
    const resume = { ...params, sessionId } satisfies ResumeSessionRequest & LoadSessionRequest
    const canResume = sessionCapabilities?.resume != null
    let restored: { sessionId?: string } | undefined
    let useLoad = !canResume
    if (canResume) {
      evidence.sessionMethod = 'session/resume'
      try { restored = await rpc.request('session/resume', resume, { timeoutMs: 0 }) }
      catch (error) {
        if (!(error instanceof RpcError) || !capabilities?.loadSession) throw error
        errors.push(`session/resume failed (${error.code}): ${error.message}`)
        useLoad = true
      }
    }
    if (useLoad) {
      evidence.sessionMethod = 'session/load'
      restored = await rpc.request('session/load', resume, { timeoutMs: 0 })
    }
    sessionId = restored?.sessionId ?? sessionId
  }
  if (!sessionId) throw new Error('agy did not report a native session id')
  session(sessionId)
  charge()
  prompting = true
  const result = await rpc.request<PromptResponse>('session/prompt', {
    sessionId, prompt: [{ type: 'text', text: PROMPT }],
  }, { timeoutMs: 0 })
  if (result.stopReason !== 'end_turn') throw new Error(`agy prompt stopped (${result.stopReason})`)
  noteReply(evidence, reply, params.systemPrompt ? marker : undefined)
}

async function probeVersion(provider: Provider, binary: string, cwd: string, deadlineMs: number, errors: string[]) {
  return await launch(spawn, binary, ['--version'], cwd, childEnv(provider), deadlineMs, errors, async io => {
    let version: string | undefined
    io.onLine = line => { version ??= line.match(/\b\d+\.\d+\.\d+(?:[-+][a-z0-9.-]+)?\b/i)?.[0] }
    if (await io.closed !== 0 || !version) throw new Error('Unable to determine CLI version')
    return version
  }, true) ?? null
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    provider: { type: 'string', default: 'all' }, out: { type: 'string' }, cwd: { type: 'string' },
    'max-turns': { type: 'string', default: '2' }, 'deadline-ms': { type: 'string', default: String(DEFAULT_DEADLINE_MS) },
  } })
  const selection = values.provider
  const providers = (Object.keys(resolvers) as Provider[]).filter(provider => selection === 'all' || selection === provider)
  if (!providers.length || !values.cwd || !values.out) {
    throw new Error('Usage: --provider claude|codex|agy|all --cwd <scratch-dir> --out <dir> [--max-turns 1-4] [--deadline-ms <ms>]')
  }
  const limit = Number(values['max-turns'])
  createTurnCounter(limit)
  const deadlineMs = Number(values['deadline-ms'])
  if (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 2 ** 31 - 1) throw new Error('Invalid --deadline-ms')
  const cwd = resolve(values.cwd)
  const outDir = resolve(values.out)
  await mkdir(cwd, { recursive: true })
  await mkdir(outDir, { recursive: true })
  const server = await createProbeServer()
  try {
    const results = []
    for (const provider of providers) {
      const turns = createTurnCounter(limit)
      const errors: string[] = []
      const binary = resolvers[provider]('', process.env)
      const cliVersion = binary ? await probeVersion(provider, binary, cwd, deadlineMs, errors) : null
      const attempts = []
      for (const strictMcpConfig of provider === 'claude' ? [true, false] : [undefined]) {
        let nativeId: string | undefined
        for (const kind of ['new', 'resume'] as const) {
          const variant = strictMcpConfig === undefined ? '' : strictMcpConfig ? '-strict' : '-default'
          const label = `${provider}${variant}-${kind}`
          const reason = !binary ? 'CLI binary not found' : !turns.remaining ? 'Turn budget exhausted'
            : kind === 'resume' && !nativeId ? 'No native session id from the new attempt' : undefined
          if (reason || !binary) {
            attempts.push({ provider, label, kind, cliVersion, strictMcpConfig, argv: [], chargedTurns: 0,
              instructionMarkerSeen: 'unknown', replyContainsProbeValue: 'unknown', ...aggregateAttempt(server.events, label),
              errors: [reason] })
            continue
          }
          const outcome = await runAttempt({ provider, kind, label, cliVersion, binary, cwd, url: server.addAttempt(label),
            token: server.token, turns, deadlineMs, nativeId, strictMcpConfig, events: server.events })
          nativeId = outcome.nativeId
          attempts.push(outcome.report)
        }
      }
      results.push({ provider, cliVersion, chargedTurns: turns.charged, errors, attempts })
    }
    const report = redactProbeOutput({ maxTurnsPerProvider: limit, providers: results,
      rejectedUnknownRequests: aggregateAttempt(server.events, 'unknown').rejectedRequests,
    }, { token: server.token, url: server.origin, paths: [cwd, homedir(), outDir] })
    await writeFile(join(outDir, 'session-mcp-probe.json'), JSON.stringify(report, null, 2) + '\n')
  } finally {
    await server.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void main().catch(() => {
    console.error('Session MCP probe failed. Check the arguments, output directory, and loopback availability.')
    process.exitCode = 1
  })
}
