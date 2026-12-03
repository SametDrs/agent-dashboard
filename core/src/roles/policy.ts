import type { ProviderInfo, Role } from '../../../shared/types'
import { supportsRoleTools } from '../providers/capabilities'
import type { StartOptions } from '../providers/types'

type RolePolicy =
  | { ok: true; requiresBypassConfirmation: boolean; options: Pick<StartOptions, 'permissionMode' | 'roleTools'> }
  | { ok: false; error: 'unsupported-role-policy' }

export function rolePolicy(role: Role, provider: ProviderInfo): RolePolicy {
  const roleTools = role.allowedTools ?? undefined
  if (provider.provider !== role.provider ||
      !provider.capabilities.permissionModes.includes(role.permissionMode) ||
      !supportsRoleTools(role.provider, roleTools)) {
    return { ok: false, error: 'unsupported-role-policy' }
  }
  return {
    ok: true, requiresBypassConfirmation: role.permissionMode === 'bypass',
    options: { permissionMode: role.permissionMode, ...(roleTools && { roleTools }) },
  }
}
