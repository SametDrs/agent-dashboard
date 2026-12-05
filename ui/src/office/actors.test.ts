import { describe, expect, it } from 'vitest';
import type { Agent, AgentRunView, PendingApproval, RoleView } from '@shared/types';
import { controlledSession } from '../components/testSession';
import { deriveActors } from './actors';

const variants = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'];
const input: Parameters<typeof deriveActors>[0] = {
  sessions: [], runs: [], native: [], roles: [], appearances: ['p-claude', 'p-codex', 'p-agy', ...variants],
  enabledProviders: new Set(['claude', 'codex', 'agy']), overrides: {},
};
const root = controlledSession({ id: 'root', title: 'Root chat', workspaceId: 'parent-floor' });
const run: AgentRunView = {
  id: 'run', parentId: root.id, sessionId: 'child', workspaceId: 'run-floor', provider: 'codex',
  roleId: 'reviewer', role: 'Reviewer', taskPreview: '', updatedAt: 2, state: 'running', result: null, error: null,
};
const child = controlledSession({
  id: 'child', parentId: root.id, agentId: run.id, provider: 'codex', workspaceId: 'child-floor', createdAt: 2,
});
const role: RoleView = {
  id: run.roleId, name: run.role, provider: 'codex', appearanceId: 'custom-reviewer',
  model: null, effort: null, instructions: '', allowedTools: null, permissionMode: 'ask',
  workingFolder: 'worktree', inactiveReason: null,
};

function approval(id: string, createdAt: number): PendingApproval {
  return { id, createdAt, sessionId: root.id, tool: 'Edit', kind: 'tool', summary: '', detail: '', canAllowSession: false };
}

function native(status: Agent['status'], provider: Agent['provider'] = 'claude') {
  const agent: Agent = {
    id: `${provider}:${status}`, provider, status, task: 'Inspect project', now: '', model: null,
    longToolCall: false, tokens: null, steps: 0, startedAt: 2, lastEventAt: 3, endedAt: null,
    sessionId: 'claude:n1', link: 'exact', cwd: null, diff: { files: 0, added: 0, removed: 0 },
  };
  return { agent, parentSessionId: root.id };
}

describe('deriveActors', () => {
  it('ended sessions produce no actor', () => {
    expect(deriveActors({ ...input, sessions: [
      { ...root, status: 'ended' },
      { ...child, endedAt: 3 },
      controlledSession({ id: 'unattached' }),
    ] })).toEqual([]);
  });

  it('mood mapping', () => {
    const sessions = [
      { ...root, status: 'waiting' as const, pending: [approval('new', 5), approval('b', 1), approval('a', 1)] },
      ...(['starting', 'running', 'idle', 'waiting', 'error'] as const).map(status =>
        controlledSession({ id: status, status, workspaceId: root.workspaceId })),
    ];
    const actors = new Map(deriveActors({ ...input, sessions, native: [
      native('run'), native('stuck'), native('err'), native('done'),
    ] }).map(actor => [actor.id, actor]));

    expect(actors.get(root.id)).toMatchObject({
      kind: 'main', label: root.title, mood: 'approval', approval: { id: 'a', sessionId: root.id },
    });
    for (const [id, mood] of Object.entries({
      starting: 'work', running: 'work', idle: 'idle', waiting: 'idle', error: 'error',
      'claude:run': 'work', 'claude:stuck': 'work', 'claude:err': 'error',
    })) expect(actors.get(id)).toMatchObject({ mood, approval: null });
    expect(actors.has('claude:done')).toBe(false);
    expect(actors.get('claude:run')).toMatchObject({
      kind: 'native', agentId: 'claude:run', parentId: root.id, workspaceId: root.workspaceId,
    });
    expect(sessions[0].pending.map(item => item.id)).toEqual(['new', 'b', 'a']);
  });

  it('child session takes role and workspace from its agent run', () => {
    for (const session of [child, { ...child, agentId: undefined, parentId: undefined }]) {
      const actors = deriveActors({ ...input, sessions: [session, root], runs: [run] });
      expect(actors).toHaveLength(2);
      expect(actors.find(actor => actor.kind === 'role')).toMatchObject({
        id: child.id, sessionId: child.id, agentId: run.id, roleId: run.roleId, label: run.role,
        parentId: root.id, workspaceId: root.workspaceId, provider: child.provider,
      });
    }
  });

  it('shows the oldest pending approval even while a session is running', () => {
    const [actor] = deriveActors({ ...input, sessions: [
      { ...root, status: 'running', pending: [approval('z', 1), approval('a', 2)] },
    ] });

    expect(actor).toMatchObject({ mood: 'approval', approval: { id: 'z', sessionId: root.id } });
  });

  it('appearance uses role.appearanceId when the atlas has it, else provider key for main, else a stable hash of the id into a1..a6', () => {
    const scene = { ...input, sessions: [root, child], runs: [run], roles: [role], native: [native('run')] };
    const custom = deriveActors({ ...scene, appearances: [...input.appearances, role.appearanceId!] });
    expect(custom.find(actor => actor.id === child.id)?.appearance).toBe(role.appearanceId);

    const fallback = deriveActors(scene);
    expect(fallback.find(actor => actor.id === root.id)?.appearance).toBe('p-claude');
    for (const actor of fallback.filter(actor => actor.kind !== 'main')) expect(variants).toContain(actor.appearance);
    expect(deriveActors({ ...scene, sessions: [child, root], appearances: [...input.appearances].reverse() })).toEqual(fallback);
  });

  it('floor appearance override wins over role appearance', () => {
    const scene = { ...input, sessions: [root, child], runs: [run], roles: [role],
      appearances: [...input.appearances, role.appearanceId!] };
    const actors = deriveActors({ ...scene, overrides: { 'role:reviewer': 'a3', 'main:claude': 'a5' } });
    expect(actors.find(actor => actor.id === child.id)?.appearance).toBe('a3');
    expect(actors.find(actor => actor.id === root.id)?.appearance).toBe('a5');

    const missing = deriveActors({ ...scene, overrides: { 'role:reviewer': 'not-in-atlas', 'main:claude': 'toString' } });
    expect(missing.find(actor => actor.id === child.id)?.appearance).toBe(role.appearanceId);
    expect(missing.find(actor => actor.id === root.id)?.appearance).toBe('p-claude');
  });

  it('disabled providers produce no actor', () => {
    const actors = deriveActors({
      ...input,
      sessions: [root, child, { ...root, id: 'codex-root', provider: 'codex' }], runs: [run],
      native: [native('run', 'codex')], enabledProviders: new Set(['claude']),
    });

    expect(actors.map(actor => actor.id)).toEqual([root.id]);
  });

  it('uses supplied atlas keys and assigns different fallback appearances across ids', () => {
    const appearances = ['a2', 'a5'];
    const sessions = [{ ...root, id: 'root-a' }, { ...root, id: 'root-b' }];
    const observers = [native('run'), native('err')].map(entry => ({ ...entry, parentSessionId: sessions[0].id }));
    const scene = { ...input, sessions, native: observers, appearances };
    const actors = deriveActors(scene);

    expect(actors).toHaveLength(4);
    expect(actors.every(actor => appearances.includes(actor.appearance))).toBe(true);
    expect(new Set(actors.filter(actor => actor.kind === 'main').map(actor => actor.appearance)).size).toBe(2);
    expect(deriveActors({ ...scene, appearances: [...appearances].reverse() })).toEqual(actors);
  });

  it('orders actors by creation time and then id', () => {
    const later = { ...root, id: 'earlier-id', createdAt: 3 };
    const sameTime = { ...root, id: 'first', createdAt: root.createdAt };
    const actors = deriveActors({ ...input, sessions: [later, root, sameTime], native: [native('run')] });

    expect(actors.map(actor => actor.id)).toEqual([sameTime.id, root.id, 'claude:run', later.id]);
  });
});
