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

function fallbackAppearance(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (Math.imul(hash, 31) + id.charCodeAt(i)) >>> 0;
  }
  return `a${1 + hash % 6}`;
}

export function deriveActors({ sessions, runs, native, roles, appearances }: {
  sessions: ControlledSession[];
  runs: AgentRunView[];
  native: { agent: Agent; parentSessionId: string }[];
  roles: RoleView[];
  appearances: string[];
}): OfficeActor[] {
  const sessionsById = new Map(sessions.map(session => [session.id, session]));
  const runsById = new Map(runs.map(run => [run.id, run]));
  const runsBySession = new Map(runs.map(run => [run.sessionId, run]));
  const rolesById = new Map(roles.map(role => [role.id, role]));
  const disabledProviders = new Set(roles.filter(role => role.inactiveReason === 'provider-disabled').map(role => role.provider));
  const atlasKeys = new Set(appearances);
  const actors: { actor: OfficeActor; createdAt: number }[] = [];
  const sessionActors = new Map<string, OfficeActor>();

  // The caller filters disabled providers even when they have no roles in the snapshot.
  for (const session of sessions) {
    if (session.status === 'ended' || session.endedAt !== null || disabledProviders.has(session.provider)) continue;
    const run = runsBySession.get(session.id) ?? (session.agentId ? runsById.get(session.agentId) : undefined);
    const parentId = run?.parentId ?? session.parentId ?? null;
    const parent = parentId === null ? undefined : sessionsById.get(parentId);
    const workspaceId = parent ? parent.workspaceId : run?.workspaceId ?? session.workspaceId;
    if (workspaceId === null) continue;

    const agentId = run?.id ?? session.agentId ?? null;
    const kind = parentId !== null || agentId !== null ? 'role' : 'main';
    const roleId = run?.roleId ?? null;
    const customAppearance = roleId === null ? null : rolesById.get(roleId)?.appearanceId;
    const defaultAppearance = kind === 'main' ? `p-${session.provider}` : fallbackAppearance(session.id);
    const approval = oldestApproval(session);
    const actor: OfficeActor = {
      id: session.id, kind, provider: session.provider, workspaceId, roleId, parentId,
      label: run?.role || session.title || session.provider,
      mood: approval ? 'approval' : sessionMoods[session.status],
      sessionId: session.id, agentId, approval,
      appearance: customAppearance && atlasKeys.has(customAppearance) ? customAppearance : defaultAppearance,
    };
    actors.push({ actor, createdAt: session.createdAt });
    sessionActors.set(session.id, actor);
  }

  for (const { agent, parentSessionId } of native) {
    if (agent.status === 'done' || disabledProviders.has(agent.provider)) continue;
    const parent = sessionActors.get(parentSessionId);
    if (!parent) continue;
    const actor: OfficeActor = {
      id: agent.id, kind: 'native', provider: agent.provider, workspaceId: parent.workspaceId,
      roleId: null, parentId: parent.id, label: agent.task || agent.provider,
      mood: agent.status === 'err' ? 'error' : 'work',
      sessionId: null, agentId: agent.id, approval: null, appearance: fallbackAppearance(agent.id),
    };
    actors.push({ actor, createdAt: agent.startedAt });
  }

  return actors.sort((a, b) => a.createdAt - b.createdAt || compareIds(a.actor.id, b.actor.id)).map(({ actor }) => actor);
}
