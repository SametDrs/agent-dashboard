import { expect, test } from 'vitest';
import { requiresThresholdApproval } from '../src/sessions/spawnPolicy';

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
