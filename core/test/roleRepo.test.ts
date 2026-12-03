import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { RoleInput } from '../../shared/types';
import { openAppDb, type AppDb } from '../src/db';
import { createRoleRepo } from '../src/roles/repo';

let dir: string;
let db: AppDb;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'agent-dashboard-roles-')); db = openAppDb(dir); });
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

const role: RoleInput = {
  name: ' Custom-Role ', provider: 'claude', model: null, effort: null, instructions: 'Do the assigned work.',
  allowedTools: ['Read', 'mcp__test__inspect'], permissionMode: 'ask', workingFolder: 'worktree', appearanceId: 'sprite',
};

test('round-trips global roles, preserving an id on update', () => {
  const repo = createRoleRepo(db);
  const saved = repo.save(null, role);
  expect(saved).toEqual({ ...role, name: 'Custom-Role', id: expect.any(String) });
  expect(repo.get(saved.id)).toEqual(saved);
  expect(repo.list()).toContainEqual(saved);
  const updated = repo.save(saved.id, { ...role, name: 'CUSTOM-ROLE', allowedTools: [] });
  const reopened = openAppDb(dir);
  try {
    expect(createRoleRepo(reopened).get(saved.id)).toEqual(updated);
    expect(updated).toMatchObject({ id: saved.id, name: 'CUSTOM-ROLE', allowedTools: [] });
  } finally {
    reopened.close();
  }
  expect(repo.remove(saved.id)).toBe(true);
  expect(repo.remove(saved.id)).toBe(false);
  expect(repo.get(saved.id)).toBeNull();
});

test('rejects duplicate folded names on create and update', () => {
  const repo = createRoleRepo(db);
  const saved = repo.save(null, role);
  const other = repo.save(null, { ...role, name: 'other' });
  const duplicate = { ...role, name: ' custom-role ' };
  expect(() => repo.save(null, duplicate)).toThrow(expect.objectContaining({ code: 'role-name-taken' }));
  expect(() => repo.save(other.id, duplicate)).toThrow(expect.objectContaining({ code: 'role-name-taken' }));
  expect(repo.get(saved.id)).toEqual(saved);
  expect(repo.get(other.id)).toEqual(other);
});

test('rejects an update for an unknown role', () => {
  const repo = createRoleRepo(db);
  expect(() => repo.save('missing', role)).toThrow(expect.objectContaining({ code: 'unknown-role' }));
  expect(repo.list()).toHaveLength(6);
});

test('accepts role fields at their maximum lengths', () => {
  const repo = createRoleRepo(db);
  const name = 'a'.repeat(64);
  const atLimits = {
    ...role, name: ' '.repeat(192) + name, model: 'm'.repeat(256), effort: 'e'.repeat(32),
    instructions: 'x'.repeat(8000), allowedTools: Array.from({ length: 32 }, (_, i) => `Tool${i}`.padEnd(80, 'x')),
    appearanceId: 's'.repeat(64),
  };
  const saved = repo.save(null, atLimits);
  expect(repo.get(saved.id)).toEqual({ ...atLimits, id: saved.id, name });
});

test.each([
  { name: '-bad' }, { name: 'bad-' }, { name: 'café' }, { name: 'has spaces' }, { name: 'a'.repeat(65) },
  { name: 'a--b' }, { name: ' '.repeat(193) + 'a'.repeat(64) }, { name: ' ' },
  { model: '--flag' }, { model: 'a'.repeat(257) },
  { effort: 'a'.repeat(33) }, { effort: ' low' }, { effort: 'low\t' },
  { instructions: 'a'.repeat(8001) }, { instructions: 'a\0b' },
  { allowedTools: Array.from({ length: 33 }, (_, i) => `Tool${i}`) }, { allowedTools: [''] },
  { allowedTools: ['a'.repeat(81)] }, { allowedTools: ['a\0b'] },
  { appearanceId: 'a\0b' }, { appearanceId: '' }, { appearanceId: 'a'.repeat(65) },
])('does not save an invalid role with fields %j', fields => {
  const repo = createRoleRepo(db);
  expect(() => repo.save(null, { ...role, ...fields })).toThrow(expect.objectContaining({ code: 'invalid-input' }));
  expect(repo.list()).toHaveLength(6);
});

test.each(['[', 'null', '[123]'])('reads a corrupt allowed tools row (%j) as an empty list', json => {
  const repo = createRoleRepo(db);
  const saved = repo.save(null, role);
  db.raw().prepare('UPDATE roles SET allowed_tools_json = ? WHERE id = ?').run(json, saved.id);
  expect(repo.get(saved.id)).toEqual({ ...saved, allowedTools: [] });
  expect(repo.list()).toContainEqual({ ...saved, allowedTools: [] });
});

test('starter roles carry their provider settings and shared defaults', () => {
  const roles = createRoleRepo(db).list();
  expect(roles.map(({ name, provider, model, effort, permissionMode }) => [name, provider, model, effort, permissionMode])).toEqual([
    ['coder', 'codex', 'gpt-6.2-sol', 'high', 'ask'],
    ['coder-critical', 'claude', 'opus', 'high', 'ask'],
    ['researcher', 'agy', null, 'low', 'plan'],
    ['reviewer', 'claude', 'sonnet', 'medium', 'plan'],
    ['reviewer-critical', 'agy', 'gemini-4-neon-xhigh', 'xhigh', 'plan'],
    ['scout', 'claude', 'haiku', 'low', 'plan'],
  ]);
  for (const starter of roles) {
    expect(starter).toMatchObject({ workingFolder: 'shared', allowedTools: null, appearanceId: null, instructions: expect.stringMatching(/\S/) });
  }
});
