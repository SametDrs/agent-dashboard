// Replays a Codex app-server or agy ACP transcript. Stdin may arrive ahead of
// the recording. CLI request ids belong to a separate namespace from client ids.
import { readFileSync } from 'node:fs'
import { createLineReader } from '../../src/providers/ndjson.ts'

const argv = process.argv.slice(2)
const flag = name => {
  const index = argv.indexOf(name)
  return index === -1 ? undefined : argv[index + 1]
}
const fixture = flag('--fixture')
if (!fixture) {
  process.stderr.write('fakeJsonRpc: --fixture missing\n')
  process.exit(2)
}
const exitAfter = Number(flag('--exit-after') ?? Infinity)
const garbage = argv.includes('--garbage')

function matches(expected, got) {
  if (expected.method !== undefined) {
    return got.method === expected.method && (got.id === undefined) === (expected.id === undefined)
  }
  return got.method === undefined && got.id === expected.id && ('result' in got || 'error' in got)
}

async function main() {
  const steps = readFileSync(fixture, 'utf8').split('\n').filter(line => line.trim()).map(line => JSON.parse(line))
  const stdin = process.stdin[Symbol.asyncIterator]()
  const queue = []
  const reader = createLineReader(line => {
    let msg
    try { msg = JSON.parse(line) } catch { return }
    if (msg && typeof msg === 'object' && !Array.isArray(msg)) queue.push(msg)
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
  await write(process.stdout, JSON.stringify({ method: 'fake/argv', params: { argv, cwd: process.cwd() } }))

  let count = 0
  const clientIds = new Map()
  for (const step of steps) {
    if (step.dir === 'in') {
      const got = await waitFor(step.msg)
      if (!got) break
      if (step.msg.method !== undefined && step.msg.id !== undefined) clientIds.set(step.msg.id, got.id)
    } else if (step.dir === 'out') {
      let msg = step.msg
      if (msg?.method === undefined && clientIds.has(msg?.id)) {
        const id = clientIds.get(msg.id)
        clientIds.delete(msg.id)
        msg = { ...msg, id }
      }
      if (garbage) await write(process.stdout, `garbage line ${count} {not json`)
      await write(process.stdout, msg === undefined ? String(step.raw) : JSON.stringify(msg))
      if (++count >= exitAfter) {
        await write(process.stderr, 'boom')
        process.exit(3)
      }
    } else if (step.dir === 'err') {
      await write(process.stderr, String(step.raw))
    } else if (step.dir === 'exit') {
      process.exitCode = step.code ?? 0
    }
    // Note rows contain recording metadata only.
  }
  // Real CLIs stay alive between turns and exit when the client closes stdin.
  while (!(await stdin.next()).done) { /* discard remaining input */ }
}

main().catch(err => {
  process.stderr.write(`fakeJsonRpc: ${err.message}\n`)
  process.exit(2)
})
