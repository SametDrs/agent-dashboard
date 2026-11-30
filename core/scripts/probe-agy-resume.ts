// Research probe (Task 10): can agy resume a conversation via ACP session/load or --conversation + stream-json?
// Logs only protocol message types and answers. Never reads auth files.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { ndJsonStream, PROTOCOL_VERSION, type AnyMessage } from '@agentclientprotocol/sdk'

const STEP_MS = 90_000
const seq: string[] = []
const log = (s: string): void => console.log(s)

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout after ${ms}ms: ${what}`)), ms)
    p.then(
      (v) => { clearTimeout(t); resolve(v) },
      (e) => { clearTimeout(t); reject(e) },
    )
  })
}

function kill(c: ChildProcess): void {
  try { c.kill() } catch { /* already gone */ }
}

class AcpClient {
  private child: ChildProcess
  private writer: WritableStreamDefaultWriter<AnyMessage>
  private nextId = 1
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  text = ''
  replayChunks = 0
  stderr = ''

  constructor(cwd: string, public label: string) {
    this.child = spawn('agy', ['acp'], { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    this.child.stderr!.on('data', (d: Buffer) => { this.stderr = (this.stderr + d.toString()).slice(-2000) })
    const stream = ndJsonStream(
      Writable.toWeb(this.child.stdin!) as WritableStream<Uint8Array>,
      Readable.toWeb(this.child.stdout!) as ReadableStream<Uint8Array>,
    )
    this.writer = stream.writable.getWriter()
    void this.readLoop(stream.readable.getReader())
  }

  private async readLoop(reader: ReadableStreamDefaultReader<AnyMessage>): Promise<void> {
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        this.onMessage(value as unknown as Record<string, unknown>)
      }
    } catch (e) {
      for (const p of this.pending.values()) p.reject(e as Error)
    }
  }

  private onMessage(m: Record<string, unknown>): void {
    const method = m.method as string | undefined
    const id = m.id as number | undefined
    if (method && id !== undefined) {
      seq.push(`${this.label} <- request ${method}`)
      // Agent asks the client for something: cancel permissions, refuse the rest. We only probe.
      const reply =
        method === 'session/request_permission'
          ? { jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } }
          : { jsonrpc: '2.0', id, error: { code: -32601, message: 'not supported by probe' } }
      void this.writer.write(reply as unknown as AnyMessage)
    } else if (method) {
      const upd = (m.params as { update?: { sessionUpdate?: string; content?: { text?: string } } } | undefined)?.update
      const kind = upd?.sessionUpdate
      seq.push(`${this.label} <- notification ${method}${kind ? `:${kind}` : ''}`)
      if (kind === 'agent_message_chunk' && typeof upd?.content?.text === 'string') this.text += upd.content.text
      if (kind === 'user_message_chunk' || kind === 'agent_message_chunk') this.replayChunks++
    } else if (id !== undefined) {
      seq.push(`${this.label} <- response #${id}${m.error ? ' (error)' : ''}`)
      const p = this.pending.get(id)
      if (p) {
        this.pending.delete(id)
        if (m.error) p.reject(new Error(JSON.stringify(m.error)))
        else p.resolve(m.result)
      }
    }
  }

  request(method: string, params: unknown, ms = STEP_MS): Promise<any> {
    const id = this.nextId++
    seq.push(`${this.label} -> request ${method}`)
    const p = new Promise<unknown>((resolve, reject) => this.pending.set(id, { resolve, reject }))
    void this.writer.write({ jsonrpc: '2.0', id, method, params } as unknown as AnyMessage)
    return withTimeout(p, ms, method)
  }

  close(): void { kill(this.child) }
}

function run(cmd: string, args: string[], ms: number): Promise<string> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: ms, windowsHide: true }, (err, stdout, stderr) =>
      resolve((stdout + (err ? `\n[error] ${err.message}\n${stderr}` : '')).trim()),
    )
  })
}

async function streamJsonResume(
  cwd: string,
  convId: string,
  msg: Record<string, unknown>,
): Promise<{ out: string[]; err: string; code: number | null }> {
  const args = ['--conversation', convId, '--input-format', 'stream-json', '--output-format', 'stream-json']
  const child = spawn('agy', args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  const out: string[] = []
  let err = ''
  let buf = ''
  child.stdout!.on('data', (d: Buffer) => {
    buf += d.toString()
    let i: number
    while ((i = buf.indexOf('\n')) >= 0) { out.push(buf.slice(0, i)); buf = buf.slice(i + 1) }
  })
  child.stderr!.on('data', (d: Buffer) => { err = (err + d.toString()).slice(-1500) })
  child.stdin!.write(JSON.stringify(msg) + '\n')
  const exited = new Promise<number | null>((r) => child.on('exit', (c) => r(c)))
  // Turn-based: stdin stays open for more turns, so end input after the first result or a timeout.
  const timer = setTimeout(() => child.stdin!.end(), 45_000)
  const check = setInterval(() => {
    if (out.some((l) => /"(?:event|type)"\s*:\s*"result"/.test(l))) child.stdin!.end()
  }, 500)
  const hard = setTimeout(() => kill(child), STEP_MS)
  const code = await exited
  clearTimeout(timer)
  clearInterval(check)
  clearTimeout(hard)
  if (buf.trim()) out.push(buf)
  return { out, err, code }
}

async function main(): Promise<void> {
  const cwd = mkdtempSync(join(tmpdir(), 'agy-probe-'))
  const answers: Record<string, string> = {}
  try {
    answers.version = await run('agy', ['--version'], 15_000)
    log(`agy version: ${answers.version}`)

    // Phase A: ACP
    const a = new AcpClient(cwd, 'A')
    let sessionId = ''
    try {
      const init = await a.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
      const caps = init?.agentCapabilities ?? {}
      answers.loadSession = String(!!caps.loadSession)
      log(`initialize: protocolVersion=${init?.protocolVersion} agentCapabilities=${JSON.stringify(caps)}`)
      log(`loadSession: ${answers.loadSession}`)
      const ns = await a.request('session/new', { cwd, mcpServers: [] })
      sessionId = ns.sessionId
      log(`session/new -> sessionId present: ${!!sessionId}`)
      const pr = await a.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'reply with OK' }] })
      log(`session/prompt stopReason: ${pr?.stopReason}; reply: ${JSON.stringify(a.text.slice(0, 80))}`)
    } catch (e) {
      log(`[A error] ${(e as Error).message}\nstderr tail: ${a.stderr}`)
    } finally {
      a.close()
    }

    // Phase B: restart + session/load
    if (answers.loadSession === 'true' && sessionId) {
      const b = new AcpClient(cwd, 'B')
      try {
        await b.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
        await b.request('session/load', { sessionId, cwd, mcpServers: [] })
        const replay = b.replayChunks
        log(`session/load ok; history replay chunks (user+agent): ${replay}`)
        b.text = ''
        await b.request('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: 'what did I ask before? one short sentence' }],
        })
        log(`follow-up reply: ${JSON.stringify(b.text.slice(0, 200))}`)
        answers.loadHistory = String(replay > 0 || /OK/i.test(b.text))
      } catch (e) {
        log(`[B error] ${(e as Error).message}\nstderr tail: ${b.stderr}`)
      } finally {
        b.close()
      }
    }

    // Phase C: --conversation + stream-json
    if (sessionId) {
      const q = 'what did I ask before? one short sentence'
      const candidates: Record<string, unknown>[] = [
        { event: 'user', message: { role: 'user', content: [{ type: 'text', text: q }] } },
        { event: 'user', message: q },
      ]
      for (let attempt = 1; attempt <= 2; attempt++) {
        const r = await streamJsonResume(cwd, sessionId, candidates[attempt - 1])
        const types = r.out.map((l) => {
          try { return String((JSON.parse(l) as { event?: unknown; type?: unknown }).event ?? (JSON.parse(l) as { type?: unknown }).type) } catch { return 'non-json' }
        })
        log(`[C attempt ${attempt}] exit=${r.code} stdout line types: ${types.join(',')}`)
        log(`[C attempt ${attempt}] result line: ${r.out.filter((l) => l.includes('"event":"result"')).join(' ').slice(0, 500)}`)
        if (r.err) log(`[C attempt ${attempt}] stderr tail: ${r.err}`)
        if (!r.err) break
      }
    }
  } finally {
    log('--- raw message type sequence ---')
    log(seq.join('\n'))
    rmSync(cwd, { recursive: true, force: true })
  }
}

main().then(
  () => process.exit(0),
  (e) => { console.error(e); process.exit(1) },
)
