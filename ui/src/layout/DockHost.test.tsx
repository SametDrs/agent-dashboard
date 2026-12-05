// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { createDockview, type DockviewApi } from 'dockview';
import type { PropsWithChildren } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Agent, AgentRunView, PendingApproval, Workspace } from '@shared/types';
import { DEFAULT_SETTINGS } from '@shared/types';
import { App } from '../App';
import { controlledSession } from '../components/testSession';
import { initialDashState, onTerminal, request, send, useCore } from '../coreStore';
import { DockApiContext, usePanelVisible } from './DockContext';
import type { DockHandle } from './DockHost';
import { PANEL_IDS } from './panels';
import { stubDockSize } from './testDock';

vi.mock('dockview', async importOriginal => {
  const actual = await importOriginal<typeof import('dockview')>();
  return { ...actual, createDockview: vi.fn(actual.createDockview) };
});

const ready = vi.fn<(handle: DockHandle) => void>();
vi.mock('./DockHost', async importOriginal => {
  const actual = await importOriginal<typeof import('./DockHost')>();
  return { ...actual, DockHost: (props: React.ComponentProps<typeof actual.DockHost>) =>
    <actual.DockHost {...props} onReady={handle => { ready(handle); props.onReady(handle); }} /> };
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

test('office Chat selects its actor session and reopens the chat panel', () => {
  render(<App />);
  act(() => dock().getPanel('chat')!.api.close());

  fireEvent.click(screen.getByRole('button', { name: /Second session · Claude/ }));
  fireEvent.click(within(screen.getByRole('dialog', { name: second.title })).getByRole('button', { name: 'Chat' }));

  expect(dock().activePanel?.id).toBe('chat');
  expect(screen.getByRole('region', { name: second.title })).toBeDefined();
});

test('office Diff opens a controlled session without waiting for the reader to discover it', () => {
  render(<App />);
  fireEvent.click(screen.getByRole('button', { name: /Second session · Claude/ }));
  fireEvent.click(within(screen.getByRole('dialog', { name: second.title })).getByRole('button', { name: 'Diff' }));

  const terminal = screen.getByRole('dialog');
  expect(within(terminal).getByRole('button', { name: 'Changes (0)', pressed: true })).toBeDefined();
  expect(send).toHaveBeenCalledWith({ type: 'subscribe', targetId: `claude:${second.nativeId}` });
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

test('the badge reveals a maximized-away approval once and the card can be answered', async () => {
  const { rerender } = render(<App />);
  const api = dock();
  const chat = api.getPanel('chat')!;
  const diff = api.getPanel('diff')!;
  act(() => {
    api.layout(460, 230);
    diff.group.api.maximize();
  });
  publishApprovals(rerender);
  const allow = openOldestApproval();
  expect(api.hasMaximizedGroup()).toBe(false);
  const approvals = screen.getByLabelText('Pending approvals');
  expect(approvals.closest('.workspace-chat')).toBeTruthy();
  const focus = vi.spyOn(approvals, 'focus');
  act(() => { diff.group.api.maximize(); api.exitMaximizedGroup(); chat.api.setActive(); });
  fireEvent.click(screen.getByRole('tab', { name: /First session/ }));
  fireEvent.click(screen.getByRole('tab', { name: /Second session/ }));
  expect(focus).not.toHaveBeenCalled();
  expect(document.activeElement).not.toBe(screen.getByLabelText('Pending approvals'));
  expect(allow.isConnected).toBe(false);
  vi.mocked(request).mockResolvedValueOnce({ type: 'ctlReply', requestId: 1, ok: true });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Allow' })));
  expect(request).toHaveBeenCalledWith({ type: 'ctlApprove', sessionId: second.id, approvalId: oldest.id, answer: { decision: 'allow' } });
});

test('closing Chat preserves approval drafts and the in-flight submission lock', async () => {
  const question: PendingApproval = {
    ...oldest, kind: 'question', questions: [{ id: 'question', header: '', question: 'Which option?', options: [], multiSelect: false, allowOther: true }],
  };
  const pending = { ...second, pending: [question] };
  vi.mocked(useCore).mockReturnValue({ ...snapshot, controlled: [first, pending] });
  const { rerender } = render(<App />);
  const open = () => fireEvent.click(screen.getByRole('button', { name: '1 pending approval' }));
  const close = () => act(() => dock().getPanel('chat')!.api.close());
  const textbox = () => screen.getByRole<HTMLInputElement>('textbox', { name: /Other/ });
  const submit = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Send answer' });
  open();
  fireEvent.change(textbox(), { target: { value: 'My own answer' } });
  fireEvent.change(screen.getByRole('textbox', { name: /Reason/ }), { target: { value: 'Draft reason' } });
  close();
  open();
  expect(textbox().value).toBe('My own answer');
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: /Reason/ }).value).toBe('Draft reason');

  let reply!: (result: Awaited<ReturnType<typeof request>>) => void;
  vi.mocked(request).mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
  fireEvent.click(submit());
  close();
  open();
  expect(submit().disabled).toBe(true);
  fireEvent.click(submit());
  expect(request).toHaveBeenCalledExactlyOnceWith({
    type: 'ctlApprove', sessionId: second.id, approvalId: question.id, answer: { decision: 'answer', answers: { question: 'My own answer' } },
  });

  close();
  await act(async () => reply({ type: 'ctlReply', requestId: 1, ok: false, error: 'busy' }));
  open();
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(textbox().value).toBe('My own answer');
  expect(submit().disabled).toBe(false);
  vi.mocked(request).mockResolvedValueOnce({ type: 'ctlReply', requestId: 2, ok: true });
  await act(async () => fireEvent.click(submit()));
  close();
  open();
  expect(submit().disabled).toBe(true);
  vi.mocked(useCore).mockReturnValue(snapshot);
  rerender(<App />);
  vi.mocked(useCore).mockReturnValue({ ...snapshot, controlled: [first, pending] });
  rerender(<App />);
  expect(textbox().value).toBe('');
  expect(screen.queryByRole('alert')).toBeNull();
});

test('reused approval IDs isolate drafts by session and ignore late replies after removal', async () => {
  const question: PendingApproval = {
    ...oldest, kind: 'question', questions: [{ id: 'q', header: null, question: 'What now?', options: [], multiSelect: false, allowOther: true }],
  };
  const firstPending = { ...first, pending: [{ ...question, sessionId: first.id }] };
  const secondPending = { ...second, pending: [question] };
  const publish = (controlled: typeof snapshot.controlled) => vi.mocked(useCore).mockReturnValue({ ...snapshot, controlled });
  const pick = (name: string) => fireEvent.click(screen.getByRole('tab', { name: new RegExp(name) }));
  const other = () => screen.getByLabelText<HTMLInputElement>('Other');
  publish([firstPending, secondPending]);
  const { rerender } = render(<App />);
  pick('Second session');
  fireEvent.change(other(), { target: { value: 'Second answer' } });
  let reply!: (result: Awaited<ReturnType<typeof request>>) => void;
  vi.mocked(request).mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
  fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));
  pick('First session');
  expect(other().value).toBe('');
  fireEvent.change(other(), { target: { value: 'First answer' } });

  publish([firstPending, second]);
  rerender(<App />);
  publish([firstPending, secondPending]);
  rerender(<App />);
  pick('Second session');
  fireEvent.change(other(), { target: { value: 'Replacement answer' } });
  await act(async () => reply({ type: 'ctlReply', requestId: 1, ok: false, error: 'busy' }));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(other().value).toBe('Replacement answer');
  pick('First session');
  expect(other().value).toBe('First answer');
});

test('hidden Chat skips transcript geometry and restores its anchor or bottom pin', async () => {
  const item = (seq: number) => ({ kind: 'user' as const, seq, ts: 1, text: `Message ${seq}` });
  const publish = (seqs: number[]) => vi.mocked(useCore).mockReturnValue({
    ...snapshot, chat: { [second.id]: { items: seqs.map(item), hasMore: true, delta: '' } },
  });
  publish([2, 3]);
  const { rerender } = render(<App />);
  fireEvent.click(screen.getByRole('tab', { name: /Second session/ }));
  const log = screen.getByRole('log');
  const chat = dock().getPanel('chat')!;
  const diff = dock().getPanel('diff')!;
  let height = 1000;
  let anchorOffset = 0;
  const scrollHeight = vi.fn(() => height);
  Object.defineProperty(log, 'scrollHeight', { get: scrollHeight });
  Object.defineProperty(log, 'clientHeight', { value: 200 });
  Object.defineProperty(within(log).getByText('Message 2'), 'offsetTop', { get: () => anchorOffset });
  log.scrollTop = 200;
  fireEvent.scroll(log);
  act(() => diff.group.api.maximize());
  scrollHeight.mockClear();
  height = 1350;
  anchorOffset = 300;
  publish([1, 2, 3, 4]);
  rerender(<App />);
  fireEvent.scroll(log);
  expect(scrollHeight).not.toHaveBeenCalled();
  await act(async () => dock().exitMaximizedGroup());
  expect(log.scrollTop).toBe(500);

  log.scrollTop = height - 200;
  fireEvent.scroll(log);
  act(() => { chat.api.moveTo({ group: diff.group, position: 'center' }); diff.api.setActive(); });
  scrollHeight.mockClear();
  height = 1400;
  publish([1, 2, 3, 4, 5]);
  rerender(<App />);
  fireEvent.scroll(log);
  expect(scrollHeight).not.toHaveBeenCalled();
  act(() => chat.api.setActive());
  expect(log.scrollTop).toBe(1400);

  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  fireEvent(document, new Event('visibilitychange'));
  scrollHeight.mockClear();
  height = 1600;
  publish([1, 2, 3, 4, 5, 6]);
  rerender(<App />);
  fireEvent.scroll(log);
  expect(scrollHeight).not.toHaveBeenCalled();
  visibility.mockReturnValue('visible');
  fireEvent(document, new Event('visibilitychange'));
  expect(log.scrollTop).toBe(1600);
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

test('empty dock shows EmptyState with the reset action', () => {
  render(<App />);
  act(() => { for (const panel of [...dock().panels]) panel.api.close(); });
  const status = document.querySelector('.dock-host .state-empty');
  // Mounted with its text, so a live region would not be announced; the empty state is static.
  expect(status?.querySelector('[role="status"]') ?? status?.getAttribute('role') ?? null).toBeNull();
  expect(within(status as HTMLElement).getByText('All panels are closed.')).toBeTruthy();
  expect(within(status as HTMLElement).getByRole('button', { name: 'Reset layout' }).className).toContain('btn');
});

test('child chip shows running children and pending spawn with the agents panel closed', () => {
  const child = controlledSession({ id: 'child', parentId: first.id, title: 'Child', workspaceId: workspace.id, status: 'running' });
  const waiting: AgentRunView = { id: 'waiting', parentId: first.id, roleId: 'role', role: 'editor', provider: 'codex',
    taskPreview: 'Update docs', workspaceId: workspace.id, sessionId: null, state: 'pending-approval', error: null, result: null, updatedAt: 1 };
  const stuck: Agent = {
    id: 'codex:native-child', provider: 'codex', model: null, task: 'Read docs', now: '', status: 'stuck', longToolCall: true,
    tokens: null, steps: 0, startedAt: 1, lastEventAt: 1, endedAt: null, sessionId: `${first.provider}:${first.nativeId}`,
    link: 'exact', cwd: first.cwd, diff: { files: 0, added: 0, removed: 0 },
  };
  vi.mocked(useCore).mockReturnValue({ ...snapshot, controlled: [first, child], agentRuns: [waiting], agents: [stuck] });
  render(<App />);
  act(() => dock().getPanel('agents')!.api.close());
  const tab = within(screen.getByRole('tab', { name: /First session.*2 running children.*Child agent stuck.*Child approval pending/ }));
  expect(tab.getByText('2', { selector: '.workspace-child-count' })).toBeTruthy();
  expect(tab.getByText('⏱', { selector: '.workspace-child-stuck' })).toBeTruthy();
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

test('a visibility subscriber follows a replacement panel even when visibility stayed true', async () => {
  render(<App />);
  const api = dock();
  const { result } = renderHook(() => usePanelVisible('chat'), {
    wrapper: ({ children }: PropsWithChildren) => <DockApiContext.Provider value={api}>{children}</DockApiContext.Provider>,
  });
  const old = api.getPanel('chat')!;
  expect(result.current).toBe(true);
  await act(async () => {
    old.api.close();
    api.addPanel({ id: 'chat', component: 'chat' });
  });
  expect(result.current).toBe(true);
  const replacement = api.getPanel('chat')!;
  await act(async () => replacement.group.api.setVisible(false));
  expect(result.current).toBe(false);
  await act(async () => replacement.group.api.setVisible(true));
  expect(result.current).toBe(true);
});

test('workspace tabs only reference the session panel while Chat is mounted', async () => {
  render(<App />);
  const tab = screen.getByRole('tab', { name: /Second session/ });
  fireEvent.click(tab);
  expect(tab.getAttribute('aria-controls')).toBe('workspace-session-panel');
  await act(async () => dock().getPanel('chat')!.api.close());
  expect(document.getElementById('workspace-session-panel')).toBeNull();
  expect(tab.hasAttribute('aria-controls')).toBe(false);
});

test.each([false, true])('failed dock restore discards orphaned content (started empty: %s)', async empty => {
  render(<App />);
  fireEvent.click(screen.getByRole('tab', { name: /Second session/ }));
  const api = dock();
  const serialized = api.toJSON();
  if (empty) act(() => { for (const panel of [...api.panels]) panel.api.close(); });
  const failedPanel = { ...serialized.panels.chat, title: { toString: null } };
  const broken = { ...serialized, panels: { ...serialized.panels, chat: failedPanel } };
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const containers: HTMLElement[] = [];
  const createComponent = vi.mocked(createDockview).mock.lastCall![1].createComponent;
  // Observe all portal targets, including those never attached to the document.
  const fromJSON = api.fromJSON.bind(api);
  vi.spyOn(api, 'fromJSON').mockImplementation((doc, options) => {
    api.updateOptions({ createComponent: init => {
      const component = createComponent(init);
      if ((doc.panels.chat?.title as unknown) === failedPanel.title && init.id === 'chat') containers.push(component.element);
      return component;
    } });
    fromJSON(doc, options);
  });
  act(() => expect(ready.mock.lastCall![0].load({ v: 1, dock: broken })).toBe(false));
  expect(error).toHaveBeenCalled();
  expect(containers).toHaveLength(1);
  expect(containers[0].childElementCount).toBe(0);
  expect(screen.queryAllByRole('region', { name: 'Second session' })).toHaveLength(empty ? 0 : 1);
  expect(Boolean(screen.queryByRole('button', { name: 'Reset layout' }))).toBe(empty);
});

test('language changes refresh an unchanged tab title’s close label and localize announcements', async () => {
  const { rerender } = render(<App />);
  const dockElement = dock().getPanel('diff')!.view.tab.element;
  expect(within(dockElement).getByRole('button', { name: 'Close Diff' })).toBeTruthy();
  vi.mocked(useCore).mockReturnValue({ ...snapshot, settings: { ...DEFAULT_SETTINGS, language: 'tr' } });
  rerender(<App />);
  expect(within(dockElement).getByRole('button', { name: 'Diff panelini kapat' })).toBeTruthy();
  await act(async () => dock().getPanel('diff')!.api.close());
  expect(screen.getByText('Diff paneli kapatıldı.')).toBeTruthy();
});

test('a retained dock handle is inert during and after disposal', () => {
  const { unmount } = render(<App />);
  const handle = ready.mock.lastCall![0];
  const api = dock();
  const doc = handle.toDoc();
  const dispose = api.dispose.bind(api);
  const add = vi.spyOn(api, 'addPanel');
  const load = vi.spyOn(api, 'fromJSON');
  const serialize = vi.spyOn(api, 'toJSON');
  const useRetainedHandle = () => {
    handle.applyTemplate('simple');
    handle.reveal('chat');
    expect(handle.load(doc)).toBe(false);
    handle.toDoc();
    handle.closedPanels();
  };
  vi.spyOn(api, 'dispose').mockImplementation(() => { useRetainedHandle(); dispose(); });
  unmount();
  serialize.mockClear();
  useRetainedHandle();
  expect(add).not.toHaveBeenCalled();
  expect(load).not.toHaveBeenCalled();
  expect(serialize).not.toHaveBeenCalled();
});
