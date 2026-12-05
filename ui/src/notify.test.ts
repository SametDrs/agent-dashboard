import { expect, test } from 'vitest';
import { DEFAULT_SETTINGS } from '@shared/types';
import { planNotifications, trayState, type NotifyInput } from './notify';
import type { T } from './i18n';

const prefs = DEFAULT_SETTINGS.notifications;
const empty: NotifyInput = { pending: [], runs: [] };
const approval = { id: 'p1', sessionId: 's1', summary: 'run tests' };
const run = (state: 'running' | 'completed' | 'failed') => ({ id: 'r1', state, role: 'editor', provider: 'codex' as const });

test('first snapshot never notifies', () => {
  const next = { pending: [approval], runs: [run('failed')] };
  expect(planNotifications(null, next, [{ kind: 'stuck', msg: 'x', agentId: 'a1' }], prefs)).toEqual([]);
});

test('an approval notifies once', () => {
  const next = { ...empty, pending: [approval] };
  const intents = planNotifications(empty, next, [], prefs);
  expect(intents).toEqual([{
    id: 'approval:p1', kind: 'approval', title: { key: 'notify.approval.title' }, body: { key: 'notify.approval.body', vars: { summary: 'run tests' } },
    target: { type: 'approval', sessionId: 's1', approvalId: 'p1' },
  }]);
  expect(planNotifications(next, next, [], prefs)).toEqual([]);
});

test('spawn approval notifies as approval', () => {
  const spawn = { id: 'spawn-1', sessionId: 's2', summary: 'Spawn reviewer' };
  const [intent] = planNotifications(empty, { ...empty, pending: [spawn] }, [], prefs);
  expect(intent).toMatchObject({ id: 'approval:spawn-1', kind: 'approval', target: { type: 'approval', sessionId: 's2', approvalId: 'spawn-1' } });
});

test('run completed and failed map to agentDone and agentError', () => {
  const running = { ...empty, runs: [run('running')] };
  expect(planNotifications(empty, running, [], prefs)).toEqual([]);
  expect(planNotifications(running, { ...empty, runs: [run('completed')] }, [], prefs)).toEqual([expect.objectContaining({
    id: 'run:r1:completed', kind: 'agentDone', target: { type: 'agentRun', id: 'r1' },
    body: { key: 'notify.run.body', vars: { role: 'editor', provider: 'Codex' } },
  })]);
  expect(planNotifications(running, { ...empty, runs: [run('failed')] }, [], prefs)).toEqual([expect.objectContaining({ id: 'run:r1:failed', kind: 'agentError' })]);
  const done = { ...empty, runs: [run('completed')] };
  expect(planNotifications(done, done, [], prefs)).toEqual([]);
});

test('stuck event notifies stuck, limit never notifies', () => {
  const msg = JSON.stringify({ k: 'agent', provider: 'claude', task: 'Fix bug', status: 'stuck' });
  const [stuck, ...rest] = planNotifications(empty, empty, [
    { kind: 'stuck', msg, agentId: 'claude:a1' },
    { kind: 'limit', msg: JSON.stringify({ k: 'limit', window: 'claude.weekly', pct: 90 }), agentId: null },
  ], prefs);
  expect(rest).toEqual([]);
  expect(stuck).toMatchObject({ kind: 'stuck', target: { type: 'agent', id: 'claude:a1' }, body: { key: 'event.agent.stuck', vars: { provider: 'Claude', task: 'Fix bug' } } });
  expect(stuck.id).toMatch(/^event:claude:a1:stuck:\d+$/);
  const [done] = planNotifications(empty, empty, [{ kind: 'done', msg, agentId: 'a2' }], prefs);
  const [err] = planNotifications(empty, empty, [{ kind: 'err', msg: 'plain', agentId: 'a2' }], prefs);
  expect([done.kind, err.kind]).toEqual(['agentDone', 'agentError']);
  expect(done.id).not.toBe(err.id);
  expect(err.body).toEqual({ key: 'notify.raw', vars: { text: 'plain' } });
});

test('disabled kind is skipped', () => {
  const off = { ...prefs, approval: false, stuck: false };
  expect(planNotifications(empty, { ...empty, pending: [approval] }, [{ kind: 'stuck', msg: 'x', agentId: 'a' }], off)).toEqual([]);
  expect(planNotifications({ ...empty, runs: [run('running')] }, { ...empty, runs: [run('failed')] }, [], off)).toHaveLength(1);
});

test('tray state counts pending approvals', () => {
  const t: T = (key, vars) => vars ? `${key} ${JSON.stringify(vars)}` : key;
  expect(trayState(0, t)).toEqual({ pending: 0, tooltip: 'tray.tooltip {"app":"Agent Dashboard"}', showLabel: 'tray.show', quitLabel: 'tray.quit' });
  expect(trayState(3, t)).toEqual({ pending: 3, tooltip: 'tray.tooltipPending {"app":"Agent Dashboard","n":3}', showLabel: 'tray.show', quitLabel: 'tray.quit' });
});

test('done and err events of a known agent run are skipped, stuck is kept', () => {
  const withRun = { ...empty, runs: [{ ...run('running'), sessionId: 'claude:child' }] };
  const events = (agentId: string) => (['done', 'err', 'stuck'] as const).map(kind => ({ kind, msg: 'x', agentId }));
  expect(planNotifications(withRun, withRun, events('claude:child'), prefs).map(i => i.kind)).toEqual(['stuck']);
  expect(planNotifications(withRun, withRun, events('r1'), prefs).map(i => i.kind)).toEqual(['stuck']);
  expect(planNotifications(withRun, withRun, events('claude:other'), prefs)).toHaveLength(3);
});

test('long agent ids keep a valid, unique, bounded id with the counter suffix', () => {
  const agentId = `claude:${'a'.repeat(300)}`;
  const [one, two] = planNotifications(empty, empty, [{ kind: 'done', msg: 'x', agentId }, { kind: 'done', msg: 'x', agentId }], prefs);
  for (const intent of [one, two]) expect(intent.id).toMatch(/^[A-Za-z0-9:_.-]{1,128}$/);
  expect(one.id).not.toBe(two.id);
  expect(one.id).toMatch(/:done:\d+$/);
  const [other] = planNotifications(empty, empty, [{ kind: 'done', msg: 'x', agentId: `claude:${'a'.repeat(299)}b` }], prefs);
  expect(other.id.replace(/:\d+$/, '')).not.toBe(one.id.replace(/:\d+$/, ''));
});
