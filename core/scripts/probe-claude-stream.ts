// Probe of the `claude -p` stream-json protocol. Records raw NDJSON logs
// (one `{dir,msg}` per line) into <outDir>. Raw logs contain personal data:
// keep <outDir> outside the repo, then run redact-fixture.ts.
// Usage: npx tsx core/scripts/probe-claude-stream.ts <outDir> [scenario ...]
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type Msg = Record<string, any>

const outDir = process.argv[2]
if (!outDir) throw new Error('usage: probe-claude-stream.ts <outDir> [scenario ...]')
mkdirSync(outDir, { recursive: true })
const only = process.argv.slice(3)
const metaFile = join(outDir, 'meta.json')
const prev: Msg = existsSync(metaFile) ? JSON.parse(readFileSync(metaFile, 'utf8')) : {}
const workDir: string = prev.workDir ?? mkdtempSync(join(tmpdir(), 'probe-claude-'))
const sessionIds: Record<string, string> = prev.sessionIds ?? {}
let turns = 0

function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.CLAUDECODE
  delete env.CLAUDE_CODE_ENTRYPOINT
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

class Session {
  child: ChildProcessWithoutNullStreams
  log: string
  waiters: Array<(m: Msg) => boolean> = []
  canUse: (req: Msg) => Msg = () => ({ behavior: 'allow', updatedInput: {} })
  private buf = ''
  private dec = new TextDecoder()

  constructor(public name: string, args: string[]) {
    this.log = join(outDir, `${name}.raw.ndjson`)
    writeFileSync(this.log, '')
    this.child = spawn('claude', args, { cwd: workDir, env: childEnv(), stdio: 'pipe', windowsHide: true })
    this.child.stdout.on('data', (b: Buffer) => this.onData(this.dec.decode(b, { stream: true })))
    this.child.stderr.on('data', (b: Buffer) => this.rec({ dir: 'err', raw: b.toString('utf8') }))
    this.child.on('exit', (code) => this.rec({ dir: 'exit', code }))
  }

  rec(o: Msg): void {
    appendFileSync(this.log, JSON.stringify(o) + '\n')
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
        this.rec({ dir: 'out', raw: line })
        continue
      }
      this.rec({ dir: 'out', msg })
      if (msg.type === 'control_request' && msg.request?.subtype === 'can_use_tool') {
        this.respond(msg.request_id, this.canUse(msg.request))
      }
      this.waiters = this.waiters.filter((w) => !w(msg))
    }
  }

  send(msg: Msg): void {
    this.rec({ dir: 'in', msg })
    this.child.stdin.write(JSON.stringify(msg) + '\n')
  }

  respond(requestId: string, response: Msg): void {
    this.send({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } })
  }

  wait(pred: (m: Msg) => boolean, ms = 120000): Promise<Msg> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`${this.name}: timeout`)), ms)
      this.waiters.push((m) => {
        if (!pred(m)) return false
        clearTimeout(t)
        resolve(m)
        return true
      })
    })
  }

  async control(request: Msg, ms = 30000): Promise<Msg> {
    const id = randomUUID()
    const p = this.wait((m) => m.type === 'control_response' && m.response?.request_id === id, ms)
    this.send({ type: 'control_request', request_id: id, request })
    return p
  }

  /** Sends one user message and resolves with the `result` message. Counts as one real turn. */
  async turn(text: string): Promise<Msg> {
    turns++
    const p = this.wait((m) => m.type === 'result', 180000)
    this.send({ type: 'user', message: { role: 'user', content: text } })
    return p
  }

  async close(): Promise<void> {
    this.child.stdin.end()
    await new Promise<void>((r) => {
      const t = setTimeout(() => {
        this.child.kill()
        r()
      }, 5000)
      this.child.on('exit', () => {
        clearTimeout(t)
        r()
      })
    })
  }
}

function baseArgs(mode: string, sessionId: string, resume = false): string[] {
  return [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--include-partial-messages', '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio', '--permission-mode', mode,
    '--model', 'haiku', '--effort', 'low',
    ...(process.env.PROBE_EXTRA ? process.env.PROBE_EXTRA.split(' ') : []),
    ...(resume ? ['--resume', sessionId] : ['--session-id', sessionId]),
  ]
}

const scenarios: Record<string, () => Promise<void>> = {
  async 'new-session'() {
    const id = (sessionIds.main = randomUUID())
    const s = new Session('new-session', baseArgs('manual', id))
    await s.control({ subtype: 'initialize' })
    await s.turn('Reply with exactly the word: ok')
    await s.close()
  },
  async 'set-model'() {
    const s = new Session('set-model', baseArgs('manual', randomUUID()))
    await s.control({ subtype: 'initialize' })
    for (const r of [
      { subtype: 'set_model', model: 'haiku' },
      { subtype: 'set_model', model: 'sonnet' },
      { subtype: 'set_permission_mode', mode: 'acceptEdits' },
      { subtype: 'set_permission_mode', mode: 'manual' },
      { subtype: 'set_effort', effort: 'medium' },
      { subtype: 'set_effort_level', effort: 'medium' },
      { subtype: 'apply_flag_settings', settings: { effortLevel: 'medium' } },
      { subtype: 'set_max_thinking_tokens', max_thinking_tokens: 1024 },
      { subtype: 'get_settings' },
    ]) {
      await s.control(r).catch(() => undefined)
    }
    await s.control({ subtype: 'set_model', model: 'haiku' }).catch(() => undefined)
    await s.turn('Reply with exactly the word: ok')
    await s.close()
  },
  async 'approval-allow'() {
    const s = new Session('approval-allow', baseArgs('manual', randomUUID()))
    s.canUse = (req) => ({ behavior: 'allow', updatedInput: req.input })
    await s.control({ subtype: 'initialize' })
    await s.turn('Create a file hello.txt containing hi. Use the Write tool.')
    await s.close()
  },
  async 'approval-deny'() {
    const s = new Session('approval-deny', baseArgs('manual', randomUUID()))
    s.canUse = () => ({ behavior: 'deny', message: 'Denied by probe' })
    await s.control({ subtype: 'initialize' })
    await s.turn('Create a file deny.txt containing hi. Use the Write tool.')
    await s.close()
  },
  async 'allow-session'() {
    const s = new Session('allow-session', baseArgs('manual', randomUUID()))
    let n = 0
    s.canUse = (req) => {
      n++
      const sug = (req.permission_suggestions ?? []) as Msg[]
      return {
        behavior: 'allow',
        updatedInput: req.input,
        updatedPermissions: sug.map((x) => ({ ...x, destination: 'session' })),
      }
    }
    await s.control({ subtype: 'initialize' })
    await s.turn('Create a.txt containing hi, then b.txt containing hi. Use the Write tool, one call per file, in sequence.')
    const first = n
    s.rec({ dir: 'note', promptsAfterFirstTurn: first, promptsTotal: n })
    await s.close()
  },
  async interrupt() {
    const s = new Session('interrupt', baseArgs('manual', randomUUID()))
    await s.control({ subtype: 'initialize' })
    const p = s.turn('Count from 1 to 300, one number per line, no other text.')
    await s.wait((m) => m.type === 'stream_event' && m.event?.type === 'content_block_delta', 60000)
    await s.control({ subtype: 'interrupt' }).catch(() => undefined)
    await p
    await s.close()
  },
  async resume() {
    const id = sessionIds.main
    if (!id) throw new Error('resume needs a prior new-session run (session id in meta.json)')
    const s = new Session('resume', baseArgs('manual', id, true))
    await s.control({ subtype: 'initialize' })
    await s.turn('What single word did I ask you to reply with earlier? Answer with that word only.')
    await s.close()
  },
  async 'ask-question'() {
    const s = new Session('ask-question', baseArgs('manual', randomUUID()))
    s.canUse = (req) => {
      if (req.tool_name === 'AskUserQuestion') {
        const q = (req.input?.questions ?? []) as Msg[]
        const answers: Msg = {}
        for (const x of q) answers[x.question] = x.options?.[0]?.label ?? 'x'
        return { behavior: 'allow', updatedInput: { ...req.input, answers } }
      }
      return { behavior: 'allow', updatedInput: req.input }
    }
    await s.control({ subtype: 'initialize' })
    await s.turn('Use the AskUserQuestion tool to ask me whether I prefer red or blue (two options). Then say which one I picked.')
    await s.close()
  },
  async 'plan-exit'() {
    const s = new Session('plan-exit', baseArgs('plan', randomUUID()))
    s.canUse = (req) => ({ behavior: 'allow', updatedInput: req.input })
    await s.control({ subtype: 'initialize' })
    await s.turn('Plan how to create a file plan.txt containing hi (one step), then call ExitPlanMode with the plan.')
    await s.close()
  },
}

const order = ['new-session', 'set-model', 'approval-allow', 'approval-deny', 'allow-session', 'interrupt', 'resume', 'ask-question', 'plan-exit']
for (const name of order) {
  if (only.length && !only.includes(name)) continue
  try {
    await scenarios[name]()
    console.log(`ok ${name} (turns so far ${turns})`)
  } catch (e) {
    console.log(`FAIL ${name}: ${(e as Error).message} (turns so far ${turns})`)
  }
  writeFileSync(metaFile, JSON.stringify({ workDir, sessionIds }, null, 2))
}
console.log(`turns=${turns} workDir=${workDir}`)
process.exit(0)
