import type { Agent, AgentRunView, ControlledSession, PendingApproval, Provider, RoleView } from '@shared/types';
import type { ApprovalReveal } from '../layout/DockContext';

export type Mood = 'work' | 'approval' | 'idle' | 'error';

export interface OfficeActor {
  id: string;
  kind: 'main' | 'role' | 'native';
  provider: Provider;
  workspaceId: string;
  roleId: string | null;
  parentId: string | null;
  label: string;
  mood: Mood;
  sessionId: string | null;
  agentId: string | null;
  approval: ApprovalReveal | null;
  appearance: string;
}

const sessionMoods: Record<Exclude<ControlledSession['status'], 'ended'>, Mood> = {
  starting: 'work', running: 'work', idle: 'idle', waiting: 'idle', error: 'error',
};

function compareIds(a: string, b: string): number {
  if (a < b) return -1;
  return Number(a > b);
}

function oldestApproval(session: ControlledSession): ApprovalReveal | null {
  let oldest: PendingApproval | undefined;
  for (const pending of session.pending) {
    if (!oldest || pending.createdAt < oldest.createdAt ||
      (pending.createdAt === oldest.createdAt && compareIds(pending.id, oldest.id) < 0)) {
      oldest = pending;
    }
  }
  return oldest ? { id: oldest.id, sessionId: session.id } : null;
}

function fallbackAppearance(id: string, keys: string[]): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (Math.imul(hash, 31) + id.charCodeAt(i)) >>> 0;
  }
  return keys[hash % keys.length];
}

/** Appearance precedence: floor override (`main:<provider>` / `role:<roleId>`) > role.appearanceId > default. */
export function deriveActors({ sessions, runs, native, roles, appearances, enabledProviders, overrides }: {
  sessions: ControlledSession[];
  runs: AgentRunView[];
  native: { agent: Agent; parentSessionId: string }[];
  roles: RoleView[];
  appearances: string[];
  enabledProviders: ReadonlySet<Provider>;
  overrides: Record<string, string>;
}): OfficeActor[] {
  if (appearances.length === 0) return [];
  const sessionsById = new Map(sessions.map(session => [session.id, session]));
  const runsById = new Map(runs.map(run => [run.id, run]));
  const runsBySession = new Map(runs.map(run => [run.sessionId, run]));
  const rolesById = new Map(roles.map(role => [role.id, role]));
  const atlasKeys = new Set(appearances);
  const sortedKeys = [...atlasKeys].sort(compareIds);
  const variants = sortedKeys.filter(key => key.startsWith('a'));
  const fallbackKeys = variants.length ? variants : sortedKeys;
  const actors: { actor: OfficeActor; createdAt: number }[] = [];
  const sessionActors = new Map<string, OfficeActor>();

  for (const session of sessions) {
    if (session.status === 'ended' || session.endedAt !== null || !enabledProviders.has(session.provider)) continue;
    const run = runsBySession.get(session.id) ?? (session.agentId ? runsById.get(session.agentId) : undefined);
    const parentId = run?.parentId ?? session.parentId ?? null;
    const parent = parentId === null ? undefined : sessionsById.get(parentId);
    const workspaceId = parent ? parent.workspaceId : run?.workspaceId ?? session.workspaceId;
    if (workspaceId === null) continue;

    const agentId = run?.id ?? session.agentId ?? null;
    const kind = parentId !== null || agentId !== null ? 'role' : 'main';
    const roleId = run?.roleId ?? null;
    const customAppearance = roleId === null ? null : rolesById.get(roleId)?.appearanceId;
    const providerAppearance = `p-${session.provider}`;
    const defaultAppearance = kind === 'main' && atlasKeys.has(providerAppearance)
      ? providerAppearance : fallbackAppearance(session.id, fallbackKeys);
    const overrideKey = kind === 'main' ? `main:${session.provider}` : roleId === null ? null : `role:${roleId}`;
    const override = overrideKey !== null && Object.hasOwn(overrides, overrideKey) ? overrides[overrideKey] : undefined;
    const approval = oldestApproval(session);
    const actor: OfficeActor = {
      id: session.id, kind, provider: session.provider, workspaceId, roleId, parentId,
      label: run?.role || session.title || session.provider,
      mood: approval ? 'approval' : sessionMoods[session.status],
      sessionId: session.id, agentId, approval,
      appearance: override && atlasKeys.has(override) ? override
        : customAppearance && atlasKeys.has(customAppearance) ? customAppearance : defaultAppearance,
    };
    actors.push({ actor, createdAt: session.createdAt });
    sessionActors.set(session.id, actor);
  }

  for (const { agent, parentSessionId } of native) {
    if (agent.status === 'done' || !enabledProviders.has(agent.provider)) continue;
    const parent = sessionActors.get(parentSessionId);
    if (!parent) continue;
    const actor: OfficeActor = {
      id: agent.id, kind: 'native', provider: agent.provider, workspaceId: parent.workspaceId,
      roleId: null, parentId: parent.id, label: agent.task || agent.provider,
      mood: agent.status === 'err' ? 'error' : 'work',
      sessionId: null, agentId: agent.id, approval: null, appearance: fallbackAppearance(agent.id, fallbackKeys),
    };
    actors.push({ actor, createdAt: agent.startedAt });
  }

  return actors.sort((a, b) => a.createdAt - b.createdAt || compareIds(a.actor.id, b.actor.id)).map(({ actor }) => actor);
}
