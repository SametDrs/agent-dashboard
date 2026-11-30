// Probe of `agy acp` control (initialize, session/new, permissions, cancel, set model/mode, load).
// Records raw logs (one `{dir,msg}` per line; "in" = client -> agent, "out" = agent -> client, plus err/exit/note)
// into <outDir>. Raw logs contain personal data: keep <outDir> outside the repo, then run
// `redact-fixture.ts <rawDir> <fixtureDir> agy`.
// Usage: PROBE_MODEL=<id> npx tsx core/scripts/probe-agy-acp.ts <outDir> [scenario ...]
// Scenarios: init new-session permission-allow permission-reject allow-always bypass-flag cancel set-model set-effort set-mode load load-resume load-unknown
// allow-always lists ~/.gemini by file name + mtime only (never opens a file) before and after, into the log.
// bypass-flag: run with PROBE_AGY_ARGS=--dangerously-skip-permissions (temp dir, harmless prompt) to answer "does the flag equal bypass".
// Real agy turns are counted in <outDir>/meta.json; the plan allows at most 10.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'

type Msg = Record<string, any>

const outDir = process.argv[2]
if (!outDir) throw new Error('usage: probe-agy-acp.ts <outDir> [scenario ...]')
mkdirSync(outDir, { recursive: true })
const only = process.argv.slice(3)
const metaFile = path.join(outDir, 'meta.json')
const meta: Msg = existsSync(metaFile) ? JSON.parse(readFileSync(metaFile, 'utf8')) : {}
meta.workDir ??= mkdtempSync(path.join(tmpdir(), 'probe-agy-'))
meta.sessionIds ??= {}
meta.turns ??= 0
const workDir: string = meta.workDir
const saveMeta = (): void => writeFileSync(metaFile, JSON.stringify(meta, null, 2))
saveMeta()
const MODEL = process.env.PROBE_MODEL
const EXTRA_ARGS = (process.env.PROBE_AGY_ARGS ?? '').split(' ').filter(Boolean)

/** Child env: process.env minus ELECTRON_RUN_AS_NODE, CODEX_THREAD_ID and CODEX_SANDBOX*. */
function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const k of Object.keys(env)) {
    if (k === 'ELECTRON_RUN_AS_NODE' || k === 'CODEX_THREAD_ID' || k.startsWith('CODEX_SANDBOX')) delete env[k]
  }
  return env
}

class Session {
  child: ChildProcessWithoutNullStreams
  log: string
  nextId = 1
  pending = new Map<number | string, (m: Msg) => void>()
  notes: Msg[] = []
  waiters: Array<(m: Msg) => boolean> = []
  /** Handler for agent -> client requests. Return the `result`, an `{__error}` object, or undefined to leave it unanswered. */
  onAgentRequest: (m: Msg) => Msg | undefined = (m) =>
    m.method === 'session/request_permission' ? { outcome: { outcome: 'cancelled' } } : { __error: { code: -32601, message: 'not supported by probe' } }
  private buf = ''
  private dec = new TextDecoder()

  constructor(public name: string) {
    this.log = path.join(outDir, `${name}.raw.ndjson`)
    writeFileSync(this.log, '')
    this.child = spawn('agy', ['acp', ...EXTRA_ARGS], { cwd: workDir, env: childEnv(), stdio: 'pipe', windowsHide: true })
    this.child.stdout.on('data', (b: Buffer) => this.onData(this.dec.decode(b, { stream: true })))
    this.child.stderr.on('data', (b: Buffer) => this.rec({ dir: 'err', raw: b.toString('utf8') }))
    this.child.on('exit', (code) => this.rec({ dir: 'exit', code }))
  }

  rec(o: Msg): void {
    appendFileSync(this.log, JSON.stringify(o) + '\n')
  }
  note(text: string): void {
    this.rec({ dir: 'note', text })
  }

  private onData(s: string): void {
    this.buf += s
    let i: number
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim()
      this.buf = this.buf.slice(i + 1)
      if (!line) continue
      let msg: Msg
      try {
        msg = JSON.parse(line)
      } catch {
        this.rec({ dir: 'err', raw: line })
        continue
      }
      this.rec({ dir: 'out', msg })
      this.dispatch(msg)
    }
  }

  private dispatch(msg: Msg): void {
    if (msg.id !== undefined && msg.method === undefined) {
      this.pending.get(msg.id)?.(msg)
      this.pending.delete(msg.id)
      return
    }
    if (msg.id !== undefined && msg.method !== undefined) {
      const r = this.onAgentRequest(msg)
      if (r !== undefined) {
        if (r.__error) this.sendRaw({ jsonrpc: '2.0', id: msg.id, error: r.__error })
        else this.sendRaw({ jsonrpc: '2.0', id: msg.id, result: r })
      }
    }
    this.notes.push(msg)
    this.waiters = this.waiters.filter((w) => !w(msg))
  }

  sendRaw(msg: Msg): void {
    this.rec({ dir: 'in', msg })
    this.child.stdin.write(JSON.stringify(msg) + '\n')
  }
  notify(method: string, params: Msg): void {
    this.sendRaw({ jsonrpc: '2.0', method, params })
  }
  request(method: string, params: Msg, timeoutMs = 60000): Promise<Msg> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), timeoutMs)
      this.pending.set(id, (m) => {
        clearTimeout(t)
        resolve(m)
      })
      this.sendRaw({ jsonrpc: '2.0', id, method, params })
    })
  }
  waitFor(pred: (m: Msg) => boolean, timeoutMs = 120000): Promise<Msg> {
    const hit = this.notes.find(pred)
    if (hit) return Promise.resolve(hit)
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout in waitFor')), timeoutMs)
      this.waiters.push((m) => {
        if (!pred(m)) return false
        clearTimeout(t)
        resolve(m)
        return true
      })
    })
  }

  handshake(): Promise<Msg> {
    return this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'agent-dashboard-probe', version: '0.0.0' },
    })
  }
  async newSession(): Promise<{ id: string; res: Msg }> {
    const r = await this.request('session/new', { cwd: workDir, mcpServers: [] })
    return { id: r.result?.sessionId as string, res: r }
  }
  /** One real prompt (counted). */
  prompt(sessionId: string, text: string, timeoutMs = 150000): Promise<Msg> {
    meta.turns++
    saveMeta()
    return this.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, timeoutMs)
  }
  async close(): Promise<void> {
    this.child.stdin.end()
    await new Promise((r) => setTimeout(r, 800))
    this.child.kill()
  }
}

/** Names + mtimes under ~/.gemini (stat only, no file is opened). */
function geminiSnapshot(): string[] {
  const root = path.join(homedir(), '.gemini')
  const out: string[] = []
  const walk = (d: string, depth: number): void => {
    let ents: import('node:fs').Dirent[]
    try {
      ents = readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of ents) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) {
        if (depth < 4) walk(p, depth + 1)
      } else {
        try {
          out.push(`${path.relative(root, p)} ${statSync(p).mtimeMs}`)
        } catch {
          /* gone */
        }
      }
    }
  }
  walk(root, 0)
  return out.sort()
}

const isPerm = (m: Msg): boolean => m.method === 'session/request_permission'
const pick =
  (kind: string) =>
  (m: Msg): Msg | undefined => {
    if (!isPerm(m)) return { __error: { code: -32601, message: 'not supported by probe' } }
    const opt = (m.params?.options as Msg[] | undefined)?.find((o) => o.kind === kind)
    return opt ? { outcome: { outcome: 'selected', optionId: opt.optionId } } : { outcome: { outcome: 'cancelled' } }
  }
const WRITE =
  process.env.PROBE_WRITE_PROMPT ?? 'Create a file named note.txt in the current directory containing the single line hello. Use a file-writing tool, then say done.'

type Scenario = (s: Session) => Promise<void>
const scenarios: Record<string, Scenario> = {
  // No turn: capabilities and session/new shape only.
  async init(s) {
    await s.handshake()
    await s.newSession()
  },
  async 'new-session'(s) {
    await s.handshake()
    const { id } = await s.newSession()
    meta.sessionIds['new-session'] = id
    if (MODEL) await s.request('session/set_model', { sessionId: id, modelId: MODEL })
    await s.prompt(id, 'Reply with the single word ok. Do not use any tools.')
  },
  async 'permission-allow'(s) {
    await s.handshake()
    const { id } = await s.newSession()
    s.onAgentRequest = pick('allow_once')
    if (MODEL) await s.request('session/set_model', { sessionId: id, modelId: MODEL })
    await s.prompt(id, WRITE)
  },
  async 'permission-reject'(s) {
    await s.handshake()
    const { id } = await s.newSession()
    s.onAgentRequest = pick('reject_once')
    if (MODEL) await s.request('session/set_model', { sessionId: id, modelId: MODEL })
    await s.prompt(id, WRITE.replace('note.txt', 'note2.txt'))
  },
  async 'allow-always'(s) {
    await s.handshake()
    const { id } = await s.newSession()
    const before = geminiSnapshot()
    s.onAgentRequest = pick('allow_always')
    if (MODEL) await s.request('session/set_model', { sessionId: id, modelId: MODEL })
    await s.prompt(id, WRITE.replace('note.txt', 'note4.txt'))
    await new Promise((r) => setTimeout(r, 1500))
    const after = geminiSnapshot()
    const changed = after.filter((l) => !before.includes(l))
    s.note(`~/.gemini entries before=${before.length} after=${after.length} changed/new=${JSON.stringify(changed)}`)
  },
  async 'bypass-flag'(s) {
    await s.handshake()
    const { id } = await s.newSession()
    let asked = 0
    s.onAgentRequest = (m) => {
      if (isPerm(m)) asked++
      return pick('allow_once')(m)
    }
    if (MODEL) await s.request('session/set_model', { sessionId: id, modelId: MODEL })
    await s.prompt(id, WRITE.replace('note.txt', 'note5.txt'))
    s.note(`permission requests with ${EXTRA_ARGS.join(' ')}: ${asked}`)
  },
  async cancel(s) {
    await s.handshake()
    const { id } = await s.newSession()
    if (MODEL) await s.request('session/set_model', { sessionId: id, modelId: MODEL })
    s.note('cancel during streaming')
    const p = s.prompt(id, 'Count from 1 to 60, one number per line, nothing else.')
    await s.waitFor((m) => m.params?.update?.sessionUpdate === 'agent_message_chunk', 60000).catch(() => undefined)
    s.notify('session/cancel', { sessionId: id })
    await p
    s.note('cancel while a permission request is pending')
    let pendingId: number | string | undefined
    s.onAgentRequest = (m) => {
      if (isPerm(m)) pendingId = m.id
      return undefined // never answered by us
    }
    const p2 = s.prompt(id, WRITE.replace('note.txt', 'note3.txt'))
    await s.waitFor(isPerm, 90000)
    s.notify('session/cancel', { sessionId: id })
    s.note(`pending permission id seen=${pendingId !== undefined}`)
    await p2
  },
  async 'set-model'(s) {
    await s.handshake()
    const { id, res } = await s.newSession()
    const first = res.result?.models?.availableModels?.[0]?.modelId ?? MODEL
    if (first) await s.request('session/set_model', { sessionId: id, modelId: first })
    const opts = (res.result?.configOptions as Msg[] | undefined) ?? []
    const modelOpt = opts.find((o) => o.category === 'model' || o.id === 'model')
    if (modelOpt) await s.request('session/set_config_option', { sessionId: id, configId: modelOpt.id, value: modelOpt.currentValue })
    await s.request('session/set_model', { sessionId: id, modelId: 'no-such-model' })
  },
  async 'set-effort'(s) {
    await s.handshake()
    const { id } = await s.newSession()
    await s.request('session/set_config_option', { sessionId: id, configId: 'thought_level', value: 'low' })
    await s.request('session/set_config_option', { sessionId: id, configId: 'thought_level', value: 'bogus' })
    await s.request('session/set_config_option', { sessionId: id, configId: 'mode', value: 'plan' })
  },
  async 'set-mode'(s) {
    await s.handshake()
    const { id, res } = await s.newSession()
    const modes = (res.result?.modes?.availableModes as Msg[] | undefined) ?? []
    for (const m of modes) await s.request('session/set_mode', { sessionId: id, modeId: m.id })
    await s.request('session/set_mode', { sessionId: id, modeId: 'no-such-mode' })
  },
  async load(s) {
    await s.handshake()
    const sid = meta.sessionIds['new-session']
    if (!sid) throw new Error('run new-session first')
    const r = await s.request('session/load', { sessionId: sid, cwd: workDir, mcpServers: [] })
    s.note(`session/load ok=${!r.error}`)
    if (process.env.PROBE_NO_TURN) return
    if (MODEL) await s.request('session/set_model', { sessionId: sid, modelId: MODEL })
    await s.prompt(sid, 'Reply with the single word again. Do not use any tools.')
  },
  async 'load-resume'(s) {
    await s.handshake()
    const sid = meta.sessionIds['new-session']
    if (!sid) throw new Error('run new-session first')
    const r = await s.request('session/resume', { sessionId: sid, cwd: workDir, mcpServers: [] })
    s.note(`session/resume ok=${!r.error}`)
  },
  async 'load-unknown'(s) {
    await s.handshake()
    await s.request('session/load', { sessionId: '00000000-1111-4222-8333-444444444444', cwd: workDir, mcpServers: [] })
    await s.request('session/resume', { sessionId: '00000000-1111-4222-8333-444444444444', cwd: workDir, mcpServers: [] })
  },
}

const names = only.length > 0 ? only : Object.keys(scenarios)
for (const n of names) {
  const fn = scenarios[n]
  if (!fn) throw new Error(`unknown scenario ${n}`)
  console.log(`== ${n} (turns so far: ${meta.turns})`)
  const s = new Session(n)
  try {
    await fn(s)
  } catch (e) {
    s.note(`scenario error: ${(e as Error).message}`)
    console.error(`scenario ${n} failed:`, (e as Error).message)
  } finally {
    await s.close()
  }
}
console.log(`real turns used: ${meta.turns}`)
