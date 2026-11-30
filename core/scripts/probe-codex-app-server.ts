// Probe of the `codex app-server` JSON-RPC protocol. Records raw logs (one `{dir,msg}` per line,
// dir: "in" = client -> server, "out" = server -> client, plus "err"/"exit"/"note") into <outDir>.
// Raw logs contain personal data: keep <outDir> outside the repo, then run redact-fixture.ts.
// Usage: PROBE_MODEL=<id> PROBE_EFFORT=<effort> npx tsx core/scripts/probe-codex-app-server.ts <outDir> [scenario ...]
// Scenarios: edge new-thread command-approval-accept command-approval-decline file-change-approval
//            accept-for-session interrupt resume resume-unknown
// Real Codex turns are counted (turns.json in <outDir>); the plan allows at most 10 in total.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'

type Msg = Record<string, any>

const outDir = process.argv[2]
if (!outDir) throw new Error('usage: probe-codex-app-server.ts <outDir> [scenario ...]')
mkdirSync(outDir, { recursive: true })
const only = process.argv.slice(3)
const metaFile = path.join(outDir, 'meta.json')
const meta: Msg = existsSync(metaFile) ? JSON.parse(readFileSync(metaFile, 'utf8')) : {}
const workDir: string = meta.workDir ?? mkdtempSync(path.join(tmpdir(), 'probe-codex-'))
meta.workDir = workDir
meta.threadIds ??= {}
meta.turns ??= 0
const saveMeta = (): void => writeFileSync(metaFile, JSON.stringify(meta, null, 2))
saveMeta()

const MODEL = process.env.PROBE_MODEL
const EFFORT = process.env.PROBE_EFFORT

/** Child env: process.env minus ELECTRON_RUN_AS_NODE, CODEX_THREAD_ID and CODEX_SANDBOX*. */
function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const k of Object.keys(env)) {
    if (k === 'ELECTRON_RUN_AS_NODE' || k === 'CODEX_THREAD_ID' || k.startsWith('CODEX_SANDBOX')) delete env[k]
  }
  return env
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

/** Native codex.exe: on PATH, else the npm global package vendor dir next to a codex.cmd shim on PATH. */
function resolveCodex(): string {
  const win = process.platform === 'win32'
  const name = win ? 'codex.exe' : 'codex'
  const dirs = (process.env.PATH ?? process.env.Path ?? '').split(path.delimiter).filter(Boolean)
  for (const d of dirs) if (isFile(path.join(d, name))) return path.join(d, name)
  if (win) {
    for (const d of dirs) {
      if (!isFile(path.join(d, 'codex.cmd'))) continue
      const scope = path.join(d, 'node_modules', '@openai')
      if (!existsSync(scope)) continue
      const stack = [scope]
      while (stack.length > 0) {
        const cur = stack.pop()!
        for (const e of readdirSync(cur, { withFileTypes: true })) {
          const p = path.join(cur, e.name)
          if (e.isDirectory()) stack.push(p)
          else if (e.name === 'codex.exe' && /[\\/]vendor[\\/][^\\/]+[\\/]bin[\\/]/.test(p)) return p
        }
      }
    }
  }
  throw new Error('codex binary not found')
}

class Session {
  child: ChildProcessWithoutNullStreams
  log: string
  nextId = 1
  pending = new Map<number | string, (m: Msg) => void>()
  notes: Msg[] = []
  waiters: Array<(m: Msg) => boolean> = []
  /** Handler for server -> client requests. Return the `result`, or undefined to leave unanswered. */
  onServerRequest: (m: Msg) => Msg | undefined | Promise<Msg | undefined> = () => ({})
  private buf = ''
  private dec = new TextDecoder()

  constructor(public name: string) {
    this.log = path.join(outDir, `${name}.raw.ndjson`)
    writeFileSync(this.log, '')
    this.child = spawn(resolveCodex(), ['app-server'], { cwd: workDir, env: childEnv(), stdio: 'pipe', windowsHide: true })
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
      void Promise.resolve(this.onServerRequest(msg)).then((result) => {
        if (result !== undefined) this.respond(msg.id, result)
      })
    }
    this.notes.push(msg)
    this.waiters = this.waiters.filter((w) => !w(msg))
  }

  sendRaw(msg: Msg): void {
    this.rec({ dir: 'in', msg })
    this.child.stdin.write(JSON.stringify(msg) + '\n')
  }

  notify(method: string, params?: Msg): void {
    this.sendRaw(params ? { method, params } : { method })
  }

  respond(id: number | string, result: Msg): void {
    this.sendRaw({ id, result })
  }

  request(method: string, params: Msg | undefined, extra: Msg = {}, timeoutMs = 60000): Promise<Msg> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), timeoutMs)
      this.pending.set(id, (m) => {
        clearTimeout(t)
        resolve(m)
      })
      this.sendRaw({ ...extra, id, method, ...(params ? { params } : {}) })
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

  async handshake(): Promise<Msg> {
    const init = await this.request('initialize', {
      clientInfo: { name: 'agent-dashboard-probe', title: null, version: '0.0.0' },
      capabilities: { experimentalApi: false, requestAttestation: false },
    })
    this.notify('initialized')
    return init
  }

  async close(): Promise<void> {
    this.child.stdin.end()
    await new Promise((r) => setTimeout(r, 800))
    this.child.kill()
  }
}

const policyParams = { approvalPolicy: 'untrusted', sandbox: 'workspace-write', cwd: workDir }

async function startThread(s: Session, extra: Msg = {}): Promise<string> {
  const models = await s.request('model/list', {})
  const first = models.result?.data?.[0]
  s.note(`model/list first=${first?.id ?? '?'}`)
  const r = await s.request('thread/start', { ...policyParams, ...(MODEL ? { model: MODEL } : {}), ...extra })
  return r.result.thread.id as string
}

/** Starts a turn and waits for `turn/completed`. Counts one real Codex turn. */
async function runTurn(s: Session, threadId: string, text: string, extra: Msg = {}, until?: () => Promise<unknown>): Promise<Msg> {
  meta.turns++
  saveMeta()
  const r = await s.request('turn/start', {
    threadId,
    input: [{ type: 'text', text, text_elements: [] }],
    ...(MODEL ? { model: MODEL } : {}),
    ...(EFFORT ? { effort: EFFORT } : {}),
    ...extra,
  })
  if (r.error) return r
  const turnId = r.result.turn.id as string
  if (until) await until()
  else await s.waitFor((m) => m.method === 'turn/completed' && m.params?.turn?.id === turnId)
  return r
}

const decide = (decision: unknown) => (m: Msg): Msg | undefined => {
  if (m.method === 'item/commandExecution/requestApproval' || m.method === 'item/fileChange/requestApproval') return { decision }
  if (m.method === 'execCommandApproval' || m.method === 'applyPatchApproval') return { decision: 'approved' }
  return undefined
}

type Scenario = (s: Session) => Promise<void>
const scenarios: Record<string, Scenario> = {
  // Protocol edge cases without any model turn.
  async edge(s) {
    s.note('pre-init request')
    await s.request('model/list', {})
    s.note('initialize')
    const init = await s.request('initialize', {
      clientInfo: { name: 'agent-dashboard-probe', title: null, version: '0.0.0' },
      capabilities: { experimentalApi: false, requestAttestation: false },
    })
    s.note(`initialize ok=${!init.error}`)
    s.note('model/list before initialized notification')
    await s.request('model/list', {})
    s.notify('initialized')
    s.note('second initialize')
    await s.request('initialize', { clientInfo: { name: 'x', title: null, version: '0' }, capabilities: null })
    s.note('model/list with jsonrpc:2.0 field')
    await s.request('model/list', {}, { jsonrpc: '2.0' })
    s.note('unknown method')
    await s.request('no/suchMethod', {})
    s.note('thread/resume unknown id')
    await s.request('thread/resume', { threadId: '019ffffe-0000-7000-8000-000000000000', excludeTurns: true })
    s.note('turn/start with extra collaborationMode field on unknown thread')
    await s.request('turn/start', {
      threadId: '019ffffe-0000-7000-8000-000000000000',
      input: [{ type: 'text', text: 'x', text_elements: [] }],
      collaborationMode: { mode: 'plan' },
    })
    s.note('thread/start (no turn)')
    const t = await s.request('thread/start', { ...policyParams })
    s.note('thread/start ok=' + !t.error)
  },

  async 'new-thread'(s) {
    await s.handshake()
    const id = await startThread(s)
    meta.threadIds['new-thread'] = id
    await runTurn(s, id, 'Reply with the single word ok. Do not use any tools.')
    await new Promise((r) => setTimeout(r, 500))
  },

  async 'command-approval-accept'(s) {
    await s.handshake()
    s.onServerRequest = decide('accept')
    const id = await startThread(s)
    await runTurn(s, id, 'Run exactly this shell command once and then say done: mkdir probe-out && echo hello > probe-out/a.txt')
  },

  async 'command-approval-decline'(s) {
    await s.handshake()
    s.onServerRequest = decide('decline')
    const id = await startThread(s)
    await runTurn(s, id, 'Run exactly this shell command once and then say done: mkdir probe-out2 && echo hello > probe-out2/a.txt')
  },

  async 'file-change-approval'(s) {
    await s.handshake()
    s.onServerRequest = decide('accept')
    const id = await startThread(s)
    await runTurn(s, id, 'Create a file named note.txt containing the single line hello, using a file edit (apply_patch), not a shell command. Then say done.')
  },

  async 'accept-for-session'(s) {
    await s.handshake()
    s.onServerRequest = decide('acceptForSession')
    const id = await startThread(s)
    await runTurn(
      s,
      id,
      'Run this exact shell command twice, as two separate tool calls one after the other, then say done: mkdir probe-s && echo hi > probe-s/b.txt && echo x',
    )
  },

  async interrupt(s) {
    await s.handshake()
    let pendingReq: Msg | undefined
    s.onServerRequest = (m) => {
      if (m.method.endsWith('/requestApproval')) pendingReq = m
      return undefined // never answered
    }
    const id = await startThread(s)
    const r = await runTurn(s, id, 'Run exactly this shell command once and then say done: mkdir probe-i && echo hi > probe-i/c.txt', {}, async () => {
      await s.waitFor((m) => typeof m.method === 'string' && m.method.endsWith('/requestApproval'))
    })
    const turnId = r.result.turn.id as string
    s.note('turn/start while turn is running (steer test)')
    meta.turns++
    saveMeta()
    await s.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'Also mention the word banana.', text_elements: [] }] })
    s.note('turn/interrupt while approval pending')
    await s.request('turn/interrupt', { threadId: id, turnId })
    await s.waitFor((m) => m.method === 'turn/completed' && m.params?.turn?.id === turnId, 30000)
    s.note(`pending request seen=${!!pendingReq}`)
    await new Promise((r2) => setTimeout(r2, 800))
  },

  async resume(s) {
    await s.handshake()
    const tid = meta.threadIds['new-thread']
    if (!tid) throw new Error('run new-thread first')
    const r = await s.request('thread/resume', { threadId: tid, excludeTurns: true, ...policyParams })
    s.note(`thread/resume ok=${!r.error}`)
    if (process.env.PROBE_NO_TURN) return // quota exhausted: record only the resume handshake
    s.onServerRequest = decide('accept')
    await runTurn(s, tid, 'Reply with the single word again. Do not use any tools.')
    await new Promise((r2) => setTimeout(r2, 500))
  },

  async 'resume-unknown'(s) {
    await s.handshake()
    await s.request('thread/resume', { threadId: '019ffffe-1111-7000-8000-000000000000', excludeTurns: true })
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
console.log(`real turns used: ${meta.turns}; home=${homedir() ? 'set' : ''}`)
