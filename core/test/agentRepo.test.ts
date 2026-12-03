import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { Role } from '../../shared/types';
import { openAppDb, type AppDb } from '../src/db';
import { createAgentRepo } from '../src/sessions/agentRepo';

const role: Role = {
  id: 'role', name: 'reviewer', provider: 'claude', model: null, effort: null, instructions: 'Review the changes.',
  allowedTools: ['Read'], permissionMode: 'plan', workingFolder: 'shared', appearanceId: null,
};
let dir: string;
let db: AppDb;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dashboard-agent-repo-'));
  db = openAppDb(dir);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('agent runs freeze the role, scope lookup to the parent and uniquely link the current child', () => {
  const agents = createAgentRepo(db);
  const frozen = { ...role, allowedTools: ['Read'] };
  const initial = { parentId: 'parent', workspaceId: 'workspace', role: frozen, task: 'Review the diff', now: 10 };
  agents.insert({ ...initial, id: 'first', state: 'starting' });
  agents.insert({ ...initial, id: 'second', state: 'pending-approval' });
  frozen.allowedTools.push('Write');
  expect(agents.get('first')?.role.allowedTools).toEqual(['Read']);
  agents.update('first', { sessionId: 'child', state: 'running', updatedAt: 20 });
  expect(() => agents.update('second', { sessionId: 'child' })).toThrow();
  expect(agents.getOwned('unrelated', 'first')).toBeNull();
  expect(agents.getOwned('parent', 'first')).toEqual({
    id: 'first', parentId: 'parent', sessionId: 'child', workspaceId: 'workspace', roleId: 'role', role: 'reviewer',
    provider: 'claude', taskPreview: 'Review the diff', state: 'running', result: null, error: null, updatedAt: 20,
  });
  expect(agents.list().map(run => run.id)).toEqual(['first', 'second']);
});
