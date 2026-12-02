import type { ControlledSession } from '@shared/types';

/** Shared fixture for the chat component tests. */
export function controlledSession(patch: Partial<ControlledSession> = {}): ControlledSession {
  return {
    id: 'c1', provider: 'claude', nativeId: 'n1', cwd: '/work/demo', title: 'Demo', model: 'sonnet', resolvedModel: null,
    workspaceId: null, handoffSourceSessionId: null, handoffPending: false,
    effort: 'high', permissionMode: 'ask', status: 'idle', live: true,
    models: [{ value: 'sonnet', label: 'Sonnet' }, { value: 'opus', label: 'Opus' }], efforts: ['low', 'high'],
    pending: [], costUsd: null, createdAt: 1, endedAt: null,
    capabilities: { permissionModes: ['ask', 'acceptEdits', 'plan', 'bypass'], liveModel: true, liveEffort: false, livePermissionMode: true, allowSession: true, chooseSessionId: true },
    tokens: null, contextWindow: null, ...patch,
  };
}
