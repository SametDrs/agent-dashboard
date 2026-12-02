import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  // On Windows an ordinary Node child can be killed by libuv's job when the fake CLI exits.
  detached: process.platform === 'win32', stdio: 'ignore', windowsHide: true,
})
const input = createInterface({ input: process.stdin })
input.on('line', line => {
  const { id, method } = JSON.parse(line)
  if (method === 'turn/start') process.exit(3)
  const results = {
    initialize: { userAgent: 'codex/0.172.0' },
    'model/list': { data: [] },
    'thread/start': { thread: { id: 'fake-thread' }, model: String(grandchild.pid) },
  }
  if (method in results) process.stdout.write(JSON.stringify({ id, result: results[method] }) + '\n')
})
input.on('close', () => process.exit(0))
