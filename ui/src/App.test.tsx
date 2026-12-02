import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '@shared/types';
import type { Agent, ControlledSession, Session, Workspace } from '@shared/types';
import { App } from './App';
import { controlledSession } from './components/testSession';
import { initialDashState, request, useCore } from './coreStore';
import type { CtlReply } from './coreStore';

vi.mock('./coreStore', async importOriginal => ({
  ...await importOriginal<typeof import('./coreStore')>(),
  useCore: vi.fn(),
  request: vi.fn(),
}));

const settings = { ...DEFAULT_SETTINGS, projectsRoot: 'C:/work/projects/' };

function session(project: string, cwd: string, overrides: Partial<Session> = {}): Session {
  return {
    id: `codex:${project}`, provider: 'codex', model: null, project, workspace: 'Workspace', cwd,
    startedAt: 1000, active: true, endedAt: null, contextPct: null, tokens: null, agentIds: [],
    ...overrides,
  };
}

function agent(task: string, cwd: string, sessionId: string | null): Agent {
  return {
    id: `codex:agent-${task}`, provider: 'codex', model: null, task, now: '', status: 'run',
    longToolCall: false, tokens: null, steps: 0, startedAt: 1000, lastEventAt: 1000, endedAt: null,
    sessionId, link: sessionId ? 'exact' : 'none', cwd, diff: { files: 0, added: 0, removed: 0 },
  };
}

const selectionKey = 'ad-workspace-selection';
const firstWorkspace: Workspace = { id: 'w1', path: '/work/first', name: 'First folder', createdAt: 1, lastUsedAt: 1, archived: false };
const secondWorkspace: Workspace = { ...firstWorkspace, id: 'w2', path: '/work/second', name: 'Second folder' };

beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
});

afterEach(() => {
  cleanup();
  vi.mocked(request).mockReset();
  vi.unstubAllGlobals();
});

test('dashboard shortcuts ignore modifiers and open modal dialogs', () => {
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, settings });
  render(<App />);
  for (const modifier of ['shiftKey', 'ctrlKey', 'altKey', 'metaKey']) {
    fireEvent.keyDown(document, { key: ',', [modifier]: true });
    expect(screen.queryByRole('dialog')).toBeNull();
  }

  fireEvent.keyDown(document, { key: ',' });
  fireEvent.click(screen.getByRole('button', { name: /Token usage/ }));
  const usage = screen.getByRole('dialog');
  fireEvent.keyDown(document, { key: ',' });
  expect(screen.getByRole('dialog')).toBe(usage);

  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('an empty projects folder means no filter', () => {
  const sample = session('Sample', 'D:/anywhere/else');
  vi.mocked(useCore).mockReturnValue({
    ...initialDashState, sessions: [sample], agents: [], settings: { ...DEFAULT_SETTINGS, projectsRoot: '' },
  });
  const { container } = render(<App />);
  expect(within(container.querySelector('#grid')!).getByText('Sample')).toBeTruthy();
});

test.each([
  ['C:/work/projects/tool', true],
  ['C:/work/projects', true],
  ['c:\\WORK\\PROJECTS\\Tool\\', true],
  ['C:/work/other/tool', false],
  ['C:/work/projects2/tool', false],
  ['C:/work/projects/../other', false],
  ['', false],
] as const)('shows project path %j in the sidebar, grid and counts when eligible', (cwd, visible) => {
  const sample = session('Sample', cwd);
  vi.mocked(useCore).mockReturnValue({
    ...initialDashState, sessions: [sample], agents: [agent('Linked', cwd, sample.id)], settings,
  });
  const { container } = render(<App />);
  const sidebar = within(container.querySelector('aside')!);
  const grid = within(container.querySelector('#grid')!);

  expect(Boolean(sidebar.queryByText('Sample'))).toBe(visible);
  expect(Boolean(grid.queryByText('Sample'))).toBe(visible);
  expect(sidebar.getByText(visible ? '1 active · 1 agents' : '0 active · 0 agents')).toBeTruthy();
});

test('shows only active folder groups and uses workspace when cwd is missing', () => {
  vi.mocked(useCore).mockReturnValue({
    ...initialDashState, settings, sessions: [
      session('Visible session', '', { workspace: 'C:/work/projects' }),
      session('Closed session', 'C:/work/projects/closed', { active: false, endedAt: Date.now() }),
    ],
  });
  const { container } = render(<App />);
  const sidebar = within(container.querySelector('aside')!);
  const folder = sidebar.getByRole('button', { name: /📁 C:\/work\/projects/ });

  expect(sidebar.queryByRole('heading')).toBeNull();
  expect(sidebar.queryByText(/Bugün kapanan|Aktif oturumlar|Closed session/)).toBeNull();
  expect(sidebar.getByText('Visible session')).toBeTruthy();
  fireEvent.click(folder);
  expect(folder.getAttribute('aria-expanded')).toBe('false');
});

test('hides agents from filtered sessions and filters unmatched agents by their own cwd', () => {
  const inside = 'C:/work/projects/tool';
  const outside = 'C:/work/projects2/tool';
  const hidden = session('Hidden', outside);
  vi.mocked(useCore).mockReturnValue({
    ...initialDashState, settings, sessions: [hidden], agents: [
      agent('Hidden linked agent', inside, hidden.id),
      agent('Hidden unmatched agent', outside, null),
      agent('Visible unmatched agent', inside, null),
    ],
  });
  const { container } = render(<App />);
  const sidebar = within(container.querySelector('aside')!);
  const main = within(container.querySelector('main')!);

  expect(sidebar.getByText('1 active · 1 agents')).toBeTruthy();
  fireEvent.click(main.getByRole('button', { name: /Unmatched/ }));
  expect(main.getByText('Visible unmatched agent')).toBeTruthy();
  expect(main.queryByText(/Hidden .* agent/)).toBeNull();
});

test('app renders English when settings.language is missing or en', () => {
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, settings: { ...settings, language: 'en' } });
  const { unmount } = render(<App />);
  expect(screen.getByText('All sessions')).toBeTruthy();
  expect(document.documentElement.lang).toBe('en');
  unmount();
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, settings: null });
  render(<App />);
  expect(screen.getByText('All sessions')).toBeTruthy();
});

test('app renders Turkish when settings.language is tr', () => {
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, settings: { ...settings, language: 'tr' } });
  render(<App />);
  expect(screen.getByText('Tüm oturumlar')).toBeTruthy();
  expect(screen.queryByText('All sessions')).toBeNull();
  expect(document.documentElement.lang).toBe('tr');
});

function controlledWith(id: string, title: string, pending: { id: string; createdAt: number }[]): ControlledSession {
  return controlledSession({
    id, nativeId: `n-${id}`, workspaceId: firstWorkspace.id, cwd: firstWorkspace.path, title, status: 'waiting',
    pending: pending.map(p => ({ ...p, sessionId: id, tool: 'Bash', kind: 'tool', summary: `run ${p.id}`, detail: '', canAllowSession: false })),
  });
}

test('pending badge counts approvals across sessions, shows over Settings and opens the oldest', () => {
  vi.mocked(useCore).mockReturnValue({
    ...initialDashState, settings, connected: true, workspaces: [firstWorkspace], controlled: [
      controlledWith('c1', 'Newer', [{ id: 'p2', createdAt: 50 }, { id: 'p3', createdAt: 60 }]),
      controlledWith('c2', 'Older', [{ id: 'p1', createdAt: 10 }]),
    ],
  });
  render(<App />);
  fireEvent.keyDown(document, { key: ',' });
  expect(screen.getByRole('dialog')).toBeTruthy();
  const badge = screen.getByRole('button', { name: '3 pending approvals' });
  fireEvent.click(badge);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByRole('region', { name: 'Older' })).toBeTruthy();
  expect(screen.getByText('run p1')).toBeTruthy();
});

test('no badge without pending approvals', () => {
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, settings, connected: true, workspaces: [firstWorkspace], controlled: [controlledWith('c1', 'T', [])] });
  render(<App />);
  expect(screen.queryByRole('button', { name: /pending approval/ })).toBeNull();
  expect(document.title).not.toMatch(/^\(/);
});

test('document.title shows the count', () => {
  document.title = 'Agent Dashboard';
  const base = document.title;
  vi.mocked(useCore).mockReturnValue({
    ...initialDashState, settings, connected: true, workspaces: [firstWorkspace],
    controlled: [controlledWith('c1', 'T', [{ id: 'p1', createdAt: 1 }, { id: 'p2', createdAt: 2 }])],
  });
  const { unmount } = render(<App />);
  expect(document.title).toBe(`(2) ${base}`);
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, settings, connected: true, workspaces: [firstWorkspace], controlled: [controlledWith('c1', 'T', [])] });
  unmount();
  expect(document.title).toBe(base);
});

test('restores selection and follows an approval across workspaces after reconnect', () => {
  const first = controlledWith('c1', 'First session', []);
  const previous = controlledWith('c2', 'Previous session', []);
  const second = {
    ...controlledWith('c3', 'Second session', [{ id: 'p1', createdAt: 1 }]),
    workspaceId: secondWorkspace.id, cwd: secondWorkspace.path,
  };
  const saved = { workspaceId: firstWorkspace.id, sessionIds: { w1: previous.id } };
  window.localStorage.setItem(selectionKey, JSON.stringify(saved));
  vi.mocked(useCore).mockReturnValue(initialDashState);
  const { rerender } = render(<App />);
  expect(JSON.parse(window.localStorage.getItem(selectionKey)!)).toEqual(saved);

  const snapshot = {
    ...initialDashState, settings, connected: true, snapshotEpoch: 1,
    workspaces: [firstWorkspace, secondWorkspace], controlled: [first, previous, second],
  };
  vi.mocked(useCore).mockReturnValue(snapshot);
  rerender(<App />);
  expect(screen.getByRole('tab', { name: /Previous session/ }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByRole('tab', { name: /Second folder.*1 pending approval/ })).toBeTruthy();

  vi.mocked(useCore).mockReturnValue({ ...snapshot, connected: false });
  rerender(<App />);
  vi.mocked(useCore).mockReturnValue({ ...snapshot, snapshotEpoch: 2, controlled: [first, { ...previous, endedAt: 2 }, second] });
  rerender(<App />);
  expect(screen.queryByRole('tab', { name: /Previous session/ })).toBeNull();
  expect(screen.getByRole('tab', { name: /First session/ }).getAttribute('aria-selected')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: '1 pending approval' }));
  expect(screen.getByRole('tab', { name: /Second folder/ }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByRole('tab', { name: /Second session.*1 pending approval/ }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByRole('region', { name: 'Second session' })).toBeTruthy();
  const savedSecond = { workspaceId: 'w2', sessionIds: { w1: first.id, w2: second.id } };
  expect(JSON.parse(window.localStorage.getItem(selectionKey)!)).toEqual(savedSecond);

  fireEvent.click(screen.getByRole('button', { name: /All sessions/ }));
  expect(screen.queryByRole('region', { name: 'Second session' })).toBeNull();
  expect(JSON.parse(window.localStorage.getItem(selectionKey)!)).toEqual(savedSecond);
  fireEvent.click(screen.getByRole('tab', { name: /Second session/ }));
  expect(screen.getByRole('region', { name: 'Second session' })).toBeTruthy();
});

test('new session prefills the selected workspace and keeps Folder editable', async () => {
  const base = {
    ...initialDashState, settings, connected: true, workspaces: [firstWorkspace],
    providers: [{ provider: 'claude' as const, available: true, efforts: [], capabilities: controlledSession().capabilities }],
  };
  vi.mocked(useCore).mockReturnValue(base);
  vi.mocked(request).mockResolvedValue({ type: 'ctlReply', requestId: 1, ok: true, sessionId: 'new' });
  const { rerender } = render(<App />);
  fireEvent.click(screen.getByRole('button', { name: /New session/ }));
  const folder = screen.getByLabelText<HTMLInputElement>('Folder');
  expect(folder.value).toBe(firstWorkspace.path);
  fireEvent.change(folder, { target: { value: secondWorkspace.path } });
  fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ type: 'ctlCreate', cwd: secondWorkspace.path }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

  vi.mocked(useCore).mockReturnValue({ ...base, workspaces: [firstWorkspace, secondWorkspace] });
  rerender(<App />);
  expect(screen.getByRole('tab', { name: /First folder/ }).getAttribute('aria-selected')).toBe('true');
  const created = controlledSession({ id: 'new', workspaceId: secondWorkspace.id, cwd: secondWorkspace.path, title: 'Created session' });
  vi.mocked(useCore).mockReturnValue({ ...base, workspaces: [firstWorkspace, secondWorkspace], controlled: [created] });
  rerender(<App />);
  expect(screen.getByRole('tab', { name: /Second folder/ }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByRole('tab', { name: /Created session/ }).getAttribute('aria-selected')).toBe('true');
});

test('folder picker and recent actions use workspace commands', async () => {
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, settings, connected: true, workspaces: [firstWorkspace] });
  const pickFolder = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(firstWorkspace.path);
  vi.stubGlobal('core', { pickFolder });
  vi.mocked(request)
    .mockResolvedValueOnce({ type: 'ctlReply', requestId: 1, ok: true, workspaceId: firstWorkspace.id })
    .mockResolvedValueOnce({ type: 'ctlReply', requestId: 2, ok: true, recentFolders: [{ ...secondWorkspace, archived: true }] })
    .mockResolvedValueOnce({ type: 'ctlReply', requestId: 3, ok: true, workspaceId: secondWorkspace.id });
  render(<App />);
  const add = screen.getByRole('button', { name: 'Add workspace' });
  await act(async () => { fireEvent.click(add); });
  expect(pickFolder).toHaveBeenCalledOnce();
  expect(request).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(add); });
  expect(request).toHaveBeenCalledWith({ type: 'ctlWorkspaceAdd', path: firstWorkspace.path });
  fireEvent.click(screen.getByRole('button', { name: 'Recent folders' }));
  expect(request).toHaveBeenCalledWith({ type: 'ctlWorkspaceRecent' });
  fireEvent.click(await screen.findByRole('button', { name: /Second folder/ }));
  expect(request).toHaveBeenCalledWith({ type: 'ctlWorkspaceAdd', path: secondWorkspace.path });
});

test.each([
  ['en', 'Archive workspace', 'Close all sessions in this workspace before archiving it.'],
  ['tr', 'Çalışma alanını arşivle', 'Arşivlemeden önce bu çalışma alanındaki tüm oturumları kapatın.'],
] as const)('shows a workspace-specific archive refusal in %s', async (language, archive, message) => {
  vi.mocked(useCore).mockReturnValue({
    ...initialDashState, settings: { ...settings, language }, connected: true, workspaces: [firstWorkspace],
    controlled: [controlledWith('c1', 'Open session', [])],
  });
  vi.mocked(request).mockResolvedValue({ type: 'ctlReply', requestId: 1, ok: false, error: 'busy' });
  render(<App />);
  fireEvent.click(screen.getByRole('button', { name: archive }));
  expect(request).toHaveBeenCalledWith({ type: 'ctlWorkspaceArchive', workspaceId: firstWorkspace.id });
  expect((await screen.findByRole('alert')).textContent).toBe(message);
});

test.each(['missing', 'archived', 'unattached'] as const)('opens an approval from a %s workspace without selecting a session tab', workspaceState => {
  const first = controlledWith('c1', 'Saved session', []);
  const waiting = {
    ...controlledWith('c2', 'Waiting session', [{ id: 'p1', createdAt: 1 }]),
    workspaceId: workspaceState === 'unattached' ? null : secondWorkspace.id,
  };
  vi.mocked(useCore).mockReturnValue({
    ...initialDashState, settings, connected: true, controlled: [first, waiting],
    workspaces: workspaceState === 'archived' ? [firstWorkspace, { ...secondWorkspace, archived: true }] : [firstWorkspace],
  });
  render(<App />);
  fireEvent.click(screen.getByRole('button', { name: /All sessions/ }));
  fireEvent.click(screen.getByRole('button', { name: '1 pending approval' }));
  expect(screen.getByRole('region', { name: 'Waiting session' })).toBeTruthy();
  expect(screen.getByText('run p1')).toBeTruthy();
  const savedTab = screen.getByRole('tab', { name: /Saved session/ });
  expect(savedTab.getAttribute('aria-selected')).toBe('false');
  expect(savedTab.getAttribute('aria-controls')).toBeNull();
  expect(screen.queryByRole('tabpanel', { name: /Saved session/ })).toBeNull();
  expect(JSON.parse(window.localStorage.getItem(selectionKey)!)).toEqual({ workspaceId: 'w1', sessionIds: { w1: first.id } });
});

test('keeps the first session tab keyboard reachable in the reader', () => {
  const first = controlledWith('c1', 'First session', []);
  const second = controlledWith('c2', 'Second session', []);
  vi.mocked(useCore).mockReturnValue({
    ...initialDashState, settings, connected: true, workspaces: [firstWorkspace], controlled: [first, second],
  });
  render(<App />);
  const tabs = within(screen.getByRole('tablist', { name: 'Controlled sessions' }));
  const firstTab = tabs.getByRole('tab', { name: /First session/ });
  const secondTab = tabs.getByRole('tab', { name: /Second session/ });
  fireEvent.click(secondTab);
  expect(secondTab.tabIndex).toBe(0);
  fireEvent.click(screen.getByRole('button', { name: /All sessions/ }));
  expect(tabs.queryByRole('tab', { selected: true })).toBeNull();
  expect(firstTab.tabIndex).toBe(0);
  expect(secondTab.tabIndex).toBe(-1);
  firstTab.focus();
  fireEvent.keyDown(firstTab, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(secondTab);
  expect(screen.getByRole('tabpanel', { name: /Second session/ })).toBeTruthy();
});

test.each(['workspace', 'session'] as const)('discards a disconnected %s request that is invalid at reconnect', target => {
  const first = controlledWith('c1', 'First session', []);
  const second = { ...controlledWith('c2', 'Second session', [{ id: 'p1', createdAt: 1 }]), workspaceId: secondWorkspace.id };
  const snapshot = {
    ...initialDashState, settings, connected: true, snapshotEpoch: 1,
    workspaces: [firstWorkspace, secondWorkspace], controlled: [first, second],
  };
  vi.mocked(useCore).mockReturnValue(snapshot);
  const { rerender } = render(<App />);
  vi.mocked(useCore).mockReturnValue({ ...snapshot, connected: false });
  rerender(<App />);
  fireEvent.click(target === 'workspace'
    ? screen.getByRole('tab', { name: /Second folder/ })
    : screen.getByRole('button', { name: '1 pending approval' }));
  expect(screen.getByRole('region', { name: 'Second session' })).toBeTruthy();

  vi.mocked(useCore).mockReturnValue({
    ...snapshot, snapshotEpoch: 2,
    workspaces: target === 'workspace' ? [firstWorkspace, { ...secondWorkspace, archived: true }] : snapshot.workspaces,
    controlled: target === 'session' ? [first, { ...second, endedAt: 2 }] : snapshot.controlled,
  });
  rerender(<App />);
  expect(screen.getByRole('region', { name: 'First session' })).toBeTruthy();

  vi.mocked(useCore).mockReturnValue({ ...snapshot, snapshotEpoch: 2 });
  rerender(<App />);
  expect(screen.getByRole('region', { name: 'First session' })).toBeTruthy();
});

test('forgets a session creation request absent from the next snapshot', async () => {
  const first = controlledWith('c1', 'First session', []);
  const snapshot = {
    ...initialDashState, settings, connected: true, snapshotEpoch: 1,
    workspaces: [firstWorkspace, secondWorkspace], controlled: [first],
    providers: [{ provider: 'claude' as const, available: true, efforts: [], capabilities: first.capabilities }],
  };
  vi.mocked(useCore).mockReturnValue(snapshot);
  vi.mocked(request).mockResolvedValue({ type: 'ctlReply', requestId: 1, ok: true, sessionId: 'c2' });
  const { rerender } = render(<App />);
  fireEvent.click(screen.getByRole('button', { name: 'New session' }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Start session' })); });
  expect(screen.queryByRole('dialog')).toBeNull();

  vi.mocked(useCore).mockReturnValue({ ...snapshot, snapshotEpoch: 2 });
  rerender(<App />);
  const second = { ...controlledWith('c2', 'Second session', []), workspaceId: secondWorkspace.id };
  vi.mocked(useCore).mockReturnValue({ ...snapshot, snapshotEpoch: 2, controlled: [first, second] });
  rerender(<App />);
  expect(screen.getByRole('region', { name: 'First session' })).toBeTruthy();
});

test.each(['rename draft', 'archive refusal'] as const)('clears the %s when navigating through pending approvals', async editor => {
  const first = controlledWith('c1', 'First session', []);
  const second = { ...controlledWith('c2', 'Second session', [{ id: 'p1', createdAt: 1 }]), workspaceId: secondWorkspace.id };
  const snapshot = {
    ...initialDashState, settings, connected: true,
    workspaces: [firstWorkspace, secondWorkspace], controlled: [first, second],
  };
  vi.mocked(useCore).mockReturnValue(snapshot);
  vi.mocked(request).mockResolvedValue({ type: 'ctlReply', requestId: 1, ok: false, error: 'busy' });
  const { rerender } = render(<App />);
  if (editor === 'rename draft') {
    fireEvent.click(screen.getByRole('button', { name: 'Rename workspace' }));
    fireEvent.change(screen.getByLabelText('Workspace name'), { target: { value: 'Draft name' } });
  } else {
    fireEvent.click(screen.getByRole('button', { name: 'Archive workspace' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
  }

  fireEvent.click(screen.getByRole('button', { name: '1 pending approval' }));
  expect(screen.getByRole('region', { name: 'Second session' })).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  vi.mocked(useCore).mockReturnValue({
    ...snapshot, controlled: [controlledWith('c1', 'First session', [{ id: 'p2', createdAt: 1 }]), { ...second, pending: [] }],
  });
  rerender(<App />);
  fireEvent.click(screen.getByRole('button', { name: '1 pending approval' }));
  expect(screen.getByRole('region', { name: 'First session' })).toBeTruthy();
  expect(screen.queryByRole('form', { name: 'Rename workspace' })).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});

test.each([
  ['Archive workspace', { type: 'ctlReply', requestId: 1, ok: false, error: 'busy' }, 'alert', undefined],
  ['Recent folders', { type: 'ctlReply', requestId: 1, ok: true, recentFolders: [firstWorkspace] }, 'group', 'Recent folders'],
] satisfies [string, CtlReply, string, string | undefined][])('ignores a late %s reply after switching workspace tabs', async (action, reply, role, name) => {
  vi.mocked(useCore).mockReturnValue({
    ...initialDashState, settings, connected: true, workspaces: [firstWorkspace, secondWorkspace],
  });
  let resolveReply!: (reply: CtlReply) => void;
  vi.mocked(request).mockReturnValue(new Promise(resolve => { resolveReply = resolve; }));
  render(<App />);
  fireEvent.click(screen.getByRole('button', { name: action }));
  expect(request).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('tab', { name: 'Second folder' }));
  expect(screen.getByRole('tab', { name: 'Second folder', selected: true })).toBeTruthy();
  await act(async () => { resolveReply({ ...reply }); });
  expect(screen.queryByRole(role, { name })).toBeNull();
});

test('the expanded Rename workspace button closes the form', () => {
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, settings, connected: true, workspaces: [firstWorkspace] });
  render(<App />);
  const rename = screen.getByRole('button', { name: 'Rename workspace' });
  fireEvent.click(rename);
  expect(rename.getAttribute('aria-expanded')).toBe('true');
  fireEvent.change(screen.getByLabelText('Workspace name'), { target: { value: 'Draft name' } });
  fireEvent.click(rename);
  expect(rename.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByRole('form', { name: 'Rename workspace' })).toBeNull();
});
