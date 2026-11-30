// Pure helpers for redact-fixture.ts (importable by tests; no side effects).

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json }

const PLACEHOLDER = /^00000000-0000-4000-8000-(\d{12})$/
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

/**
 * Maps real UUIDs to stable placeholders. Existing placeholders pass through unchanged, and numbering
 * continues after the highest placeholder found in `existingText` (for re-redacting committed fixtures).
 */
export function createUuidMapper(existingText = ''): { map(s: string): string; readonly size: number } {
  let counter = 0
  for (const m of existingText.matchAll(UUID_RE)) {
    const p = PLACEHOLDER.exec(m[0])
    if (p) counter = Math.max(counter, Number(p[1]))
  }
  const seen = new Map<string, string>()
  return {
    map: (s) =>
      s.replace(UUID_RE, (m) => {
        if (PLACEHOLDER.test(m)) return m
        const k = m.toLowerCase()
        let v = seen.get(k)
        if (!v) {
          v = `00000000-0000-4000-8000-${String(++counter).padStart(12, '0')}`
          seen.set(k, v)
        }
        return v
      }),
    get size() {
      return seen.size
    },
  }
}

const DELTA_FIELDS = ['text', 'partial_json', 'thinking'] as const

function deltaOf(o: { [k: string]: Json }): { delta: { [k: string]: Json }; field: string; index: Json } | null {
  // Codex app-server: `item/<kind>/delta`-style notifications carry `params.delta` (a string).
  const m = o.msg as { [k: string]: Json } | undefined
  if (m && typeof m.method === 'string' && /[dD]elta$/.test(m.method)) {
    const p = m.params as { [k: string]: Json } | undefined
    if (p && typeof p.delta === 'string') return { delta: p, field: 'delta', index: `${m.method}:${String(p.itemId ?? '')}` }
  }
  // agy ACP: `session/update` chunks carry `update.content.text`.
  if (m && m.method === 'session/update') {
    const p = m.params as { [k: string]: Json } | undefined
    const u = p?.update as { [k: string]: Json } | undefined
    const c = u?.content as { [k: string]: Json } | undefined
    if (u && c && typeof c.text === 'string' && /_chunk$/.test(String(u.sessionUpdate))) {
      return { delta: c, field: 'text', index: `${String(u.sessionUpdate)}:${String(p?.sessionId ?? '')}` }
    }
  }
  const ev = (o.msg as { [k: string]: Json } | undefined)?.event as { [k: string]: Json } | undefined
  if (!ev || ev.type !== 'content_block_delta') return null
  const delta = ev.delta as { [k: string]: Json } | undefined
  if (!delta) return null
  const field = DELTA_FIELDS.find((f) => typeof delta[f] === 'string')
  return field ? { delta, field, index: ev.index ?? null } : null
}

function splitEven(s: string, n: number): string[] {
  const out: string[] = []
  let prev = 0
  for (let i = 1; i <= n; i++) {
    let end = i === n ? s.length : Math.round((i * s.length) / n)
    const c = s.charCodeAt(end - 1)
    if (i < n && end > prev && c >= 0xd800 && c <= 0xdbff) end++ // keep surrogate pairs together
    end = Math.max(prev, Math.min(end, s.length))
    out.push(s.slice(prev, end))
    prev = end
  }
  return out
}

/**
 * Secrets can be split across consecutive stream deltas (UUIDs, temp-dir suffixes). Joins each run of
 * deltas of one content block, redacts the joined text, and re-splits it into the same number of chunks.
 * Runs whose text does not change are left untouched.
 */
export function redactDeltaRuns(lines: { [k: string]: Json }[], redact: (s: string) => string): void {
  let run: { delta: { [k: string]: Json }; field: string }[] = []
  let runIndex: Json = null
  const flush = (): void => {
    if (run.length > 0) {
      const field = run[0]!.field
      const joined = run.map((r) => r.delta[field] as string).join('')
      const redacted = redact(joined)
      if (redacted !== joined) {
        const parts = splitEven(redacted, run.length)
        run.forEach((r, i) => {
          r.delta[field] = parts[i]!
        })
      }
    }
    run = []
  }
  for (const l of lines) {
    const d = deltaOf(l)
    if (!d) {
      flush()
      continue
    }
    if (run.length > 0 && (run[0]!.field !== d.field || runIndex !== d.index)) flush()
    runIndex = d.index
    run.push(d)
  }
  flush()
}
