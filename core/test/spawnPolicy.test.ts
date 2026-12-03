import { expect, test } from 'vitest';
import type { Role, SpawnApprovalMode, SpawnApprovalReason } from '../../shared/types';
import { requiresThresholdApproval, spawnApprovalReasons } from '../src/sessions/spawnPolicy';

test('threshold matches premium models and xhigh or higher effort', () => {
  for (const [model, effort] of [
    ['Opus', 'low'], ['claude-opus-4-6', 'medium'], ['gemini-4-neon-low', 'low'],
    ['neon', 'medium'], ['gemini-flash-xhigh', 'low'], ['gemini-flash-max', null],
    ['codex', 'xhigh'], ['codex', 'MAX'], ['codex', 'ultra'],
    [null, 'low'], ['codex', null],
  ] as const) {
    expect(requiresThresholdApproval(model, effort), `${model} / ${effort}`).toBe(true);
  }
  for (const [model, effort] of [
    ['claude-sonnet-4-6', 'high'], ['gemini-flash-high', null], ['codex', 'medium'],
    ['copus-neonatal', 'low'], ['codex-xhighlighter', 'high'],
  ] as const) {
    expect(requiresThresholdApproval(model, effort), `${model} / ${effort}`).toBe(false);
  }
});

test.each([
  ['opus[1m]', 'high'], ['opusplan', 'low'], ['claude-opus4.6', 'medium'], ['gemini-neon2-low', 'low'],
  ['default', 'high'], [' DEFAULT ', 'low'], ['provider-default', 'medium'], [null, 'high'],
  ['sonnet', 'extreme'], ['gemini-flash-high', 'extreme'], ['sonnet', ''],
] as const)('threshold asks for model %s with effort %s', (model, effort) => {
  expect(requiresThresholdApproval(model, effort)).toBe(true);
});

const cheapRole: Role = {
  id: 'role', name: 'reviewer', provider: 'claude', model: 'sonnet', effort: 'low', instructions: '',
  permissionMode: 'ask', allowedTools: null, workingFolder: 'shared', appearanceId: null,
};

test.each<{ mode: SpawnApprovalMode; bypass: boolean; capacity: boolean; model: string; reasons: SpawnApprovalReason[] }>([
  { mode: 'never', bypass: false, capacity: false, model: 'sonnet', reasons: [] },
  { mode: 'never', bypass: false, capacity: true, model: 'opus', reasons: ['capacity'] },
  { mode: 'never', bypass: true, capacity: false, model: 'sonnet', reasons: ['always'] },
  { mode: 'threshold', bypass: false, capacity: false, model: 'sonnet', reasons: [] },
  { mode: 'threshold', bypass: true, capacity: false, model: 'sonnet', reasons: ['always'] },
  { mode: 'threshold', bypass: false, capacity: true, model: 'opus', reasons: ['threshold', 'capacity'] },
  { mode: 'threshold', bypass: true, capacity: true, model: 'opus', reasons: ['always', 'threshold', 'capacity'] },
  { mode: 'always', bypass: true, capacity: true, model: 'opus', reasons: ['always', 'capacity'] },
])('combines approval reasons for $mode, bypass=$bypass, capacity=$capacity, model=$model', ({ mode, bypass, capacity, model, reasons }) => {
  const role: Role = { ...cheapRole, model, permissionMode: bypass ? 'bypass' : 'ask' };
  expect(spawnApprovalReasons(role, mode, bypass, capacity)).toEqual(reasons);
});
