import { readdirSync, readFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const dir = path.join(__dirname, 'fixtures', 'codex-app-server')
const files = readdirSync(dir).filter((f) => f.endsWith('.ndjson'))
type Line = { dir: string; msg?: { method?: string; params?: { itemId?: string; delta?: string } } }

/** Text of every file plus every delta stream joined per item (secrets can be split across deltas). */
function texts(file: string): string[] {
  const raw = readFileSync(path.join(dir, file), 'utf8')
  const joined = new Map<string, string>()
  for (const l of raw.split('\n').filter(Boolean)) {
    const o = JSON.parse(l) as Line
    const p = o.msg?.params
    if (o.dir === 'out' && typeof o.msg?.method === 'string' && /[dD]elta$/.test(o.msg.method) && typeof p?.delta === 'string') {
      const k = `${o.msg.method}:${p.itemId ?? ''}`
      joined.set(k, (joined.get(k) ?? '') + p.delta)
    }
  }
  return [raw, ...joined.values()]
}

describe('codex-app-server fixtures contain no personal data', () => {
  const forbidden: Array<[string, RegExp]> = [
    ['os user name', new RegExp(userInfo().username.replace(/[^A-Za-z0-9]/g, '.'), 'i')],
    ['real email', /[A-Za-z0-9._%+-]+@(?!example\.com)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
    ['home path of a real user', /Users[\\/]+(?!user\b)[A-Za-z0-9._-]+/],
    ['temp path', /AppData|probe-codex-[A-Za-z0-9]{6}/],
  ]
  it('has fixtures', () => expect(files.length).toBeGreaterThanOrEqual(10))
  for (const f of files) {
    it(f, () => {
      for (const t of texts(f)) for (const [name, re] of forbidden) expect(re.test(t), `${f}: ${name}`).toBe(false)
    })
  }
  it('no raw (non-placeholder) UUID', () => {
    for (const f of files) {
      const raw = readFileSync(path.join(dir, f), 'utf8')
      for (const m of raw.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi)) {
        expect(m[0], f).toMatch(/^00000000-0000-4000-8000-\d{12}$/)
      }
    }
  })
})
