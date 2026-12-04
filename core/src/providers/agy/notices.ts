import type { AdapterEvent } from '../types'

export const AGY_MCP_UNAVAILABLE = 'unsupported-cli'

export type AgyMcpUnavailableNotice = Extract<AdapterEvent, { type: 'notice' }> & {
  code: 'warning'
  orchestration: typeof AGY_MCP_UNAVAILABLE
}

export function isAgyMcpUnavailableNotice(event: AdapterEvent): event is AgyMcpUnavailableNotice {
  return event.type === 'notice' && event.code === 'warning' &&
    'orchestration' in event && event.orchestration === AGY_MCP_UNAVAILABLE
}
