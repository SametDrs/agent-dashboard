import { randomBytes } from 'node:crypto'
import type { StartOptions } from '../providers/types'

type SessionMcp = NonNullable<StartOptions['mcp']>
const DASHBOARD_TOOLS = new Set<string>(['list_roles', 'spawn_agent', 'get_agent_status', 'wait_agent', 'send_to_agent'])

export function createSessionMcp({ url, bearerToken }: Omit<SessionMcp, 'name'>): SessionMcp {
  // Leave room for the provider's MCP qualifier and the tool name.
  return { name: `agent_dashboard_${randomBytes(12).toString('hex')}`, url, bearerToken }
}

export type OrchestrationAvailability = 'available' | 'checking' | 'unsupported-cli' | 'local-server-unavailable' | 'child-session'

export const ORCHESTRATION_INSTRUCTIONS = [
  'If you are a parent session, consult list_roles for the currently available roles and their work descriptions.',
  'Use spawn_agent to delegate work across providers. Keep the returned agent id and use it with get_agent_status, wait_agent, and send_to_agent.',
  'Use the Dashboard tools for cross-provider delegation. Direct shell launches of other provider CLIs are outside this workflow.',
  'If you are a child session, complete the task assigned to your role yourself and report the result to your parent.',
].join('\n')

export function isDashboardTool(name: unknown): boolean {
  return typeof name === 'string' && DASHBOARD_TOOLS.has(name)
}

export function prepareSessionPrompt(instructions: string | undefined) {
  return {
    prepare(text: string): string {
      return instructions ? `<session_instructions>\n${instructions}\n</session_instructions>\n\n${text}` : text
    },
    sent(): void { instructions = undefined },
  }
}

export function validateSessionMcp(mcp: StartOptions['mcp']): void {
  if (!mcp) return
  const url = URL.parse(mcp.url)
  if (!/^agent_dashboard_[0-9a-f]{24}(?![\s\S])/.test(mcp.name) ||
      !url || !/^http:\/\/127\.0\.0\.1:\d+(?:\/|$)/.test(mcp.url) || /[\x00-\x20\x7f-\x9f?#\\]/.test(mcp.url) ||
      mcp.bearerToken.length < 32 || !/^[A-Za-z0-9._~+/-]+=*(?![\s\S])/.test(mcp.bearerToken) || mcp.url.includes(mcp.bearerToken)) {
    throw new Error('invalid dashboard MCP lease')
  }
}

/** Filter diagnostics and JSON lines before provider errors can propagate out of an adapter. */
export function sessionMcpRedactor(mcp: Pick<SessionMcp, 'url' | 'bearerToken'> | undefined, configPath?: string) {
  const replacement = '[redacted]'
  const secrets = new Map<string, boolean>()
  const jsonEscape = (text: string) => JSON.stringify(text).slice(1, -1)
  function addForms(value: string, ignoreCase = false): void {
    for (const raw of [value, value.replaceAll('/', '\\/')]) {
      const escaped = jsonEscape(raw)
      for (const form of [raw, escaped, jsonEscape(escaped)]) secrets.set(form, ignoreCase)
    }
  }
  if (mcp) {
    addForms(mcp.bearerToken)
    addForms(mcp.url)
  }
  if (configPath) {
    const windowsPath = /^[a-z]:|^\\\\/i.test(configPath)
    addForms(configPath, windowsPath)
    addForms(configPath.replaceAll('\\', '/'), windowsPath)
  }
  const literals = [...secrets].sort(([a], [b]) => b.length - a.length).map(([value, ignoreCase]) => ({
    match: new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), ignoreCase ? 'gi' : 'g'),
    prefix: ignoreCase ? value.toLowerCase() : value, ignoreCase,
  }))
  function redactLiterals(text: string): string {
    for (const { match } of literals) text = text.replace(match, replacement)
    return text
  }
  // A diagnostic may only contain a shortened or case-folded bearer value. Keep JSON delimiters intact.
  const bearer = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi
  let bearerPrefix = ''
  let bearerContinues = false
  let pending = ''
  return {
    text(text: string): string {
      const safe = redactLiterals(text)
      return mcp ? safe.replace(bearer, `$1${replacement}`) : safe
    },
    stderr(chunk: string, end = false): string {
      const text = redactLiterals(pending + chunk)
      let keep = 0
      if (!end) {
        for (const { prefix, ignoreCase } of literals) {
          for (let size = Math.min(text.length, prefix.length - 1); size > keep; size--) {
            const suffix = text.slice(-size)
            if ((ignoreCase ? suffix.toLowerCase() : suffix) !== prefix.slice(0, size)) continue
            keep = size
            break
          }
        }
      }
      pending = text.slice(text.length - keep)
      let safe = text.slice(0, text.length - keep)
      if (!mcp) return safe
      if (bearerContinues) {
        safe = safe.replace(/^[A-Za-z0-9._~+/=-]+/, '')
        if (!safe && !end) return ''
        bearerContinues = false
      }
      safe = bearerPrefix + safe
      safe = safe.replace(bearer, (match: string, label: string, offset: number) => {
        bearerContinues = !end && offset + match.length === safe.length
        return label + replacement
      })
      const partial = end || bearerContinues ? '' : safe.match(/\bb(?:e(?:a(?:r(?:e(?:r\s*)?)?)?)?)?(?![\s\S])/i)?.[0] ?? ''
      // Bound the whitespace held for an unfinished Authorization value.
      bearerPrefix = partial.length > 7 ? partial.slice(0, 7) : partial
      return safe.slice(0, safe.length - partial.length)
    },
  }
}
