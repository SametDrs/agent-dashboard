// Opt-in, loopback-only actions and evidence for the synthetic Electron replays.
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { appendFileSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const roles = new Set(['coder', 'scout'])
const tools = ['get_agent_status', 'list_roles', 'send_to_agent', 'spawn_agent', 'wait_agent']
const task = 'Inspect the synthetic notes'
const followUp = 'Check the synthetic notes again'
const resultLabels = new Map([
  ['Synthetic turn finished.', 'initial'], ['Synthetic follow-up finished.', 'follow-up'], [null, null],
])
const promptLabels = new Map([
  [task, 'task'], [followUp, 'follow-up'], ['Delegate the scratch task', 'delegate'],
  ['Continue the synthetic agy context', 'agy-load'], ['Record the hand-off context', 'handoff'],
])
const instructionEnd = '\n</session_instructions>\n\n'
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value) ? value : undefined
const isDashboard = name => typeof name === 'string' && /^agent_dashboard_[0-9a-f]+$/.test(name)
const sessionMethods = new Set(['thread/start', 'thread/resume', 'session/new', 'session/resume', 'session/load'])

function sameCwd(actual, expected) {
  if (typeof actual !== 'string' || !expected) return false
  const normalize = value => process.platform === 'win32' ? path.normalize(value).toLowerCase() : path.normalize(value)
  return normalize(actual) === normalize(expected)
}

function claudeServers(config) {
  if (!config) return []
  // Read only a lease file created by the app in the isolated test profile.
  const profile = process.env.AGENT_DASHBOARD_USER_DATA
  if (!profile) throw new Error('Missing synthetic profile')
  const root = path.join(profile, 'data', 'tmp', 'claude-mcp')
  const relative = path.relative(root, config)
  if (!/^lease-[\w-]+[\\/]mcp\.json$/.test(relative)) throw new Error('Unexpected synthetic lease file')
  return Object.entries(JSON.parse(readFileSync(config, 'utf8')).mcpServers)
    .filter(([name]) => isDashboard(name))
    .map(([, server]) => ({ url: server.url, authorization: server.headers?.Authorization, type: server.type }))
}

function codexServers(argv) {
  const servers = new Map()
  for (const [index, arg] of argv.entries()) {
    if (arg !== '-c') continue
    const match = /^mcp_servers\.(\w+)\.(url|bearer_token_env_var)=(.+)$/.exec(argv[index + 1])
    if (!match || !isDashboard(match[1])) continue
    const [, name, field, value] = match
    if (!servers.has(name)) servers.set(name, { type: 'http' })
    const server = servers.get(name)
    if (field === 'url') server.url = JSON.parse(value)
    else if (JSON.parse(value) === 'AD_CODEX_DASHBOARD_MCP_TOKEN' && process.env.AD_CODEX_DASHBOARD_MCP_TOKEN) {
      server.authorization = `Bearer ${process.env.AD_CODEX_DASHBOARD_MCP_TOKEN}`
    }
  }
  return [...servers.values()]
}

function acpServers(servers) {
  if (!Array.isArray(servers)) return []
  return servers.filter(server => isDashboard(server.name)).map(server => ({
    type: server.type, url: server.url,
    authorization: server.headers?.find(header => header.name === 'Authorization')?.value,
  }))
}

function summarizeStatus(status) {
  return {
    id: uuid(status.id),
    state: ['pending-approval', 'starting', 'running', 'waiting', 'idle', 'completed', 'failed', 'cancelled', 'ended']
      .includes(status.state) ? status.state : undefined,
    error: status.error === null || ['approval-denied', 'approval-expired', 'cancelled', 'interrupted', 'provider-disabled',
      'cli-not-found', 'unsupported-role-policy', 'spawn-failed', 'worktree-unavailable', 'turn-failed'].includes(status.error)
      ? status.error : 'unexpected',
    result: resultLabels.has(status.result) ? resultLabels.get(status.result) : 'unexpected',
  }
}

export function createFakeMcp(argv, protocol) {
  const flag = name => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined
  const reportPath = flag('--mcp-report')
  if (!reportPath) return undefined
  // Model discovery launches the same CLI in the temp directory, outside the fixture workspace.
  const report = sameCwd(process.cwd(), realpathSync(tmpdir())) ? `${reportPath}.probes` : reportPath
  const record = (call, fields = {}) => appendFileSync(report, JSON.stringify({ call, ...fields }) + '\n')
  const cwdMatches = sameCwd(process.cwd(), flag('--expected-cwd'))
  const role = flag('--mcp-role')
  const isClaude = protocol === 'claude'
  const isCodex = argv.includes('app-server')
  const resumed = isClaude && argv.includes('--resume')
  const config = flag('--mcp-config')
  let servers = []
  if (isClaude) servers = claudeServers(config)
  else if (isCodex) servers = codexServers(argv)
  record('launch', { pid: process.pid, cwdMatches, ...(isClaude && {
    nativeId: uuid(flag(resumed ? '--resume' : '--session-id')), resumed,
    nativeInstructions: argv.some(arg => arg === '--append-system-prompt' || arg.startsWith('--append-system-prompt=')),
  }), ...(isClaude || isCodex ? { mcpCount: servers.length } : {}) })

  function observe(msg) {
    if (sessionMethods.has(msg.method)) {
      if (!isCodex) servers = acpServers(msg.params?.mcpServers)
      record(msg.method, {
        cwdMatches: sameCwd(msg.params?.cwd, flag('--expected-cwd')),
        nativeId: uuid(msg.params?.sessionId ?? msg.params?.threadId), mcpCount: servers.length,
        ...(msg.method === 'thread/start' && { nativeInstructions: Boolean(msg.params?.developerInstructions) }),
      })
    }
    const call = isClaude ? msg.type : msg.method
    let text
    if (call === 'user') text = msg.message?.content
    else if (call === 'turn/start') text = msg.params?.input?.[0]?.text
    else if (call === 'session/prompt') text = msg.params?.prompt?.[0]?.text
    else return
    const prefixed = typeof text === 'string' && text.startsWith('<session_instructions>\n') && text.includes(instructionEnd)
    const userText = prefixed ? text.slice(text.indexOf(instructionEnd) + instructionEnd.length) : text
    record(call, { prompt: promptLabels.get(userText) ?? 'other', prefixed })
  }

  async function delegate() {
    if (!role) return
    let stage = 'connect'
    const client = new Client({ name: 'synthetic-dashboard-cli', version: '1.0.0' })
    try {
      const [server] = servers
      const url = URL.parse(server?.url ?? '')
      if (!roles.has(role) || servers.length !== 1 || server.type !== 'http' || !url || url.protocol !== 'http:' ||
          url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.search || url.hash ||
          !/^\/mcp\/[0-9a-f-]+$/.test(url.pathname) || !/^Bearer [0-9a-f]{64}$/.test(server.authorization)) {
        throw new Error('Missing synthetic loopback lease')
      }
      const transport = new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: server.authorization }, redirect: 'error' },
      })
      const short = { timeout: 5_000 }
      await client.connect(transport, short)
      stage = 'tools/list'
      const discovered = (await client.listTools(undefined, short)).tools.map(tool => tool.name).sort()
      record(stage, { count: discovered.length, matches: JSON.stringify(discovered) === JSON.stringify(tools) })

      async function call(name, args = {}, options = short) {
        stage = name
        const reply = await client.callTool({ name, arguments: args }, undefined, options)
        if (reply.isError || !reply.structuredContent) throw new Error('Synthetic tool call failed')
        return reply.structuredContent
      }
      const listed = await call('list_roles')
      const listedRole = listed.roles.find(entry => entry.name === role)
      record('list_roles', { count: listed.roles.length, role: listedRole?.name,
        provider: ['claude', 'codex', 'agy'].includes(listedRole?.provider) ? listedRole.provider : undefined,
        workingFolder: ['shared', 'worktree'].includes(listedRole?.workingFolder) ? listedRole.workingFolder : undefined })

      const spawn = await call('spawn_agent', { role, task })
      const id = uuid(spawn.id)
      record('spawn_agent', { id, state: ['starting', 'pending-approval'].includes(spawn.state) ? spawn.state : undefined })
      if (!id) throw new Error('Synthetic spawn did not return an id')

      async function wait() {
        const { agent, timedOut } = await call('wait_agent', { id, timeout: 20_000 }, { timeout: 23_000 })
        record('wait_agent', { ...summarizeStatus(agent), timedOut: typeof timedOut === 'boolean' ? timedOut : undefined })
        return agent.state
      }
      const state = await wait()
      if (state !== 'completed' || !argv.includes('--mcp-follow-up')) return
      record('get_agent_status', summarizeStatus(await call('get_agent_status', { id })))
      const sent = await call('send_to_agent', { id, message: followUp })
      record('send_to_agent', { id: uuid(sent.id), accepted: sent.accepted === true })
      await wait()
    } catch {
      record(stage, { failed: true })
    } finally {
      await client.close()
    }
  }

  return { observe, delegate }
}
