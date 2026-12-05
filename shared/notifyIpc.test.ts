import { expect, test } from 'vitest';
import { parseNotifyPayload, parseTrayState } from './notifyIpc';

test('payload parser enforces kinds, id charset and caps', () => {
  const ok = { id: 'approval:p1', kind: 'approval', title: 'Approval needed', body: 'run tests' };
  expect(parseNotifyPayload(ok)).toEqual(ok);
  expect(parseNotifyPayload({ ...ok, extra: 1 })).toEqual(ok);
  for (const kind of ['agentDone', 'agentError', 'stuck']) expect(parseNotifyPayload({ ...ok, kind })).not.toBeNull();
  expect(parseNotifyPayload({ ...ok, body: '' })).not.toBeNull();
  expect(parseNotifyPayload({ ...ok, body: 'x'.repeat(300), title: 't'.repeat(120), id: 'a'.repeat(128) })).not.toBeNull();
  for (const bad of [
    null, 'x', [], { ...ok, kind: 'limit' }, { ...ok, id: '' }, { ...ok, id: 'a b' }, { ...ok, id: 'a/b' }, { ...ok, id: 'a'.repeat(129) },
    { ...ok, title: '' }, { ...ok, title: 't'.repeat(121) }, { ...ok, body: 'b'.repeat(301) }, { ...ok, title: 'a\0b' },
    { ...ok, body: 'a\0' }, { ...ok, id: 1 }, { ...ok, body: undefined },
  ]) expect(parseNotifyPayload(bad)).toBeNull();
});

test('tray parser enforces the pending range and label caps', () => {
  const ok = { pending: 2, tooltip: 'Agent Dashboard', showLabel: 'Show', quitLabel: 'Quit' };
  expect(parseTrayState(ok)).toEqual(ok);
  expect(parseTrayState({ ...ok, pending: 0, tooltip: '' })).not.toBeNull();
  expect(parseTrayState({ ...ok, pending: 9999 })).not.toBeNull();
  for (const bad of [
    null, { ...ok, pending: -1 }, { ...ok, pending: 10000 }, { ...ok, pending: 1.5 }, { ...ok, pending: '1' },
    { ...ok, tooltip: 't'.repeat(121) }, { ...ok, showLabel: '' }, { ...ok, quitLabel: 'q'.repeat(41) }, { ...ok, showLabel: 'a\0' },
  ]) expect(parseTrayState(bad)).toBeNull();
});
