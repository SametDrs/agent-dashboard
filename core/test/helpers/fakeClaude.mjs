// Fake `claude -p` stream-json CLI for adapter tests. Replays a recorded fixture
// (`{"dir":"in"|"out"|"err"|"exit"|"note", ...}` lines from core/test/fixtures/claude-stream).
//
// Before each group of `out` lines it waits for the matching `in` line on stdin:
// - same `type` (and `request.subtype` for a control_request; the fixture's request_id is then
//   mapped to the real id and rewritten in the matching `out` control_response);
// - for a control_response, the `response.request_id` must also match (the CLI's own ids are
//   replayed unchanged, so the adapter answers with them).
// Received lines that do not match yet stay queued (order-independent within the queue).
//
// Flags (all other argv is only echoed):
//   --fixture <path>   fixture to replay (required)
//   --report <path>    append JSON lines: first {argv,cwd,env}, then {stdin:<line>} per received line
//   --mcp-report <path>  report only selected e2e evidence and enable synthetic MCP fixture actions
//   --exit-after <n>   after n fixture `out` lines: write `boom` to stderr and exit with code 3
//   --garbage          write a non-JSON line before every `out` line
//   --ignore-eof       never exit on stdin EOF (tests close() kill path)
//   --grandchild       on exit (also after --exit-after), leave a grandchild holding stdout/stderr that writes
//                      a garbage line and a `result` line ~1.3 s later, then exits at ~1.6 s
//   --keep-session-id  replay the fixture's own session_id values; by default every top-level session_id
//                      in an `out` message is rewritten to the --session-id / --resume value (no fork)
//
// First stdout line: {"type":"fake_argv","argv":[...],"cwd":"..."}.
import { spawn } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'

const argv = process.argv.slice(2)
if (argv.at(-1) === '--version') {
  console.log('9.9.9 (Claude Code)')
  process.exit(0)
}
if (argv.slice(-2).join(' ') === 'auth login') {
  console.log('ad-fake-login-ok')
  process.exit(0)
}
if (argv.slice(-2).join(' ') === 'auth status') {
  console.log('{"loggedIn":true}')
  process.exit(0)
}
const flag = (name) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}
const fixture = flag('--fixture')
const report = flag('--report')
const mcpReport = flag('--mcp-report')
const exitAfter = flag('--exit-after') !== undefined ? Number(flag('--exit-after')) : Infinity
const garbage = argv.includes('--garbage')
const ignoreEof = argv.includes('--ignore-eof')
const grandchild = argv.includes('--grandchild')
const keepSessionId = argv.includes('--keep-session-id')
// The id the client asked for (--session-id <uuid> for a new session, --resume <uuid> for a resume).
const sessionId = flag('--session-id') ?? flag('--resume')

if (!fixture) {
  process.stderr.write('fakeClaude: --fixture missing\n')
  process.exit(2)
}

const ENV_KEYS = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'ELECTRON_RUN_AS_NODE']
if (report && !mcpReport) {
  const env = {}
  for (const k of ENV_KEYS) env[k] = process.env[k] ?? null
  appendFileSync(report, JSON.stringify({ argv, cwd: process.cwd(), env }) + '\n')
}

const write = (stream, s) => new Promise((resolve) => stream.write(s, () => resolve()))

// ---- stdin ----
const queue = []
let eof = false
let wake = null
let partial = ''
let mcp
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  partial += chunk
  let i
  while ((i = partial.indexOf('\n')) >= 0) {
    const line = partial.slice(0, i).replace(/\r$/, '')
    partial = partial.slice(i + 1)
    if (!line) continue
    if (report && !mcpReport) appendFileSync(report, JSON.stringify({ stdin: line }) + '\n')
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      continue
    }
    if (msg && typeof msg === 'object') mcp?.observe(msg)
    queue.push(msg)
  }
  if (wake) wake()
})
process.stdin.on('end', () => {
  eof = true
  if (wake) wake()
})

const idMap = new Map()

function matches(expected, got) {
  if (!got || got.type !== expected.type) return false
  if (expected.type === 'control_request') return got.request?.subtype === expected.request?.subtype
  if (expected.type === 'control_response') return got.response?.request_id === expected.response?.request_id
  return true
}

/** Resolves with the matched line, or null on EOF. */
async function waitFor(expected) {
  for (;;) {
    const idx = queue.findIndex((m) => matches(expected, m))
    if (idx >= 0) return queue.splice(idx, 1)[0]
    if (eof) return null
    await new Promise((r) => (wake = r))
    wake = null
  }
}

let exitCode = 0

async function finish() {
  if (ignoreEof) {
    setInterval(() => {}, 1 << 30)
    return
  }
  while (!eof) {
    await new Promise((r) => (wake = r))
    wake = null
  }
  spawnGrandchild()
  process.exit(exitCode)
}

function spawnGrandchild() {
  if (!grandchild) return
  const late = 'late garbage\n' + JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'late' }) + '\n'
  const code = `setTimeout(() => { try { process.stdout.write(${JSON.stringify(late)}) } catch {} }, 1300); setTimeout(() => process.exit(0), 1600)`
  spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'inherit', 'inherit'] }).unref()
}

async function main() {
  const steps = readFileSync(fixture, 'utf8').split('\n').filter(line => line.trim()).map(line => JSON.parse(line))
  for (const s of steps) if (s.dir === 'exit' && typeof s.code === 'number') exitCode = s.code
  if (mcpReport) {
    const { createFakeMcp } = await import('./fakeMcpClient.mjs')
    mcp = createFakeMcp(argv, 'claude')
    for (const msg of queue) if (msg && typeof msg === 'object') mcp.observe(msg)
  } else {
    await write(process.stdout, JSON.stringify({ type: 'fake_argv', argv, cwd: process.cwd() }) + '\n')
  }
  let outCount = 0
  for (const s of steps) {
    if (s.dir === 'in') {
      const got = await waitFor(s.msg)
      if (!got) return finish()
      if (s.msg.type === 'control_request') idMap.set(s.msg.request_id, got.request_id)
    } else if (s.dir === 'mcp') {
      await mcp?.delegate()
    } else if (s.dir === 'out') {
      if (garbage) await write(process.stdout, `garbage line ${outCount} {not json\n`)
      let line
      if (s.msg !== undefined) {
        let msg = s.msg
        // Fixtures carry their own session_id; reply with the one the client asked for unless --keep-session-id.
        if (sessionId && !keepSessionId && typeof msg.session_id === 'string') msg = { ...msg, session_id: sessionId }
        if (msg.type === 'control_response' && idMap.has(msg.response?.request_id)) {
          msg = { ...msg, response: { ...msg.response, request_id: idMap.get(msg.response.request_id) } }
        }
        line = JSON.stringify(msg)
      } else {
        line = String(s.raw)
      }
      await write(process.stdout, line + '\n')
      outCount++
      if (outCount >= exitAfter) {
        await write(process.stderr, 'boom\n')
        spawnGrandchild()
        process.exit(3)
      }
    } else if (s.dir === 'err') {
      await write(process.stderr, String(s.raw) + '\n')
    }
  }
  return finish()
}

main().catch((err) => {
  process.stderr.write(mcpReport ? 'fakeClaude: synthetic replay failed\n' : `fakeClaude: ${err && err.stack ? err.stack : err}\n`)
  process.exit(2)
})
