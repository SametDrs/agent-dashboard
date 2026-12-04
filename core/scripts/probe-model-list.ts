// Usage: npx tsx core/scripts/probe-model-list.ts <claude|codex|agy>
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { lstat, mkdtemp, readdir, rmdir } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { encodeControlRequest, parseClaudeLine } from '../src/providers/claude/protocol'
import { createRpcPeer } from '../src/providers/jsonrpc'
import { createLineReader } from '../src/providers/ndjson'
import { killProcessTree, trackProcessTree } from '../src/providers/processTree'
import { resolveAgyBinary, resolveClaudeBinary, resolveCodexBinary } from '../src/providers/resolveBinary'
import { encodeCwd } from '../src/readers/claude'

const providers = {
  claude: {
    resolve: resolveClaudeBinary,
    args: ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
  },
  codex: { resolve: resolveCodexBinary, args: ['app-server'] },
  agy: { resolve: resolveAgyBinary, args: ['acp'] },
}
type Provider = keyof typeof providers
type JsonObject = Record<string, unknown>
type Snapshot = Map<string, number>
type Model = { id: string; label: string; efforts?: string[] }
type Catalog = { models: Model[]; efforts?: string[]; defaultModel?: string }

const DEADLINE_MS = 15_000
const clientInfo = { name: 'agent-dashboard-model-list-probe', version: '0.0.0' }
class ProbeError extends Error {}

function object(value: unknown): JsonObject | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as JsonObject
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function models(value: unknown, idField: string, labelField: string): Model[] {
  if (!Array.isArray(value)) throw new ProbeError('Response has no model list')
  return value.map(entry => {
    const model = object(entry)
    const id = string(model?.[idField])
    if (!id) throw new ProbeError('Model list contains an entry without an ID')
    const levels = model?.supportedReasoningEfforts ?? model?.supportedEffortLevels
    const efforts = Array.isArray(levels)
      ? levels.map(level => string(object(level)?.reasoningEffort ?? level)).filter(level => level !== undefined)
      : undefined
    return { id, label: string(model?.[labelField]) ?? id, efforts }
  })
}

function snapshotTargets(cwd: string, today: Date) {
  const year = String(today.getFullYear())
  const month = String(today.getMonth() + 1).padStart(2, '0')
  const day = String(today.getDate()).padStart(2, '0')
  const projects = join(homedir(), '.claude', 'projects')
  return {
    projects,
    listings: [
      ['agy/conversations', join(homedir(), '.gemini', 'antigravity-cli', 'conversations')],
      ['claude/project', join(projects, encodeCwd(cwd))],
      ['codex/sessions', join(homedir(), '.codex', 'sessions', year, month, day)],
    ],
  }
}

async function missingIsEmpty<T>(read: Promise<T>): Promise<T | undefined> {
  try {
    return await read
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function snapshot(targets: ReturnType<typeof snapshotTargets>): Promise<Snapshot> {
  const entries: Snapshot = new Map()
  for (const [label, dir] of targets.listings) {
    for (const name of await missingIsEmpty(readdir(dir)) ?? []) {
      const stat = await missingIsEmpty(lstat(join(dir, name)))
      if (stat) entries.set(`${label}/${name}`, stat.mtimeMs)
    }
  }
  for (const entry of await missingIsEmpty(readdir(targets.projects, { withFileTypes: true })) ?? []) {
    if (entry.isDirectory()) entries.set(`claude/projects/${entry.name}`, 0)
  }
  return entries
}

function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'ELECTRON_RUN_AS_NODE', 'CODEX_THREAD_ID'].includes(key)
      || key.startsWith('CODEX_SANDBOX')) delete env[key]
  }
  return env
}

async function runCli<T>(
  binary: string,
  args: string[],
  cwd: string,
  run: (child: ChildProcessWithoutNullStreams, closed: Promise<number | null>) => Promise<T>,
): Promise<T> {
  const child = spawn(binary, args, {
    cwd, env: childEnv(), stdio: 'pipe', shell: false, windowsHide: true,
    detached: process.platform !== 'win32',
  })
  trackProcessTree(child)
  child.stderr.resume()
  let didClose = false
  const closed = new Promise<number | null>(resolve => {
    child.once('close', code => {
      didClose = true
      resolve(code)
    })
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const failed = new Promise<never>((_, reject) => {
    child.once('error', () => reject(new ProbeError('CLI process failed to start')))
    child.stdin.on('error', () => reject(new ProbeError('CLI stdin failed')))
    child.stdout.on('error', () => reject(new ProbeError('CLI stdout failed')))
    child.stderr.on('error', () => reject(new ProbeError('CLI stderr failed')))
    timer = setTimeout(() => reject(new ProbeError('CLI exceeded the 15 s timeout')), DEADLINE_MS)
  })
  try {
    return await Promise.race([failed, run(child, closed)])
  } finally {
    clearTimeout(timer)
    if (!didClose) {
      const killed = await new Promise<boolean>(resolve => {
        killProcessTree(child, (error, delivered) => resolve(!error && delivered))
      })
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
      child.unref()
      if (!killed && child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        throw new ProbeError('CLI process tree could not be stopped')
      }
    }
  }
}

async function claudeList(child: ChildProcessWithoutNullStreams): Promise<Catalog> {
  const id = 'model-list-init'
  const response = await new Promise<unknown>((resolve, reject) => {
    const reader = createLineReader(line => {
      try {
        const parsed = parseClaudeLine(line)
        if (!parsed.known || parsed.msg.type !== 'control_response') return
        const response = parsed.msg.response
        if (response.request_id !== id) return
        if (response.subtype === 'success') resolve(response.response)
        else reject(new ProbeError('Claude rejected the initialize request'))
      } catch {
        // Ignore non-protocol output.
      }
    })
    child.stdout.on('data', reader.push)
    child.stdout.once('end', reader.end)
    child.stdin.write(encodeControlRequest(id, { subtype: 'initialize' }))
  })
  child.stdin.end()
  const result = object(response)
  const catalog = models(result?.models, 'value', 'displayName')
  const defaultEntry = (result?.models as JsonObject[]).find(model => model.value === 'default' || model.isDefault === true)
  return {
    models: catalog,
    defaultModel: string(result?.defaultModel) ?? string(defaultEntry?.resolvedModel) ?? string(defaultEntry?.value),
  }
}

async function rpcList(
  provider: 'codex' | 'agy',
  child: ChildProcessWithoutNullStreams,
  cwd: string,
  onAgyKeys: (keys: string[]) => void,
): Promise<Catalog> {
  const peer = createRpcPeer({ write: line => { child.stdin.write(line) } }, {
    jsonrpcField: provider === 'agy',
    log: () => {},
  })
  const reader = createLineReader(peer.push)
  child.stdout.on('data', reader.push)
  child.stdout.once('end', reader.end)
  child.stdout.once('close', () => { void peer.close(new Error('CLI stdout closed')) })
  let method = 'initialize'
  const request = (name: string, params: JsonObject) => {
    method = name
    return peer.request<JsonObject>(name, params, { timeoutMs: 0 })
  }
  try {
    if (provider === 'agy') {
      await request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo,
      })
      const result = await request('session/new', { cwd, mcpServers: [] })
      onAgyKeys(Object.keys(object(result) ?? {}).sort())
      const modelState = object(result?.models) ?? result
      const config = Array.isArray(result?.configOptions) ? result.configOptions : []
      const effortConfig = config.map(object).find(option => option?.id === 'thought_level' || option?.category === 'thought_level')
      const efforts = Array.isArray(effortConfig?.options)
        ? effortConfig.options.map(option => string(object(option)?.value)).filter(level => level !== undefined)
        : undefined
      return {
        models: models(modelState?.availableModels ?? result?.availableModels, 'modelId', 'name'),
        defaultModel: string(modelState?.currentModelId) ?? string(result?.defaultModel),
        efforts,
      }
    }

    await request('initialize', {
      clientInfo,
      capabilities: { experimentalApi: false, requestAttestation: false },
    })
    peer.notify('initialized', undefined)
    const catalog: Catalog = { models: [] }
    const cursors = new Set<string>()
    let cursor: string | undefined
    do {
      const page = await request('model/list', cursor === undefined ? {} : { cursor })
      const pageModels = models(page?.data, 'id', 'displayName')
      catalog.models.push(...pageModels)
      const defaultEntry = (page.data as JsonObject[]).find(model => model.isDefault === true)
      catalog.defaultModel ??= string(defaultEntry?.id)
      cursor = string(page.nextCursor)
      if (cursor !== undefined) {
        if (cursors.has(cursor)) throw new ProbeError('Codex repeated a model list cursor')
        cursors.add(cursor)
      }
    } while (cursor !== undefined)
    return catalog
  } catch (error) {
    // RPC errors can include request details and personal paths.
    if (error instanceof ProbeError) throw error
    throw new ProbeError(`CLI did not complete ${method}`)
  } finally {
    void peer.close(new Error('Probe finished'))
  }
}

async function checkAgyHelp(binary: string, cwd: string, args: string[]): Promise<void> {
  const command = `agy ${args.join(' ')}`
  try {
    const lines = await runCli(binary, args, cwd, async (child, closed) => {
      const matching = new Set<string>()
      const reader = createLineReader(line => {
        const plain = line.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
        if (/model/i.test(plain)) matching.add(plain)
      }, undefined, 8192)
      child.stdout.on('data', reader.push)
      child.stdout.once('end', reader.end)
      child.stdin.end()
      if (await closed !== 0) throw new ProbeError('Help command failed')
      return [...matching]
    })
    const mentioned = lines.some(line => /\b(?:models?[ /_-]+list|list[ /_-]+models?)\b/i.test(line)
      || /^\s*(?:agy\s+)?models\s{2,}\S/i.test(line))
    console.error(`${command} mentions a model list command: ${mentioned}`)
    for (const line of lines) console.error('%s', line)
  } catch {
    console.error(`${command} mentions a model list command: unknown (help failed)`)
  }
}

async function main(provider: Provider): Promise<void> {
  let cwd: string | undefined
  let before: Snapshot | undefined
  let after: Snapshot | undefined
  let catalog: Catalog | undefined
  let msToList: number | null = null
  let error: string | undefined
  let agyKeys: string[] | undefined
  try {
    const workDir = await mkdtemp(join(tmpdir(), 'agent-dashboard-model-list-'))
    cwd = workDir
    const targets = snapshotTargets(workDir, new Date())
    before = await snapshot(targets)
    const binary = providers[provider].resolve('', process.env)
    try {
      if (!binary) throw new ProbeError('CLI binary not found')
      const start = performance.now()
      catalog = await runCli(binary, providers[provider].args, workDir, async (child, closed) => {
        const result = await Promise.race([
          provider === 'claude'
            ? claudeList(child)
            : rpcList(provider, child, workDir, keys => { agyKeys = keys }),
          closed.then(() => { throw new ProbeError('CLI closed before returning a model list') }),
        ])
        msToList = Math.round(performance.now() - start)
        return result
      })
    } catch (cause) {
      error = cause instanceof ProbeError ? cause.message : 'Model list probe failed'
    }
    await delay(1000)
    after = await snapshot(targets)
    if (provider === 'agy' && binary) {
      await checkAgyHelp(binary, workDir, ['--help'])
      await checkAgyHelp(binary, workDir, ['acp', '--help'])
    }
  } catch {
    error = error ? `${error}; snapshot unavailable` : 'Could not prepare the temporary cwd or take a snapshot'
  } finally {
    // Only remove our own empty workspace. Any CLI-created artifacts are left in place.
    if (cwd) await rmdir(cwd).catch(() => {})
  }

  const newFiles: string[] = []
  const changedFiles: string[] = []
  if (before && after) {
    for (const [name, mtime] of after) {
      if (!before.has(name)) newFiles.push(name)
      else if (before.get(name) !== mtime) changedFiles.push(name)
    }
  }
  if (agyKeys) console.error('agy session/new result keys: %s', JSON.stringify(agyKeys))
  const efforts = catalog && new Set([...(catalog.efforts ?? []), ...catalog.models.flatMap(model => model.efforts ?? [])])
  console.log(JSON.stringify({
    provider,
    ok: error === undefined,
    msToList,
    modelCount: catalog?.models.length ?? 0,
    sample: catalog?.models.slice(0, 5) ?? [],
    efforts: efforts?.size ? [...efforts] : undefined,
    defaultModel: catalog?.defaultModel,
    newFiles: newFiles.sort(),
    changedFiles: changedFiles.sort(),
    error,
  }))
  if (error) process.exitCode = 1
}

const provider = process.argv[2]
if (provider === 'claude' || provider === 'codex' || provider === 'agy') {
  void main(provider)
} else {
  console.error('Usage: npx tsx core/scripts/probe-model-list.ts <claude|codex|agy>')
  process.exitCode = 1
}
