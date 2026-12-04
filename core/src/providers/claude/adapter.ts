// Claude Code adapter: drives `claude -p` over NDJSON stream-json (probe facts:
// docs/superpowers/research/2026-11-30-claude-stream-probe.md).
//
// Lifecycle: spawn (no shell, cwd as option) -> send `initialize` -> `init` event from its response ->
// user turns -> `exit` exactly once. On exit every pending control promise is rejected, every pending
// approval is dropped (later `respond` returns false), and every write becomes a no-op.
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, lstat, mkdir, readdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { ModelOption } from '../../../../shared/types'
import { isDashboardTool, prepareSessionPrompt, sessionMcpRedactor, validateSessionMcp } from '../../mcp/orchestration'
import { killProcessTree, trackProcessTree } from '../processTree'
import { StringDecoder } from 'node:string_decoder'
import { CLAUDE_EFFORTS, CLAUDE_NATIVE_SUBAGENT_TOOLS, copyCapabilities, PROVIDER_CAPABILITIES, supportsRoleTools } from '../capabilities'
import { createLineReader } from '../ndjson'
import type {
  AdapterEvent, ApprovalAnswer, ApprovalAsk, PermissionMode, ProviderAdapter, ProviderCapabilities, ProviderSession, Question, StartOptions,
} from '../types'
import { encodeControlRequest, encodeControlResponse, encodeUserMessage, parseClaudeLine, type ClaudeKnown, type ClaudeLine } from './protocol'

export { CLAUDE_EFFORTS }
/** All four modes, every change live except effort (no effort control request; see ProviderSession). */
export const CLAUDE_CAPABILITIES: Readonly<ProviderCapabilities> = PROVIDER_CAPABILITIES.claude
export const CLOSE_KILL_MS = 3000
/** After a delivered kill, force `exit` if the process still has not reported one. */
export const KILL_FALLBACK_MS = 2000
export const CONTROL_TIMEOUT_MS = 10_000
/** `initialize` waits on CLI startup (SessionStart hooks run first), so it gets a longer budget. */
export const INITIALIZE_TIMEOUT_MS = 30_000
const STDERR_TAIL = 2048
/** After the process exits, wait at most this long for stdout/stderr to close before emitting `exit`. */
const CLOSE_GRACE_MS = 1000
const MAX_NON_JSON_LOGS = 20
const RESUME_FAILURE_MESSAGES = [
  /^no (?:conversation|session) found\b/i,
  /^(?:conversation|session)(?:\s+id)?(?:\s+[\w-]+)?\s+(?:was\s+)?not found\b/i,
  /^invalid (?:conversation|session)(?:\s+id\b|\s*:|[.!]?$)/i,
  /^(?:cannot|failed to) resume (?:this |the )?(?:conversation|session)\b/i,
]

/** Our mode -> `--permission-mode` / `set_permission_mode` value. Ask = `manual` (the CLI reports it as `default`). */
export const PERMISSION_MODE_WIRE: Record<PermissionMode, string> = {
  ask: 'manual',
  acceptEdits: 'acceptEdits',
  plan: 'plan',
  bypass: 'bypassPermissions',
}

/** Wire mode reported by the CLI (`system/status.permissionMode`) -> our mode. Unknown values map to nothing. */
const WIRE_PERMISSION_MODE: Record<string, PermissionMode> = {
  default: 'ask',
  manual: 'ask',
  acceptEdits: 'acceptEdits',
  plan: 'plan',
  bypassPermissions: 'bypass',
}

/** Env keys removed from the child env: the first two make `claude` refuse to start inside a Claude Code session. */
const DROPPED_ENV = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'ELECTRON_RUN_AS_NODE']
const STREAM_ARGS = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose']

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface ClaudeAdapterOptions {
  /** Diagnostics sink (never receives line contents). Default: console.warn. */
  log?: (msg: string) => void
  /** Delay between ending stdin and killing in `close()`. Default CLOSE_KILL_MS. */
  killDelayMs?: number
  /** Control request timeout. Default CONTROL_TIMEOUT_MS. */
  controlTimeoutMs?: number
  /** After the kill in `close()`, force `exit` after this long if none came. Default KILL_FALLBACK_MS. */
  killFallbackMs?: number
  /** App-owned directory, outside any CLI configuration or workspace. */
  mcpTempDir?: string
}

const MCP_CONFIG_NAME = 'mcp.json'
const MCP_INSTANCE_ID = randomBytes(16).toString('hex')
const PROCESS_STARTED_AT = Date.now() - process.uptime() * 1000
const activeMcpConfigs = new Set<string>()
const privateMcpRoots = new Map<string, Promise<{ dev: number; ino: number }>>()

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

async function removeMcpConfig(directory: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      try { await unlink(join(directory, MCP_CONFIG_NAME)) } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error
      }
      await rmdir(directory)
      return
    } catch (error) {
      const code = errorCode(error)
      if (code === 'ENOENT') return
      if (attempt === 3 || (code !== 'EBUSY' && code !== 'EPERM')) throw error
      await delay(25 * (attempt + 1))
    }
  }
}

function ownerIsGone(pid: number): boolean {
  try { process.kill(pid, 0) } catch (error) { return errorCode(error) === 'ESRCH' }
  return false
}

/** Preserve active leases, including those belonging to a second app sharing the data directory. */
export async function cleanClaudeMcpConfigs(root: string): Promise<void> {
  try {
    if (!isAbsolute(root) || !(await lstat(root)).isDirectory()) return
    for (const entry of await readdir(root, { withFileTypes: true })) {
      const owner = /^lease-([1-9]\d{0,9})-([0-9a-f]{32})-[0-9a-f]{32}$/.exec(entry.name)
      if (!entry.isDirectory() || !owner) continue
      const directory = join(root, entry.name)
      if (activeMcpConfigs.has(entry.name)) continue
      const pid = Number(owner[1])
      try {
        const ours = pid === process.pid && owner[2] === MCP_INSTANCE_ID
        const abandoned = !ours && pid <= 0x7fffffff &&
          (await lstat(directory)).mtimeMs < PROCESS_STARTED_AT && ownerIsGone(pid)
        if (ours || abandoned) await removeMcpConfig(directory)
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') console.warn('[claude] could not remove a stale MCP config')
      }
    }
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') console.warn('[claude] could not inspect stale MCP configs')
  }
}

async function restrictWindowsDirectory(directory: string): Promise<void> {
  const systemRoot = process.env.SystemRoot
  if (!systemRoot) throw new Error('missing Windows system directory')
  // Node's mode bits do not set Windows ACLs. Protect the empty directory before writing the secret.
  // The ACL grants the current user access to the directory and its descendants, with inheritance disabled.
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User',
    '$acl = [Security.AccessControl.DirectorySecurity]::new()',
    '$acl.SetAccessRuleProtection($true, $false)',
    "$rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')",
    '$acl.AddAccessRule($rule)',
    '[IO.Directory]::SetAccessControl($env:AD_CLAUDE_MCP_DIRECTORY, $acl)',
  ].join('; ')
  await new Promise<void>((resolve, reject) => {
    execFile(join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', script], {
        env: { ...process.env, AD_CLAUDE_MCP_DIRECTORY: directory },
        windowsHide: true, timeout: 5000,
      }, error => error ? reject(error) : resolve())
  })
}

async function prepareMcpRoot(root: string): Promise<void> {
  let preparation = privateMcpRoots.get(root)
  if (!preparation) {
    preparation = (async () => {
      await mkdir(root, { mode: 0o700, recursive: true })
      const created = await lstat(root)
      if (!created.isDirectory()) throw new Error('invalid Claude MCP directory')
      if (process.platform === 'win32') await restrictWindowsDirectory(root)
      else await chmod(root, 0o700)
      return { dev: created.dev, ino: created.ino }
    })().catch(error => {
      privateMcpRoots.delete(root)
      throw error
    })
    privateMcpRoots.set(root, preparation)
  }
  const prepared = await preparation
  const current = await lstat(root)
  if (!current.isDirectory() || current.dev !== prepared.dev || current.ino !== prepared.ino) {
    throw new Error('Claude MCP directory changed')
  }
}

type McpConfig = { path: string; directory: string }

async function writeMcpConfig(root: string, mcp: NonNullable<StartOptions['mcp']>): Promise<McpConfig> {
  let directory: string | undefined
  try {
    await prepareMcpRoot(root)
    const name = `lease-${process.pid}-${MCP_INSTANCE_ID}-${randomBytes(16).toString('hex')}`
    const candidate = join(root, name)
    // The same root may be opened through paths that differ only in case on Windows.
    activeMcpConfigs.add(name)
    try { await mkdir(candidate, { mode: 0o700 }) } catch (error) {
      activeMcpConfigs.delete(name)
      throw error
    }
    directory = candidate
    const path = join(directory, MCP_CONFIG_NAME)
    await writeFile(path, JSON.stringify({ mcpServers: {
      [mcp.name]: { type: 'http', url: mcp.url, headers: { Authorization: `Bearer ${mcp.bearerToken}` } },
    } }), { flag: 'wx', mode: 0o600 })
    return { path, directory }
  } catch {
    if (directory) {
      try { await removeMcpConfig(directory) } catch { console.warn('[claude] could not remove an incomplete MCP config') }
      finally { activeMcpConfigs.delete(basename(directory)) }
    }
    throw new Error('claude adapter: could not prepare private MCP config')
  }
}

export function buildClaudeArgs(opts: StartOptions, mcpConfigPath?: string): string[] {
  // Claude always runs with an id the manager picked (capabilities.chooseSessionId).
  if (opts.sessionId === null) throw new Error('claude adapter: sessionId must be a UUID')
  const args = [
    ...STREAM_ARGS,
    '--include-partial-messages',
    '--permission-prompts', 'host',
    // Required in addition to `--permission-prompts host`, otherwise no can_use_tool request is sent.
    '--permission-prompt-tool', 'stdio',
    '--permission-mode', PERMISSION_MODE_WIRE[opts.permissionMode],
  ]
  args.push(opts.resume ? '--resume' : '--session-id', opts.sessionId)
  if (opts.model !== null) args.push('--model', opts.model)
  if (opts.effort !== null) args.push('--effort', opts.effort)
  if (mcpConfigPath) args.push('--mcp-config', mcpConfigPath)
  if (opts.disableNativeSubagents) args.push('--disallowedTools', CLAUDE_NATIVE_SUBAGENT_TOOLS.join(','))
  if (!opts.resume && opts.sessionInstructions) {
    if (opts.sessionInstructions.startsWith('-')) args.push(`--append-system-prompt=${opts.sessionInstructions}`)
    else args.push('--append-system-prompt', opts.sessionInstructions)
  }
  return args
}

/** Non-empty, no NUL, and cannot be read as a flag (no leading whitespace or '-'). */
function isSafeArg(v: unknown): v is string {
  return typeof v === 'string' && v !== '' && !/^[\s-]/.test(v) && !v.includes('\0')
}

function validate(opts: StartOptions): void {
  validateSessionMcp(opts.mcp)
  if (!supportsRoleTools('claude', opts.roleTools)) throw new Error('claude adapter: unsupported role tool policy')
  if (opts.sessionInstructions?.includes('\0')) throw new Error('claude adapter: invalid session instructions')
  if (opts.sessionId === null || !UUID.test(opts.sessionId)) throw new Error('claude adapter: sessionId must be a UUID')
  if (!Object.prototype.hasOwnProperty.call(PERMISSION_MODE_WIRE, opts.permissionMode)) {
    throw new Error('claude adapter: invalid permission mode')
  }
  if (opts.model !== null && !isSafeArg(opts.model)) throw new Error('claude adapter: invalid model')
  if (opts.effort !== null && !(CLAUDE_EFFORTS as readonly string[]).includes(opts.effort)) {
    throw new Error('claude adapter: invalid effort')
  }
  if (!isSafeArg(opts.cwd)) throw new Error('claude adapter: invalid cwd')
}

function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  const drop = new Set(DROPPED_ENV.map((k) => k.toUpperCase()))
  for (const [k, v] of Object.entries(process.env)) {
    // Windows env names are case-insensitive
    if (!drop.has(k.toUpperCase())) env[k] = v
  }
  return env
}

export function spawnClaude(cmd: { command: string; prefixArgs: string[] }, cwd: string, args = STREAM_ARGS) {
  const child = spawn(cmd.command, [...cmd.prefixArgs, ...args], {
    cwd, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true,
    detached: process.platform !== 'win32',
  })
  trackProcessTree(child)
  return child
}

/** Text of a tool_result `content`: a string, or the joined `text` of its text items. */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const c of content) {
      if (c && typeof c === 'object' && (c as { type?: unknown }).type === 'text' && typeof (c as { text?: unknown }).text === 'string') {
        parts.push((c as { text: string }).text)
      }
    }
    if (parts.length > 0) return parts.join('\n')
  }
  if (content === undefined || content === null) return ''
  try {
    return JSON.stringify(content)
  } catch {
    return ''
  }
}

export function parseClaudeModels(response: unknown): ModelOption[] {
  const list = response && typeof response === 'object' ? (response as { models?: unknown }).models : undefined
  if (!Array.isArray(list)) return []
  const out: ModelOption[] = []
  for (const m of list) {
    if (!m || typeof m !== 'object') continue
    const { value, displayName, supportedEffortLevels, isDefault } = m as Record<string, unknown>
    if (typeof value !== 'string' || value === '') continue
    const option: ModelOption = { value, label: typeof displayName === 'string' && displayName !== '' ? displayName : value }
    if (Array.isArray(supportedEffortLevels)) option.efforts = supportedEffortLevels.filter(level => typeof level === 'string')
    if (typeof isDefault === 'boolean') option.isDefault = isDefault
    out.push(option)
  }
  return out
}

/**
 * AskUserQuestion `input.questions` -> normalized questions. id = the question text, so answers keep their
 * phase 2 shape (`answers[question text] = label`). Malformed entries are skipped; "Other" text is always allowed.
 */
export function claudeQuestions(input: unknown): Question[] {
  const list = input && typeof input === 'object' && !Array.isArray(input) ? (input as { questions?: unknown }).questions : undefined
  if (!Array.isArray(list)) return []
  const out: Question[] = []
  for (const q of list) {
    if (!q || typeof q !== 'object') continue
    const { question, header, options, multiSelect } = q as Record<string, unknown>
    if (typeof question !== 'string' || question === '') continue
    const opts: Question['options'] = []
    if (Array.isArray(options)) {
      for (const o of options) {
        if (!o || typeof o !== 'object') continue
        const { label, description } = o as Record<string, unknown>
        if (typeof label !== 'string' || label === '') continue
        opts.push({ label, description: typeof description === 'string' ? description : null })
      }
    }
    out.push({
      id: question, header: typeof header === 'string' ? header : null, question, options: opts,
      multiSelect: multiSelect === true, allowOther: true,
    })
  }
  return out
}

function isStringRecord(v: unknown): v is Record<string, string> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  return Object.values(v).every((x) => typeof x === 'string')
}

interface PendingControl {
  subtype: string
  resolve: (response: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
  /**
   * Runs synchronously when the success response is read, before any later stdout line: promise reactions
   * run only after the whole chunk, so anything that must keep wire order is done here.
   */
  onSuccess?: (response: unknown) => void
}

interface PendingApproval {
  ask: ApprovalAsk
  suggestions: unknown[]
}

export function createClaudeAdapter(
  cmd: { command: string; prefixArgs: string[] },
  adapterOpts: ClaudeAdapterOptions = {},
): ProviderAdapter {
  const log = adapterOpts.log ?? ((m: string) => console.warn(`[claude] ${m}`))
  const killDelayMs = adapterOpts.killDelayMs ?? CLOSE_KILL_MS
  const controlTimeoutMs = adapterOpts.controlTimeoutMs ?? CONTROL_TIMEOUT_MS
  const killFallbackMs = adapterOpts.killFallbackMs ?? KILL_FALLBACK_MS

  return {
    provider: 'claude',
    efforts: CLAUDE_EFFORTS,
    capabilities: copyCapabilities(CLAUDE_CAPABILITIES),
    start(opts, onEvent) {
      validate(opts)
      const { mcp } = opts
      const root = adapterOpts.mcpTempDir
      if (mcp && (!root || !isAbsolute(root))) throw new Error('claude adapter: invalid MCP directory')
      const prepareConfig = mcp && root ? () => writeMcpConfig(root, mcp) : undefined
      return startSession(cmd, opts, onEvent, log, killDelayMs, controlTimeoutMs, killFallbackMs, prepareConfig)
    },
  }
}

function startSession(
  cmd: { command: string; prefixArgs: string[] },
  opts: StartOptions,
  onEvent: (e: AdapterEvent) => void,
  logMessage: (msg: string) => void,
  killDelayMs: number,
  controlTimeoutMs: number,
  killFallbackMs: number,
  prepareConfig?: () => Promise<McpConfig>,
): ProviderSession {
  let config: McpConfig | undefined
  let redactor = sessionMcpRedactor(opts.mcp)
  const log = (message: string) => logMessage(redactor.text(message))
  const prompt = prepareSessionPrompt(opts.resume ? opts.sessionInstructions : undefined)
  const queuedPrompts: string[] = []
  let configCleanup: Promise<void> | undefined
  function cleanConfig(): Promise<void> | undefined {
    const directory = config?.directory
    if (!directory) return
    return configCleanup ??= removeMcpConfig(directory)
      .catch(() => log('could not remove the session MCP config'))
      .finally(() => { activeMcpConfigs.delete(basename(directory)) })
  }
  let exited = false
  let exitEmitted = false
  let closing: Promise<void> | null = null
  let killTimer: NodeJS.Timeout | null = null
  let fallbackTimer: NodeJS.Timeout | null = null
  let graceTimer: NodeJS.Timeout | null = null
  let exitCode: number | null = null
  let controlCounter = 0
  // Interrupt requests not yet settled by a `result`. A failed request only undoes its own count, and only if
  // no result arrived meanwhile (resultEpoch), so one failure cannot erase another request's mark.
  let interruptCount = 0
  let resultEpoch = 0
  let killRequested = false
  let nonJsonLogs = 0
  const unknownSeen = new Set<string>()
  const unknownModes = new Set<string>()
  const controls = new Map<string, PendingControl>()
  const approvals = new Map<string, PendingApproval>()
  const exitWaiters: (() => void)[] = []

  // init state (see AdapterEvent 'init')
  let initEmitted = false
  let resumePending = opts.resume
  let resumeFailed = false
  let curId = opts.sessionId as string // validated: a UUID
  let curModel: string | null = opts.model
  let curModels: ModelOption[] = []

  const emit = (e: AdapterEvent): void => {
    if (exitEmitted) return
    try {
      onEvent(e.type === 'notice' ? { ...e, detail: redactor.text(e.detail) } : e)
    } catch (err) {
      log(`event listener threw on ${e.type}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const emitInit = (): void => {
    initEmitted = true
    emit({ type: 'init', nativeId: curId, model: curModel, models: curModels, ...(resumePending && { resumePending: true }) })
  }

  function reportResumeFailure(detail: string): void {
    if (!resumePending || resumeFailed) return
    const matches = detail.split(/\r?\n/).some(line => {
      const message = line.trim().replace(/^error:\s*/i, '')
      return RESUME_FAILURE_MESSAGES.some(pattern => pattern.test(message))
    })
    if (!matches) return
    resumeFailed = true
    emit({ type: 'notice', code: 'resumeFailed', cause: 'resume', detail })
    if (!exited) void closeSession()
  }

  let child: ChildProcessWithoutNullStreams | null = null
  let resolveLaunch!: (error?: Error) => void
  const launchResult = new Promise<Error | undefined>((resolve) => { resolveLaunch = resolve })

  // stderr ring buffer (last STDERR_TAIL UTF-16 units, never starting inside a surrogate pair)
  let stderrTail = ''
  const stderrDec = new StringDecoder('utf8')
  const pushStderr = (s: string): void => {
    if (exitEmitted || s === '') return
    stderrTail += s
    if (stderrTail.length > STDERR_TAIL) {
      stderrTail = stderrTail.slice(stderrTail.length - STDERR_TAIL)
      const c0 = stderrTail.charCodeAt(0)
      if (c0 >= 0xdc00 && c0 <= 0xdfff) stderrTail = stderrTail.slice(1)
    }
  }

  const reader = createLineReader((line) => handleLine(redactor.text(line)))
  let readerEnded = false
  let stderrEnded = false
  const endReader = (): void => {
    if (readerEnded) return
    readerEnded = true
    reader.end()
  }
  const endStderr = (): void => {
    if (stderrEnded) return
    stderrEnded = true
    pushStderr(redactor.stderr(stderrDec.end(), true))
  }
  let finishing = false

  function finish(code: number | null, extraErr?: string): void {
    if (finishing) return
    finishing = true
    exited = true
    resolveLaunch()
    const cleanup = cleanConfig()
    queuedPrompts.length = 0
    if (killTimer) clearTimeout(killTimer)
    if (graceTimer) clearTimeout(graceTimer)
    if (fallbackTimer) clearTimeout(fallbackTimer)
    killTimer = graceTimer = fallbackTimer = null
    // Flush what already arrived (a final unterminated line, a split UTF-8 tail), then cut the pipes so a
    // grandchild that inherited them can neither keep the event loop alive nor reach us after `exit`.
    endReader()
    endStderr()
    if (child) {
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
    }
    if (extraErr) pushStderr((stderrTail && !stderrTail.endsWith('\n') ? '\n' : '') + redactor.text(extraErr))
    const err = new Error('claude process exited')
    for (const [, c] of controls) {
      clearTimeout(c.timer)
      c.reject(err)
    }
    controls.clear()
    approvals.clear()
    if (typeof code === 'number' && code !== 0) reportResumeFailure(stderrTail)
    const deliverExit = (): void => {
      const e: AdapterEvent = { type: 'exit', code, stderrTail }
      // Set before the listener runs: anything it triggers re-entrantly is a no-op.
      exitEmitted = true
      try {
        onEvent(e)
      } catch (listenerErr) {
        log(`event listener threw on exit: ${listenerErr instanceof Error ? listenerErr.message : String(listenerErr)}`)
      }
      for (const w of exitWaiters.splice(0)) w()
    }
    if (cleanup) void cleanup.then(deliverExit, deliverExit)
    else deliverExit()
  }

  function failLaunch(error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error)
    resolveLaunch(new Error(redactor.text(detail)))
    finish(null, detail)
  }

  function launch(): void {
    let c: ChildProcessWithoutNullStreams
    try {
      c = spawnClaude(cmd, opts.cwd, buildClaudeArgs(opts, config?.path))
      child = c
    } catch (err) {
      // Report synchronous launch failures through the same path as an asynchronous spawn failure.
      queueMicrotask(() => failLaunch(err))
      return
    }
    c.once('spawn', () => resolveLaunch())
    c.stdin.on('error', (err) => {
      // EPIPE / write after the child died: the exit path reports it.
      if (!exitEmitted) log(`stdin error: ${(err as NodeJS.ErrnoException).code ?? err.message}`)
    })
    c.stdout.on('data', (chunk: Buffer) => {
      if (!exitEmitted) reader.push(chunk)
    })
    c.stdout.on('end', endReader)
    c.stdout.on('error', (err) => {
      if (!exitEmitted) log(`stdout error: ${err.message}`)
    })
    c.stderr.on('data', (chunk: Buffer) => pushStderr(redactor.stderr(stderrDec.write(chunk))))
    c.stderr.on('end', endStderr)
    c.stderr.on('error', (err) => {
      if (!exitEmitted) log(`stderr error: ${err.message}`)
    })
    c.on('error', (err) => {
      if (exitEmitted) return
      log(`process error: ${err.message}`)
      const code = (err as NodeJS.ErrnoException).code
      if (c.pid === undefined) {
        // never started (ENOENT, EACCES, bad cwd): no 'exit' will follow reliably
        failLaunch(err)
      } else if (killRequested && code !== 'ESRCH') {
        // the kill could not be delivered: do not let close() hang
        finish(null, err.message)
      }
    })
    c.on('exit', (code) => {
      if (finishing) return
      exited = true
      void cleanConfig()
      exitCode = code
      // The process is gone: the kill fallback must not cut the stdout drain short, the grace timer bounds it.
      if (fallbackTimer) clearTimeout(fallbackTimer)
      fallbackTimer = null
      // 'close' normally follows once stdio drains; a grandchild holding the pipes must not block `exit`.
      if (!graceTimer) graceTimer = setTimeout(() => finish(exitCode), CLOSE_GRACE_MS)
    })
    c.on('close', (code) => finish(code ?? exitCode))
    control({ subtype: 'initialize' }, INITIALIZE_TIMEOUT_MS).then(
      (response) => {
        if (exited || resumeFailed) return
        curModels = parseClaudeModels(response)
        emitInit()
      },
      (err: Error) => {
        if (exited || resumeFailed) return
        log(`initialize failed: ${err.message}`)
        if (!initEmitted) emitInit()
      },
    )
    for (const text of queuedPrompts.splice(0)) writePrompt(text)
  }

  function write(line: string): boolean {
    if (exited || resumeFailed || !child) return false
    const stdin = child.stdin
    if (stdin.destroyed || stdin.writableEnded) return false
    try {
      stdin.write(line)
      return true
    } catch (err) {
      log(`stdin write failed: ${err instanceof Error ? err.message : String(err)}`)
      return false
    }
  }

  async function control(
    request: { subtype: string } & Record<string, unknown>,
    timeoutMs = controlTimeoutMs,
    onSuccess?: (response: unknown) => void,
  ): Promise<unknown> {
    if (child?.pid === undefined) {
      const launchError = await launchResult
      if (launchError) throw launchError
    }
    if (exited || resumeFailed || !child) throw new Error('claude process exited')
    const id = `ad-${++controlCounter}`
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (controls.delete(id)) reject(new Error(`claude control request ${request.subtype} timed out`))
      }, timeoutMs)
      controls.set(id, { subtype: request.subtype, resolve, reject, timer, onSuccess })
      if (!write(encodeControlRequest(id, request))) {
        clearTimeout(timer)
        controls.delete(id)
        reject(new Error('claude stdin is closed'))
      }
    })
  }

  function logUnknown(raw: unknown): void {
    const r = raw && typeof raw === 'object' ? (raw as { type?: unknown; subtype?: unknown }) : {}
    const type = typeof r.type === 'string' ? r.type : '?'
    const key = type === 'system' && typeof r.subtype === 'string' ? `system/${r.subtype}` : type
    if (unknownSeen.has(key)) return
    unknownSeen.add(key)
    log(`dropped unknown stdout line type ${key}`)
  }

  function handleLine(line: string): void {
    if (exitEmitted || resumeFailed) return
    let r: ClaudeLine
    try {
      r = parseClaudeLine(line)
    } catch {
      if (nonJsonLogs < MAX_NON_JSON_LOGS) {
        nonJsonLogs++
        log(`dropped non-JSON stdout line (${line.length} chars)${nonJsonLogs === MAX_NON_JSON_LOGS ? '; further ones not logged' : ''}`)
      }
      return
    }
    if (r.known) handleKnown(r.msg)
    else handleUnknown(r.raw)
  }

  function handleUnknown(raw: unknown): void {
    // The CLI withdrew one of its own requests (not seen in the probe): a pending approval can no longer be answered.
    if (raw && typeof raw === 'object' && (raw as { type?: unknown }).type === 'control_cancel_request') {
      const id = (raw as { request_id?: unknown }).request_id
      if (typeof id === 'string' && approvals.delete(id)) emit({ type: 'approval.cancelled', id })
      else logUnknown(raw)
      return
    }
    // A CLI control request we do not understand must still be answered, or the CLI may wait forever.
    if (raw && typeof raw === 'object' && (raw as { type?: unknown }).type === 'control_request') {
      const id = (raw as { request_id?: unknown }).request_id
      if (typeof id === 'string') {
        write(JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: id, error: 'unsupported by host' } }) + '\n')
      }
    }
    logUnknown(raw)
  }

  function handleKnown(msg: ClaudeKnown): void {
    switch (msg.type) {
      case 'system':
        if (msg.subtype === 'init') {
          let id = msg.session_id
          const model = msg.model
          if (id !== curId && !UUID.test(id)) {
            // A forked id is later passed to `--resume`; never adopt one that is not a UUID.
            log('ignored forked session id: not a UUID')
            id = curId
          }
          const confirmedResume = resumePending
          resumePending = false
          if (confirmedResume || !initEmitted || id !== curId || model !== curModel) {
            curId = id
            curModel = model
            emitInit()
          }
        } else if (msg.subtype === 'status') {
          const wire = (msg as { permissionMode?: unknown }).permissionMode
          if (typeof wire !== 'string') return
          const mode = Object.prototype.hasOwnProperty.call(WIRE_PERMISSION_MODE, wire) ? WIRE_PERMISSION_MODE[wire] : undefined
          if (mode) emit({ type: 'mode', permissionMode: mode })
          else if (!unknownModes.has(wire) && unknownModes.size < MAX_NON_JSON_LOGS) {
            unknownModes.add(wire)
            log(`ignored unknown permission mode (${wire.length} chars)`)
          }
        }
        return
      case 'assistant':
        if (msg.parent_tool_use_id) return // the CLI's own subagents: the reader shows them
        for (const b of msg.message.content) {
          if (b.type === 'text') emit({ type: 'assistant', text: b.text })
          else if (b.type === 'tool_use') emit({ type: 'tool.call', toolUseId: b.id, name: b.name, input: b.input })
        }
        return
      case 'user':
        if (msg.parent_tool_use_id) return
        if (typeof msg.message.content === 'string') return
        for (const b of msg.message.content) {
          if (b.type === 'tool_result') {
            emit({ type: 'tool.result', toolUseId: b.tool_use_id, ok: b.is_error !== true, text: resultText(b.content) })
          }
        }
        return
      case 'stream_event': {
        if (msg.parent_tool_use_id) return
        const ev = msg.event as { type: string; delta?: { type?: unknown; text?: unknown } }
        if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta' && typeof ev.delta.text === 'string' && ev.delta.text !== '') {
          emit({ type: 'delta', text: ev.delta.text })
        }
        return
      }
      case 'result': {
        const terminal = (msg as { terminal_reason?: unknown }).terminal_reason
        // Any `aborted_*` terminal reason is a user abort (probe: `aborted_streaming`); an error result after an
        // interrupt request counts too. The mark lives until this result, so a follow-up send cannot erase it.
        const interrupted = (typeof terminal === 'string' && terminal.startsWith('aborted')) || (interruptCount > 0 && msg.is_error)
        interruptCount = 0
        resultEpoch++
        if (!msg.is_error) resumePending = false
        // Approvals still pending when the turn ends can no longer be answered. They are dropped without an
        // event; the session manager cancels its open approval items on turn.end.
        approvals.clear()
        emit({
          type: 'turn.end',
          ok: !msg.is_error,
          interrupted,
          durationMs: typeof msg.duration_ms === 'number' ? msg.duration_ms : null,
          costUsd: typeof msg.total_cost_usd === 'number' ? msg.total_cost_usd : null,
        })
        if (msg.is_error) {
          const errors = Array.isArray(msg.errors) ? msg.errors : []
          const detail = [...errors, msg.error, msg.result].filter(text => typeof text === 'string').join('\n')
          reportResumeFailure(detail)
        }
        return
      }
      case 'control_request': {
        const req = msg.request as Record<string, unknown> & { subtype: string }
        if (req.subtype !== 'can_use_tool' || typeof req.tool_name !== 'string') {
          handleUnknown(msg)
          return
        }
        if (approvals.has(msg.request_id)) {
          log('duplicate can_use_tool request id ignored')
          return
        }
        const tool = req.tool_name
        const server = req.mcp_server as { name?: unknown } | undefined
        if (opts.mcp && config && server?.name === opts.mcp.name) {
          const prefix = `mcp__${opts.mcp.name}__`
          if (isDashboardTool(tool.startsWith(prefix) ? tool.slice(prefix.length) : tool)) {
            write(encodeControlResponse(msg.request_id, { behavior: 'allow', updatedInput: req.input ?? {} }))
            return
          }
        }
        // Only session-scoped suggestions are ever echoed back: other destinations (localSettings,
        // userSettings, projectSettings) would make the CLI write settings files.
        const suggestions = Array.isArray(req.permission_suggestions)
          ? (req.permission_suggestions as unknown[]).filter(
              (x) => !!x && typeof x === 'object' && (x as { destination?: unknown }).destination === 'session',
            )
          : []
        const kind = tool === 'AskUserQuestion' ? 'question' : tool === 'ExitPlanMode' ? 'plan' : 'tool'
        const ask: ApprovalAsk = {
          id: msg.request_id,
          tool,
          toolUseId: typeof req.tool_use_id === 'string' ? req.tool_use_id : null,
          kind,
          input: req.input,
          canAllowSession: suggestions.length > 0,
          ...(kind === 'question' ? { questions: claudeQuestions(req.input) } : {}),
        }
        approvals.set(ask.id, { ask, suggestions })
        emit({ type: 'approval.request', ask })
        return
      }
      case 'control_response': {
        const r = msg.response
        const pending = controls.get(r.request_id)
        if (!pending) return // late reply after a timeout, or not ours
        controls.delete(r.request_id)
        clearTimeout(pending.timer)
        if (r.subtype === 'success') {
          if (pending.onSuccess) {
            try {
              pending.onSuccess(r.response)
            } catch (err) {
              log(`control success handler threw: ${err instanceof Error ? err.message : String(err)}`)
            }
          }
          pending.resolve(r.response)
        } else {
          const detail = r.error ?? 'claude control request failed'
          if (pending.subtype === 'initialize') reportResumeFailure(detail)
          pending.reject(new Error(detail))
        }
        return
      }
      default:
        return // rate_limit_event, hooks, status: not adapter events in phase 2
    }
  }

  function answerBody(p: PendingApproval, answer: ApprovalAnswer): object | null {
    const { ask } = p
    switch (answer.decision) {
      case 'allow':
        return { behavior: 'allow', updatedInput: ask.input }
      case 'allowSession':
        // Session scope = echo the CLI's own suggestions (destination `session`); never writes settings files.
        if (p.suggestions.length === 0) return { behavior: 'allow', updatedInput: ask.input }
        return { behavior: 'allow', updatedInput: ask.input, updatedPermissions: p.suggestions }
      case 'deny':
        return { behavior: 'deny', message: typeof answer.message === 'string' && answer.message !== '' ? answer.message : 'The user denied this request.' }
      case 'answer': {
        if (ask.kind !== 'question' || !isStringRecord(answer.answers)) return null
        const base = ask.input && typeof ask.input === 'object' && !Array.isArray(ask.input) ? (ask.input as Record<string, unknown>) : {}
        return { behavior: 'allow', updatedInput: { ...base, answers: { ...answer.answers } } }
      }
      default:
        return null
    }
  }

  // Ask the CLI for its model list right away; `system/init` only comes after the first user message.
  function writePrompt(text: string): boolean {
    if (!write(encodeUserMessage(prompt.prepare(text)))) return false
    prompt.sent()
    return true
  }

  if (prepareConfig) {
    void prepareConfig().then(prepared => {
      config = prepared
      redactor = sessionMcpRedactor(opts.mcp, prepared.path)
      if (closing) finish(null)
      else launch()
    }).catch(failLaunch)
  } else launch()

  return {
    synchronousRestartCheck: true,
    send(text, options) {
      // Results and approvals carry no prompt identifier in stream-json.
      if (exited || options?.handoff) return false
      if (prepareConfig && !child && !closing) {
        queuedPrompts.push(text)
        return true
      }
      return writePrompt(text)
    },
    respond(approvalId, answer) {
      if (exited) return false
      const p = approvals.get(approvalId)
      if (!p) return false
      const body = answerBody(p, answer)
      if (!body) return false
      approvals.delete(approvalId)
      return write(encodeControlResponse(approvalId, body))
    },
    async interrupt() {
      if (prepareConfig && !child && !exited && !closing) {
        for (const _ of queuedPrompts.splice(0)) {
          emit({ type: 'turn.end', ok: false, interrupted: true, durationMs: null, costUsd: null })
        }
        return
      }
      const epoch = resultEpoch
      interruptCount++
      try {
        await control({ subtype: 'interrupt' })
      } catch (err) {
        if (epoch === resultEpoch && interruptCount > 0) interruptCount--
        throw err
      }
    },
    async setModel(model) {
      if (!isSafeArg(model)) throw new Error('claude adapter: invalid model')
      await control({ subtype: 'set_model', model })
    },
    async setPermissionMode(mode) {
      if (!Object.prototype.hasOwnProperty.call(PERMISSION_MODE_WIRE, mode)) throw new Error('claude adapter: invalid permission mode')
      // The applied mode is reported as a `mode` event in wire order (see AdapterEvent 'mode'): a `system/status`
      // read right after this answer must win over it, which a promise reaction (run after the chunk) cannot do.
      await control({ subtype: 'set_permission_mode', mode: PERMISSION_MODE_WIRE[mode] }, controlTimeoutMs, (response) => {
        const wire = response && typeof response === 'object' ? (response as { mode?: unknown }).mode : undefined
        const reported = typeof wire === 'string' && Object.prototype.hasOwnProperty.call(WIRE_PERMISSION_MODE, wire) ? WIRE_PERMISSION_MODE[wire] : mode
        emit({ type: 'mode', permissionMode: reported })
      })
    },
    close: closeSession,
  }

  function closeSession(): Promise<void> {
    if (closing) return closing
    closing = new Promise<void>((resolve) => {
      if (exitEmitted) return resolve()
      exitWaiters.push(resolve)
      if (child && !exited) {
        const c = child
        const kill = () => {
          killTimer = null
          if (exited) return
          killRequested = true
          killProcessTree(c, (error, delivered) => {
            if (exited) return
            if (error) {
              const code = (error as NodeJS.ErrnoException).code
              log(`kill failed: ${code ?? error.message}`)
              if (code !== 'ESRCH') {
                finish(null, error.message)
                return
              }
            } else if (!delivered) {
              log('kill failed: signal not delivered')
            }
            fallbackTimer = setTimeout(() => {
              fallbackTimer = null
              if (delivered || error) log('no exit after kill; forcing exit')
              finish(exitCode, delivered || error ? undefined : 'kill failed')
            }, killFallbackMs)
          })
        }
        killTimer = setTimeout(kill, killDelayMs)
        try {
          c.stdin.end()
        } catch (err) {
          log(`stdin end failed: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    })
    return closing
  }
}
