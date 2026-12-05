import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { Session } from '@shared/types';
import { controlledLinks, SessionGrid } from './SessionGrid';
import type { SessionEntry } from './SessionGrid';
import { controlledSession } from './testSession';

afterEach(cleanup);

function readerEntry(session: Partial<Session> & { id: string; provider: Session['provider'] }): SessionEntry {
  return {
    session: {
      model: null, project: 'demo', workspace: 'C:/work', cwd: 'C:/work/demo',
      startedAt: 1000, active: true, endedAt: null, contextPct: null, tokens: null, agentIds: [],
      ...session,
    },
    agents: [],
  };
}

test('codex reader session shows controlled badge', () => {
  const onPick = vi.fn();
  const onPickChat = vi.fn();
  const links = controlledLinks([
    controlledSession({ id: 'ctl-codex', provider: 'codex', nativeId: 'thread-42' }),
    controlledSession({ id: 'ctl-agy', provider: 'agy', nativeId: 'conv-7' }),
    controlledSession({ id: 'ctl-empty', provider: 'codex', nativeId: '' }),
  ]);
  render(
    <SessionGrid
      entries={[
        readerEntry({ id: 'codex:thread-42', provider: 'codex', project: 'codex-proj' }),
        readerEntry({ id: 'agy:conv-7', provider: 'agy', project: 'agy-proj' }),
      ]}
      onPick={onPick}
      controlled={links}
      onPickChat={onPickChat}
    />,
  );
  expect(screen.getAllByText('controlled')).toHaveLength(2);
  fireEvent.click(screen.getByText(/codex-proj/));
  expect(onPickChat).toHaveBeenCalledWith('ctl-codex');
  expect(onPick).not.toHaveBeenCalled();
});

test('controlled links skip ended sessions and unknown native ids', () => {
  const links = controlledLinks([
    controlledSession({ id: 'open', provider: 'codex', nativeId: 'thread-42' }),
    controlledSession({ id: 'ended', provider: 'codex', nativeId: 'thread-42', endedAt: 2 }),
    controlledSession({ id: 'other-ended', provider: 'agy', nativeId: 'conv-7', endedAt: 2 }),
    controlledSession({ id: 'empty', provider: 'codex', nativeId: '' }),
  ]);
  expect([...links]).toEqual([['codex:thread-42', 'open']]);
});

test('no sessions shows an empty state', () => {
  render(<SessionGrid entries={[]} onPick={() => {}} />);
  expect(screen.getByRole('status').classList.contains('state-empty')).toBe(true);
  expect(screen.getByText('No active sessions yet.')).toBeTruthy();
});
