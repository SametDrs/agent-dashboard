// What each provider can apply, known without a resolved adapter (a loaded session before its first resume, and
// the `providers` list while a binary is missing). An adapter's own `capabilities` equal its entry here.
import type { PermissionMode, Provider, ProviderCapabilities } from '../../../shared/types'

const ALL_MODES: readonly PermissionMode[] = ['ask', 'acceptEdits', 'plan', 'bypass']

export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

/**
 * - claude: everything live except effort (no effort control request, phase 2 probe).
 * - codex (provisional until the Task 5 adapter): no acceptEdits and no plan mode (plan is experimental, not in the
 *   pinned bindings); model, effort and approval policy are per-turn overrides.
 * - agy (agy ACP probe 2026-11-30): modes default/accept-edits/plan; bypass is a process flag (the adapter throws
 *   NeedsRestartError); effort = config option `thought_level`; no `allow_always`, so no session scope.
 */
export const PROVIDER_CAPABILITIES: Readonly<Record<Provider, Readonly<ProviderCapabilities>>> = {
  claude: { permissionModes: ALL_MODES, liveModel: true, liveEffort: false, livePermissionMode: true, allowSession: true, chooseSessionId: true },
  codex: { permissionModes: ['ask', 'bypass'], liveModel: true, liveEffort: true, livePermissionMode: true, allowSession: true, chooseSessionId: false },
  agy: { permissionModes: ALL_MODES, liveModel: true, liveEffort: true, livePermissionMode: true, allowSession: false, chooseSessionId: false },
}

// Claude denies both spellings of the native agent tool; the other CLIs have no verified equivalent.
export const CLAUDE_NATIVE_SUBAGENT_TOOLS = ['Task', 'Agent'] as const

/** Exact lists require excluding every unlisted tool, including those the CLI can auto-approve. */
const EXACT_ROLE_TOOL_LIST: Readonly<Record<Provider, boolean>> = {
  claude: false, // Built-in tool selection cannot restrict configured MCP tools.
  codex: false, // Sandbox and approval policies constrain execution, not tool names.
  agy: false, // ACP modes do not provide exact tool selection.
}

export function supportsRoleTools(provider: Provider, tools: readonly string[] | undefined): boolean {
  return Object.hasOwn(EXACT_ROLE_TOOL_LIST, provider) && (tools === undefined || EXACT_ROLE_TOOL_LIST[provider])
}

/** Efforts known without a resolved adapter. Codex reports them per model at init. agy: `thought_level` values. */
export const KNOWN_EFFORTS: Readonly<Record<Provider, readonly string[]>> = {
  claude: CLAUDE_EFFORTS,
  codex: ['low', 'medium', 'high', 'xhigh'],
  agy: ['low', 'medium', 'high', 'xhigh'],
}

/** A deep copy (capabilities travel in published state; nobody may mutate the shared table). */
export function copyCapabilities(c: Readonly<ProviderCapabilities>): ProviderCapabilities {
  return { ...c, permissionModes: [...c.permissionModes] }
}
