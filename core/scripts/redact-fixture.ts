// Redacts raw probe logs (probe-claude-stream.ts, probe-codex-app-server.ts) into committable fixtures.
// Usage: npx tsx core/scripts/redact-fixture.ts <rawDir> <fixtureDir> [claude|codex|agy]
// Reads <rawDir>/meta.json for the probe work dir. Output files: <name>.ndjson.
// The provider (default claude) selects provider-specific scrubs; agy (ACP) drops auth lines, maps session/tool-call ids and
// reuses the shared path/UUID rules.
import { homedir, userInfo } from 'node:os'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createUuidMapper, redactDeltaRuns, type Json } from './redactStream'

const [rawDir, outDir, providerArg] = process.argv.slice(2)
if (!rawDir || !outDir) throw new Error('usage: redact-fixture.ts <rawDir> <fixtureDir> [claude|codex|agy]')
const provider = providerArg ?? 'claude'
if (provider !== 'claude' && provider !== 'codex' && provider !== 'agy') throw new Error(`unknown provider ${provider}`)
mkdirSync(outDir, { recursive: true })

const meta = JSON.parse(readFileSync(join(rawDir, 'meta.json'), 'utf8')) as { workDir: string }
const fwd = (p: string) => p.replace(/\\/g, '/')
const HOME = 'C:/Users/user'
const WORK = 'C:/work/demo'

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const workRe = new RegExp(escRe(fwd(meta.workDir)).replace(/\//g, '[\\\\/]+'), 'gi')
const homeRe = new RegExp(escRe(fwd(homedir())).replace(/\//g, '[\\\\/]+') + '((?:[\\\\/]+[^"\\s`\'*:]*)?)', 'gi')
const dashWork = new RegExp(escRe(fwd(meta.workDir).replace(/[:/]/g, '-').replace(/-+/g, '-')).replace(/-/g, '-+'), 'gi')
const userName = userInfo().username
const suffixRe = new RegExp(escRe(fwd(meta.workDir).slice(-6)), 'g') // random temp-dir suffix, also when split across stream deltas

const SYNTH_COMMANDS: Json = [{ name: 'help', description: 'Example command', argumentHint: '' }]
const SYNTH_AGENTS: Json = ['general-purpose', 'Explore', 'Plan']

type Uuids = ReturnType<typeof createUuidMapper>
let callIds = new Map<string, string>() // Codex provider call ids -> stable placeholders (reset per file)

/** Codex lines that carry auth or attestation data are dropped entirely. */
function dropCodexLine(o: { [k: string]: Json }): boolean {
  const msg = o.msg as { [k: string]: Json } | undefined
  const method = typeof msg?.method === 'string' ? msg.method : ''
  return /^(attestation\/|account\/(updated|login|chatgptAuthTokens)|auth)/.test(method)
}

/** agy ACP lines that carry auth data are dropped entirely. */
function dropAgyLine(o: { [k: string]: Json }): boolean {
  const msg = o.msg as { [k: string]: Json } | undefined
  const method = typeof msg?.method === 'string' ? msg.method : ''
  return /^(authenticate|logout|auth)/.test(method)
}

/** Codex structural scrubs: host name, codexHome and account-bound fields. */
function scrubCodex(o: { [k: string]: Json }): void {
  const msg = o.msg as { [k: string]: Json } | undefined
  if (!msg) return
  const params = msg.params as { [k: string]: Json } | undefined
  if (msg.method === 'remoteControl/status/changed' && params) {
    params.serverName = 'host'
    if (params.installationId) params.installationId = '00000000-0000-4000-8000-0000000000aa'
  }
  const result = msg.result as { [k: string]: Json } | undefined
  if (result && 'codexHome' in result) result.codexHome = 'C:/Users/user/.codex'
}

function redactString(s: string, uuids: Uuids): string {
  let r = s
  r = r.replace(workRe, WORK)
  r = r.replace(homeRe, (_m, rest: string) => HOME + (rest ? fwd(rest) : ''))
  r = r.replace(dashWork, 'C--work-demo')
  r = r.replace(/probe-(?:claude|codex|agy)-[A-Za-z0-9]{6}/g, 'demo')
  r = r.replace(suffixRe, 'demo00')
  r = r.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, 'user@example.com')
  r = r.replace(/cc-msg-[0-9a-f]+/g, 'cc-msg-0')
  if (provider === 'codex' || provider === 'agy') r = r.replace(/\b(?:call|rs|msg|fc)_[A-Za-z0-9]{8,}\b/g, (m) => callIds.get(m) ?? (callIds.set(m, `call_${callIds.size + 1}`), callIds.get(m)!))
  r = r.replace(new RegExp(escRe(userName), 'gi'), 'user')
  r = uuids.map(r)
  return r
}

function walk(v: Json, key: string, uuids: Uuids): Json {
  if (typeof v === 'string') return key === 'signature' ? 'SIGNATURE' : redactString(v, uuids)
  if (Array.isArray(v)) return v.map((x) => walk(x, key, uuids))
  if (v && typeof v === 'object') {
    const o: { [k: string]: Json } = {}
    for (const [k, x] of Object.entries(v)) o[redactString(k, uuids)] = walk(x, k, uuids)
    return o
  }
  return v
}

/** Structural scrubs that string replacement cannot do: user content, account data, settings. */
function scrub(line: { [k: string]: Json }): void {
  const msg = line.msg as { [k: string]: Json } | undefined
  if (!msg) return
  if (msg.type === 'system' && (msg.subtype === 'hook_response' || msg.subtype === 'hook_started')) {
    for (const k of ['output', 'stdout', 'stderr']) if (k in msg) msg[k] = ''
  }
  if (msg.type === 'system' && msg.subtype === 'init') {
    msg.slash_commands = ['help']
    msg.skills = []
    msg.agents = SYNTH_AGENTS
    msg.plugins = []
    msg.tools = (msg.tools as string[]).filter((t) => !t.startsWith('mcp__'))
  }
  const resp = (msg.response as { [k: string]: Json } | undefined)?.response as { [k: string]: Json } | undefined
  if (msg.type === 'control_response' && resp) {
    if ('commands' in resp) resp.commands = SYNTH_COMMANDS
    if ('agents' in resp) resp.agents = SYNTH_AGENTS
    if ('account' in resp) resp.account = { email: 'user@example.com', organization: 'Example', subscriptionType: 'Claude Pro', apiProvider: 'firstParty' }
    if ('pid' in resp) resp.pid = 1234
    if ('effective' in resp) {
      const eff = resp.effective as { [k: string]: Json }
      resp.effective = { effortLevel: eff.effortLevel ?? null }
      resp.sources = ['userSettings', 'flagSettings']
      resp.applied = {}
    }
  }
  if (msg.type === 'result' && 'credential_expires_at' in msg) msg.credential_expires_at = 0
}

for (const f of readdirSync(rawDir)) {
  if (!f.endsWith('.raw.ndjson')) continue
  const name = f.replace('.raw.ndjson', '').replace(/\.nopt$/, '') + (f.includes('.nopt.') ? '-no-prompt-tool' : '')
  const uuids = createUuidMapper()
  callIds = new Map()
  const objs: { [k: string]: Json }[] = []
  for (const l of readFileSync(join(rawDir, f), 'utf8').split('\n')) {
    if (!l.trim()) continue
    const o = JSON.parse(l) as { [k: string]: Json }
    if (provider === 'codex') {
      if (dropCodexLine(o)) continue
      scrubCodex(o)
    } else if (provider === 'agy') {
      if (dropAgyLine(o)) continue
    } else scrub(o)
    objs.push(walk(o, '', uuids) as { [k: string]: Json })
  }
  redactDeltaRuns(objs, (s) => redactString(s, uuids)) // values split across stream deltas
  const out = objs.map((o) => JSON.stringify(o))
  writeFileSync(join(outDir, `${name}.ndjson`), out.join('\n') + '\n')
  console.log(`${name}.ndjson ${out.length} lines, ${uuids.size} uuids`)
}
