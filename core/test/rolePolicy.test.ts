import { expect, it, vi } from 'vitest'
import type { ProviderInfo, Role } from '../../shared/types'
import { createSessionMcp, ORCHESTRATION_INSTRUCTIONS, sessionMcpRedactor, validateSessionMcp } from '../src/mcp/orchestration'
import { copyCapabilities, PROVIDER_CAPABILITIES, supportsRoleTools } from '../src/providers/capabilities'
import { rolePolicy } from '../src/roles/policy'

it('unsupported tool constraints block role launch', () => {
  const start = vi.fn()
  for (const provider of ['claude', 'codex', 'agy'] as const) {
    const info: ProviderInfo = { provider, available: true, efforts: [], capabilities: copyCapabilities(PROVIDER_CAPABILITIES[provider]) }
    const role: Role = { id: 'role', name: 'test', provider, model: null, effort: null, instructions: '',
      allowedTools: null, permissionMode: 'ask', workingFolder: 'shared', appearanceId: null }
    expect(rolePolicy(role, info)).toEqual({ ok: true, requiresBypassConfirmation: false, options: { permissionMode: 'ask' } })
    for (const allowedTools of [[], ['Read'], ['Bash(git *)']]) {
      const result = rolePolicy({ ...role, allowedTools }, info)
      if (result.ok) start(result.options)
      expect(result).toEqual({ ok: false, error: 'unsupported-role-policy' })
    }
    expect(rolePolicy(role, { ...info, provider: provider === 'claude' ? 'agy' : 'claude' })).toMatchObject({ ok: false })
    expect(rolePolicy({ ...role, permissionMode: 'plan' }, info).ok).toBe(provider !== 'codex')
    expect(rolePolicy({ ...role, permissionMode: 'bypass' }, info))
      .toEqual({ ok: true, requiresBypassConfirmation: true, options: { permissionMode: 'bypass' } })
  }
  expect(start).not.toHaveBeenCalled()
})

it('rejects inherited provider capability keys', () => {
  for (const key of ['constructor', '__proto__', 'toString']) {
    expect(supportsRoleTools(key as Role['provider'], ['Read'])).toBe(false)
  }
})

const lease = { url: 'http://127.0.0.1:1234/mcp/synthetic', bearerToken: 'synthetic-dashboard-test-value-0001' }

it('assigns a fresh MCP name for every lease', () => {
  const names = Array.from({ length: 16 }, () => createSessionMcp(lease).name)
  expect(new Set(names).size).toBe(names.length)
  for (const name of names) {
    expect(name).toMatch(/^agent_dashboard_[0-9a-f]{24}$/)
    expect(`mcp__${name}__get_agent_status`.length).toBeLessThanOrEqual(64)
    expect(ORCHESTRATION_INSTRUCTIONS).not.toContain(name)
  }
})

it('rejects short tokens, implicit ports, queries, fragments and controls', () => {
  const mcp = createSessionMcp(lease)
  expect(() => validateSessionMcp(mcp)).not.toThrow()
  expect(() => validateSessionMcp({ ...mcp, url: 'http://127.0.0.1:80/mcp/synthetic' })).not.toThrow()
  expect(() => validateSessionMcp({ ...mcp, bearerToken: 'short' })).toThrow('invalid dashboard MCP lease')
  expect(() => validateSessionMcp({ ...mcp, bearerToken: mcp.bearerToken + '\n' })).toThrow('invalid dashboard MCP lease')
  expect(() => validateSessionMcp({ ...mcp, name: mcp.name + '\n' })).toThrow('invalid dashboard MCP lease')
  for (const url of ['http://127.0.0.1/mcp/synthetic', lease.url + '?', lease.url + '#',
    lease.url + '?a=b', lease.url + '#fragment', lease.url + '\r', lease.url.replace('1234', '12\t34')]) {
    expect(() => validateSessionMcp({ ...mcp, url })).toThrow('invalid dashboard MCP lease')
  }
})

it('redacts raw and escaped lease details, including across stderr chunks', () => {
  const configPath = 'C:\\dashboard\\private\\mcp.json'
  const redactor = sessionMcpRedactor(createSessionMcp(lease), configPath)
  const escape = (value: string) => JSON.stringify(value).slice(1, -1)
  for (const value of [configPath, configPath.toLowerCase(), configPath.replaceAll('\\', '/'), lease.url]) {
    for (const form of [value, escape(value), escape(escape(value)), value.replaceAll('/', '\\/'),
      escape(value.replaceAll('/', '\\/'))]) {
      expect(redactor.text(form)).toBe('[redacted]')
      expect(redactor.stderr(form.slice(0, 7)) + redactor.stderr(form.slice(7), true)).toBe('[redacted]')
    }
  }
  expect(redactor.text('diagnostic: bEaReR truncated-test')).toBe('diagnostic: bEaReR [redacted]')
  expect(redactor.stderr('bEa') + redactor.stderr('ReR trunc') + redactor.stderr('ated-test!', true))
    .toBe('bEaReR [redacted]!')
})

it('bundles the provider-neutral orchestration workflow', () => {
  for (const tool of ['list_roles', 'spawn_agent', 'get_agent_status', 'wait_agent', 'send_to_agent']) {
    expect(ORCHESTRATION_INSTRUCTIONS).toContain(tool)
  }
})
