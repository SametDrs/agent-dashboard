// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { createDockview, type DockviewApi } from 'dockview';
import type { PropsWithChildren } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { AgentRunView, PendingApproval, Workspace } from '@shared/types';
import { App } from '../App';
import { controlledSession } from '../components/testSession';
import { initialDashState, onTerminal, request, send, useCore } from '../coreStore';
import { DockApiContext, usePanelVisible } from './DockContext';
import { PANEL_IDS } from './panels';
import { stubDockSize } from './testDock';

vi.mock('dockview', async importOriginal => {
  const actual = await importOriginal<typeof import('dockview')>();
  return { ...actual, createDockview: vi.fn(actual.createDockview) };
});

vi.mock('../coreStore', async importOriginal => ({
  ...await importOriginal<typeof import('../coreStore')>(),
  useCore: vi.fn(),
  request: vi.fn(),
  send: vi.fn(),
  onTerminal: vi.fn(() => () => {}),
}));

const workspace: Workspace = { id: 'w1', name: 'Workspace', path: '/work/sample', createdAt: 1, lastUsedAt: 1, archived: false };
const first = controlledSession({ id: 'first', title: 'First session', nativeId: 'first-native', workspaceId: workspace.id });
const second = controlledSession({ id: 'second', title: 'Second session', nativeId: 'second-native', workspaceId: workspace.id });
const oldest: PendingApproval = {
  id: 'oldest', sessionId: second.id, kind: 'tool', tool: 'Write', summary: 'Review oldest change',
  detail: '', canAllowSession: false, createdAt: 1,
};
const snapshot = { ...initialDashState, connected: true, workspaces: [workspace], controlled: [first, second] };

beforeEach(() => {
  stubDockSize();
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  vi.mocked(useCore).mockReturnValue(snapshot);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function dock(): DockviewApi {
  return vi.mocked(createDockview).mock.results.at(-1)?.value;
}

function publishApprovals(rerender: (app: React.JSX.Element) => void) {
  vi.mocked(useCore).mockReturnValue({ ...snapshot, controlled: [
    { ...first, pending: [{ ...oldest, id: 'newest', sessionId: first.id, createdAt: 2, summary: 'Review newer change' }] },
    { ...second, pending: [oldest] },
  ] });
  rerender(<App />);
}

function openOldestApproval() {
  fireEvent.click(screen.getByRole('button', { name: '2 pending approvals' }));
  expect(dock().activePanel?.id).toBe('chat');
  expect(screen.getByRole('tab', { name: /Second session/ }).getAttribute('aria-selected')).toBe('true');
  const chat = within(screen.getByRole('region', { name: 'Second session' }));
  expect(chat.getByText(oldest.summary)).toBeTruthy();
  expect(document.activeElement).toBe(chat.getByLabelText('Pending approvals'));
  return chat.getByRole('button', { name: 'Allow' });
}

test('pending badge reopens a closed chat panel', async () => {
  const { rerender } = render(<App />);
  act(() => dock().getPanel('chat')!.api.close());
  expect(dock().getPanel('chat')).toBeUndefined();
  const activeGroup = dock().activeGroup;
  publishApprovals(rerender);
  expect(screen.queryByText(oldest.summary)).toBeNull();
  const allow = openOldestApproval();
  expect(dock().getPanel('chat')?.group).toBe(activeGroup);
  vi.mocked(request).mockResolvedValueOnce({ type: 'ctlReply', requestId: 1, ok: true });
  await act(async () => { fireEvent.click(allow); });
  expect(request).toHaveBeenCalledExactlyOnceWith({
    type: 'ctlApprove', sessionId: second.id, approvalId: oldest.id, answer: { decision: 'allow' },
  });
});

test('pending badge activates a background chat tab', () => {
  const { rerender } = render(<App />);
  const chat = dock().getPanel('chat')!;
  const diff = dock().getPanel('diff')!;
  act(() => {
    chat.api.moveTo({ group: diff.group, position: 'center' });
    diff.api.setActive();
  });
  expect(chat.group.activePanel).toBe(diff);
  publishApprovals(rerender);
  openOldestApproval();
  expect(dock().getPanel('chat')).toBe(chat);
});

test('moving the chat panel keeps draft and selection', () => {
  render(<App />);
  fireEvent.click(screen.getByRole('tab', { name: /Second session/ }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: 'Keep this draft' } });
  const chat = dock().getPanel('chat')!;
  const office = dock().getPanel('office')!;
  act(() => {
    chat.api.moveTo({ group: office.group, position: 'center' });
    office.api.setActive();
    chat.api.setActive();
  });
  expect(chat.group).toBe(office.group);
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' }).value).toBe('Keep this draft');
  expect(screen.getByRole('tab', { name: /Second session/ }).getAttribute('aria-selected')).toBe('true');
});

test('empty dock offers reset and reopen', () => {
  render(<App />);
  act(() => { for (const panel of [...dock().panels]) panel.api.close(); });
  expect(dock().panels).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: 'Reset layout' }));
  expect(dock().panels.map(panel => panel.id).sort()).toEqual([...PANEL_IDS].sort());
  expect(screen.queryByRole('button', { name: 'Reset layout' })).toBeNull();
});

test('child chip shows running children and pending spawn with the agents panel closed', () => {
  const child = controlledSession({ id: 'child', parentId: first.id, title: 'Child', workspaceId: workspace.id, status: 'running' });
  const waiting: AgentRunView = { id: 'waiting', parentId: first.id, roleId: 'role', role: 'editor', provider: 'codex',
    taskPreview: 'Update docs', workspaceId: workspace.id, sessionId: null, state: 'pending-approval', error: null, result: null, updatedAt: 1 };
  vi.mocked(useCore).mockReturnValue({ ...snapshot, controlled: [first, child], agentRuns: [waiting] });
  render(<App />);
  act(() => dock().getPanel('agents')!.api.close());
  const tab = within(screen.getByRole('tab', { name: /First session.*1 running child.*Child approval pending/ }));
  expect(tab.getByText('1', { selector: '.workspace-child-count' })).toBeTruthy();
  expect(tab.getByText('⚠', { selector: '.workspace-child-pending' })).toBeTruthy();
});

test('diff panel follows the selected child and shows a reason without native id', () => {
  const child = controlledSession({ id: 'child', parentId: first.id, title: 'Child', workspaceId: workspace.id, nativeId: 'child-native' });
  const unpublished = { ...child, id: 'unpublished', title: 'Unpublished child', nativeId: '' };
  vi.mocked(useCore).mockReturnValue({ ...snapshot, controlled: [first, child, unpublished] });
  render(<App />);
  fireEvent.click(screen.getByRole('button', { name: 'Child' }));
  act(() => dock().getPanel('diff')!.api.setActive());
  const targetId = `${child.provider}:${child.nativeId}`;
  expect(send).toHaveBeenCalledWith({ type: 'subscribe', targetId });
  const notify = vi.mocked(onTerminal).mock.lastCall![0];
  act(() => notify({ type: 'diff', targetId, files: [{ path: 'notes.txt', added: 1, removed: 0, unified: '+Child change' }] }));
  expect(screen.getByText('+Child change')).toBeTruthy();
  act(() => dock().getPanel('agents')!.api.setActive());
  fireEvent.click(screen.getByRole('button', { name: 'Unpublished child' }));
  act(() => dock().getPanel('diff')!.api.setActive());
  expect(screen.getByText(/This session has no native ID yet\./)).toBeTruthy();
  expect(screen.queryByText('+Child change')).toBeNull();
});

test('usePanelVisible is false for a background tab and a hidden document', () => {
  render(<App />);
  const api = dock();
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const { result } = renderHook(() => usePanelVisible('chat'), {
    wrapper: ({ children }: PropsWithChildren) => <DockApiContext.Provider value={api}>{children}</DockApiContext.Provider>,
  });
  const chat = api.getPanel('chat')!;
  const diff = api.getPanel('diff')!;
  expect(result.current).toBe(true);
  act(() => {
    chat.api.moveTo({ group: diff.group, position: 'center' });
    diff.api.setActive();
  });
  expect(result.current).toBe(false);
  act(() => chat.api.setActive());
  expect(result.current).toBe(true);
  visibility.mockReturnValue('hidden');
  fireEvent(document, new Event('visibilitychange'));
  expect(result.current).toBe(false);
});
