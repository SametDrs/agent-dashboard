// Replays a Codex app-server or agy ACP transcript. Stdin may arrive ahead of
// the recording. CLI request ids belong to a separate namespace from client ids.
import { readFileSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

// Plain JS on purpose: importing core's ndjson.ts would need Node type stripping,
// which older Node or Electron-as-Node runtimes lack (or warn about on stderr).
function createLineReader(onLine) {
  const decoder = new StringDecoder('utf8')
  let buf = ''
  const emit = raw => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line.length > 0) onLine(line)
  }
  return {
    push(chunk) {
      buf += decoder.write(chunk)
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        emit(buf.slice(0, i))
        buf = buf.slice(i + 1)
      }
    },
    end() {
      emit(buf + decoder.end())
      buf = ''
    },
  }
}

const argv = process.argv.slice(2)
const flag = name => {
  const index = argv.indexOf(name)
  return index === -1 ? undefined : argv[index + 1]
}
const fixture = flag('--fixture')
if (argv.at(-1) === '--version') {
  const agy = flag('--provider') === 'agy' || /(?:^|[\\/])agy-acp[\\/]/.test(fixture ?? '')
  console.log(agy ? '9.9.9' : 'codex-cli 9.9.9')
  process.exit(0)
}
if (argv.slice(-2).join(' ') === 'login status') {
  console.error('Logged in using ChatGPT')
  process.exit(0)
}
if (!fixture) {
  process.stderr.write('fakeJsonRpc: --fixture missing\n')
  process.exit(2)
}
let exitAfter = Infinity
if (argv.includes('--exit-after')) {
  const value = flag('--exit-after')?.trim()
  exitAfter = value ? Number(value) : NaN
  if (!Number.isFinite(exitAfter)) {
    process.stderr.write('fakeJsonRpc: --exit-after requires a finite number\n')
    process.exit(2)
  }
}
const garbage = argv.includes('--garbage')
const mcpReport = flag('--mcp-report')
const e2e = mcpReport || flag('--report') // --report is consumed by the e2e stdin preload.

function matches(expected, got) {
  if (expected.method !== undefined) {
    return got.method === expected.method && (got.id === undefined) === (expected.id === undefined)
  }
  // A reply matches only with the same kind: result for result, error for error.
  return got.method === undefined && got.id === expected.id
    && ('result' in got) === ('result' in expected) && ('error' in got) === ('error' in expected)
}

async function main() {
  const steps = readFileSync(fixture, 'utf8').split('\n').filter(line => line.trim()).map(line => JSON.parse(line))
  const mcp = mcpReport ? (await import('./fakeMcpClient.mjs')).createFakeMcp(argv, 'jsonrpc') : undefined
  const stdin = process.stdin[Symbol.asyncIterator]()
  const queue = []
  let replaying = true
  const reader = createLineReader(line => {
    let msg
    try { msg = JSON.parse(line) } catch { return }
    if (msg && typeof msg === 'object' && !Array.isArray(msg)) {
      mcp?.observe(msg)
      if (replaying) queue.push(msg)
    }
  })
  let eof = false
  async function waitFor(expected) {
    for (;;) {
      const index = queue.findIndex(msg => matches(expected, msg))
      if (index !== -1) return queue.splice(index, 1)[0]
      if (eof) return null
      const { done, value } = await stdin.next()
      if (done) {
        eof = true
        reader.end()
      } else {
        reader.push(value)
      }
    }
  }

  const write = (stream, line) => new Promise((resolve, reject) =>
    stream.write(line + '\n', err => err ? reject(err) : resolve()))
  const fail = async () => {
    await write(process.stderr, 'boom')
    process.exit(3)
  }
  if (exitAfter <= 0) await fail()
  if (!e2e) {
    await write(process.stdout, JSON.stringify({ method: 'fake/argv', params: { argv, cwd: process.cwd() } }))
  }

  let count = 0
  const clientIds = new Map()
  let starved = false // stdin ended before an expected input; only exit steps still apply
  for (const step of steps) {
    if (starved && step.dir !== 'exit') continue
    if (step.dir === 'in') {
      const got = await waitFor(step.msg)
      if (!got) {
        starved = true
        continue
      }
      if (step.msg.method !== undefined && step.msg.id !== undefined) clientIds.set(step.msg.id, got.id)
    } else if (step.dir === 'mcp') {
      await mcp?.delegate()
    } else if (step.dir === 'out') {
      let msg = step.msg
      if (msg?.method === undefined && clientIds.has(msg?.id)) {
        const id = clientIds.get(msg.id)
        clientIds.delete(msg.id)
        msg = { ...msg, id }
      }
      if (garbage) await write(process.stdout, `garbage line ${count} {not json`)
      await write(process.stdout, msg === undefined ? String(step.raw) : JSON.stringify(msg))
      if (++count >= exitAfter) await fail()
    } else if (step.dir === 'err') {
      await write(process.stderr, String(step.raw))
    } else if (step.dir === 'exit') {
      process.exitCode = step.code ?? 0
    }
    // Note rows contain recording metadata only.
  }
  // Real CLIs stay alive between turns and exit when the client closes stdin.
  replaying = false
  for (;;) {
    const { done, value } = await stdin.next()
    if (done) break
    if (mcp) reader.push(value)
  }
  if (mcp && !eof) reader.end()
}

main().catch(err => {
  process.stderr.write(e2e ? 'fakeJsonRpc: synthetic replay failed\n' : `fakeJsonRpc: ${err.message}\n`)
  process.exit(2)
})
