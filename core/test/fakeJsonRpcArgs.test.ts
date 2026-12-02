import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { expect, it } from 'vitest'

it('rejects a non-numeric --exit-after before replaying the fixture', () => {
  const helper = join(__dirname, 'helpers', 'fakeJsonRpc.mjs')
  const fixture = join(__dirname, 'fixtures', 'agy-acp', 'set-mode.ndjson')
  const result = spawnSync(process.execPath, [helper, '--fixture', fixture, '--exit-after', 'oops'], {
    input: '',
    encoding: 'utf8',
    timeout: 3000,
  })

  expect(result.error).toBeUndefined()
  expect(result.status).toBe(2)
  expect(result.stderr).toMatch(/--exit-after.*number/i)
  expect(result.stdout).toBe('')
})
