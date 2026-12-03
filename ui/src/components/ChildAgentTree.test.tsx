import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '@shared/types';
import type { Agent, AgentRunView, Session } from '@shared/types';
import { App } from '../App';
import { initialDashState, request, send, useCore } from '../coreStore';
import { controlledSession } from './testSession';

vi.mock('../coreStore', async importOriginal => ({
  ...await importOriginal<typeof import('../coreStore')>(), useCore: vi.fn(), request: vi.fn(), send: vi.fn(),
}));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

test('child selection stays under the parent tab and native children remain read-only', async () => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
  const parent = controlledSession({ id: 'parent', title: 'Parent', workspaceId: 'w1', nativeId: 'parent-native' });
  const child = controlledSession({ id: 'child', title: 'Child chat', parentId: parent.id, agentId: 'a1', workspaceId: 'w1', nativeId: 'child-native' });
  const native: Agent = { id: 'claude:native-agent', provider: 'claude', model: null, task: 'Native analysis', now: '', status: 'done',
    longToolCall: false, tokens: null, steps: 1, startedAt: 1, lastEventAt: 2, endedAt: 2, sessionId: 'claude:parent-native', link: 'exact',
    cwd: '/work/demo', diff: { files: 0, added: 0, removed: 0 } };
  const readers: Session[] = [parent, child].map(s => ({ id: `claude:${s.nativeId}`, provider: 'claude', model: null,
    project: s.title, workspace: '/work', cwd: s.cwd, startedAt: 1, active: true, endedAt: null, contextPct: null, tokens: null, agentIds: [] }));
  const run: AgentRunView = { id: 'a1', parentId: parent.id, sessionId: child.id, workspaceId: 'w1', roleId: 'r1', role: 'editor',
    provider: 'claude', taskPreview: 'Edit the guide', state: 'completed', result: null, error: null, updatedAt: 2 };
  const snapshot = { ...initialDashState, settings: DEFAULT_SETTINGS, connected: true,
    workspaces: [{ id: 'w1', path: '/work/demo', name: 'Demo', createdAt: 1, lastUsedAt: 1, archived: false }],
    controlled: [parent, child], agentRuns: [run], sessions: readers, agents: [native] };
  vi.mocked(useCore).mockReturnValue(snapshot);
  const { rerender } = render(<App />);
  expect(screen.queryByRole('tab', { name: /Child chat/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /editor/ }));
  expect(screen.getByRole('tab', { name: /Parent/ }).getAttribute('aria-selected')).toBe('true');
  expect(within(screen.getByRole('region', { name: 'Child chat' })).getByRole('textbox')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'View file changes' }));
  expect(send).toHaveBeenCalledWith({ type: 'subscribe', targetId: 'claude:child-native' });
  expect(within(screen.getByRole('dialog')).getByRole('button', { name: /Changes/ }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.keyDown(document, { key: 'Escape' });
  fireEvent.click(screen.getByRole('button', { name: 'Back to parent' }));
  fireEvent.click(screen.getByRole('button', { name: /Native analysis/ }));
  const transcript = screen.getByRole('dialog', { name: /Native analysis/ });
  expect(within(transcript).getByText('read-only')).toBeTruthy();
  expect(within(transcript).queryByRole('button', { name: /resume|hand off/i })).toBeNull();
  fireEvent.keyDown(document, { key: 'Escape' });
  fireEvent.click(screen.getByRole('button', { name: /Native analysis/ }));
  expect(screen.getByRole('dialog')).toBeTruthy();
  fireEvent.keyDown(document, { key: 'Escape' });

  vi.mocked(useCore).mockReturnValue({ ...snapshot, controlled: [parent, { ...child, endedAt: 3 }] });
  rerender(<App />);
  vi.mocked(request).mockResolvedValueOnce({ type: 'ctlReply', requestId: 1, ok: true, history: [{ sessionId: child.id,
    parentId: parent.id, provider: 'claude', title: child.title, firstUserText: null, endedAt: 3, canResume: true }] });
  fireEvent.click(screen.getByRole('button', { name: 'History' }));
  const resume = await screen.findByRole('button', { name: 'Resume' });
  vi.mocked(request).mockResolvedValueOnce({ type: 'ctlReply', requestId: 2, ok: true, sessionId: child.id });
  await act(async () => { fireEvent.click(resume); });
  expect(request).toHaveBeenLastCalledWith({ type: 'ctlHistoryResume', workspaceId: 'w1', sessionId: child.id });
  vi.mocked(useCore).mockReturnValue(snapshot);
  rerender(<App />);
  expect(screen.getByRole('tab', { name: /Parent/ }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByRole('region', { name: 'Child chat' })).toBeTruthy();
});
