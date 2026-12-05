import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { useSyncExternalStore } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '@shared/types';
import { createDockview, type DockviewApi } from 'dockview';
import type { CurrentLayout, LayoutDoc } from '@shared/types';
import type { Agent, AgentRunView, ControlledSession, HandoffDoneMsg, PendingApproval, RoleView, ServerMsg, Session, Workspace } from '@shared/types';
import { App } from './App';
import { controlledSession } from './components/testSession';
import { createCoreStore, detectSetup, initialDashState, onHandoffDone, request, requestLayout, requestWorktree, send, useCore } from './coreStore';
import type { CtlReply } from './coreStore';
import { stubDockSize } from './layout/testDock';

vi.mock('dockview', async importOriginal => {
  const actual = await importOriginal<typeof import('dockview')>();
  return { ...actual, createDockview: vi.fn(actual.createDockview) };
});

vi.mock('./coreStore', async importOriginal => ({
  ...await importOriginal<typeof import('./coreStore')>(),
  useCore: vi.fn(),
  request: vi.fn(),
  requestLayout: vi.fn(),
  requestWorktree: vi.fn(),
  detectSetup: vi.fn(async () => []),
  send: vi.fn(),
  onHandoffDone: vi.fn(),
}));

const settings = { ...DEFAULT_SETTINGS, onboardingDone: true, sidebarFolders: ['C:/work/projects/'] };

test.each([false, true])('first snapshot with onboardingDone=%s gates the setup dialog and background', done => {
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, snapshotEpoch: 1, connected: true, settings: { ...settings, onboardingDone: done } });
  const view = render(<App />);
  expect(!!screen.queryByRole('dialog', { name: 'Agent Dashboard' })).toBe(!done);
  expect(view.container.querySelector('.app')?.hasAttribute('inert')).toBe(!done);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(!!screen.queryByRole('dialog', { name: 'Agent Dashboard' })).toBe(!done);
});

test('finish with zero providers sends the current settings and onboardingDone', async () => {
  const current = { ...settings, onboardingDone: false };
  vi.mocked(detectSetup).mockResolvedValueOnce([]);
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, snapshotEpoch: 1, connected: true, settings: current });
  const view = render(<App />);
  const wizard = within(screen.getByRole('dialog'));
  fireEvent.click(wizard.getByRole('button', { name: 'Next' }));
  await waitFor(() => expect(wizard.getByRole('button', { name: 'Next' }).hasAttribute('disabled')).toBe(false));
  fireEvent.click(wizard.getByRole('button', { name: 'Next' }));
  fireEvent.click(wizard.getByRole('button', { name: 'Finish' }));
  const saved = { ...current, onboardingDone: true, enabledProviders: { claude: false, codex: false, agy: false } };
  expect(send).toHaveBeenCalledWith({ type: 'settings', settings: saved });
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, snapshotEpoch: 1, connected: true, settings: saved });
  view.rerender(<App />);
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('closing setup from Settings returns focus to Run setup again', async () => {
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, connected: true, snapshotEpoch: 1, settings });
  render(<App />);
  fireEvent.keyDown(document, { key: ',' });
  fireEvent.click(screen.getByRole('button', { name: 'Run setup again' }));
  const wizard = screen.getByRole('dialog', { name: 'Agent Dashboard' });
  fireEvent.keyDown(wizard, { key: 'Escape' });
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Run setup again' })));
});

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
const bypassRole: RoleView = { id: 'r1', name: 'editor', provider: 'codex', model: null, effort: null, instructions: '',
  permissionMode: 'bypass', allowedTools: null, workingFolder: 'shared', appearanceId: null, inactiveReason: null };

test('worktree child folders never create a sidebar group', () => {
  const parent = controlledWith('parent', 'Parent', []);
  const run: AgentRunView = { id: 'child-run', parentId: parent.id, roleId: 'role', role: 'coder', provider: 'codex',
    taskPreview: 'Write smoke.txt', workspaceId: firstWorkspace.id, sessionId: null, state: 'completed', error: null,
    result: null, updatedAt: 1, worktree: 'review' };
  const workspace = 'C:/data/worktrees';
  const child = { ...session('Worktree transcript', `${workspace}/run1`, { workspace }), agentRunId: run.id };
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, connected: true, settings: { ...settings, sidebarFolders: ['C:/'] },
    sessions: [child, session('Other project', 'C:/work/other', { workspace: 'C:/work' })],
    workspaces: [firstWorkspace], controlled: [parent], agentRuns: [run] });
  const { container } = render(<App />);
  const sidebar = within(container.querySelector('aside')!);
  expect(sidebar.queryByRole('button', { name: /data\/worktrees/ })).toBeNull();
  expect(sidebar.getByText('Other project')).toBeTruthy();
  const agentsPanel = within(container.querySelector('[data-panel="agents"]')!);
  const tree = within(agentsPanel.getByRole('region', { name: 'Child agents' }));
  fireEvent.click(tree.getByRole('button', { name: 'Worktree transcript' }));
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(within(screen.getByRole('dialog')).queryByRole('button', { name: 'Resume in app' })).toBeNull();
  expect(within(screen.getByRole('dialog')).queryByRole('button', { name: /Hand off to/ })).toBeNull();
});

test('keeps an owned reader under its orphaned run after the parent ends', () => {
  const child = session('Worktree transcript', '/worktrees/review', { agentRunId: reviewRun.id, liveness: 'stopped' });
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, connected: true, settings, workspaces: [firstWorkspace],
    sessions: [child], agentRuns: [reviewRun] });
  render(<App />);
  const run = screen.getByRole('button', { name: 'Review changes' }).closest('li')!;
  fireEvent.click(within(run).getByRole('button', { name: 'Worktree transcript' }));
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.queryByRole('button', { name: 'Resume in app' })).toBeNull();
  expect(dialog.queryByRole('button', { name: /Hand off to/ })).toBeNull();
});

test('reviews a child patch explicitly and displays conflicts without closing review', async () => {
  const parent = controlledWith('parent', 'Parent', []);
  const revision = 'a'.repeat(64);
  const run: AgentRunView = { id: 'agent', parentId: parent.id, roleId: 'role', role: 'editor', provider: 'codex',
    taskPreview: 'Update docs', workspaceId: firstWorkspace.id, sessionId: 'child', state: 'completed', error: null,
    result: null, updatedAt: 1, worktree: 'review' };
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, connected: true, settings,
    workspaces: [firstWorkspace], controlled: [parent], agentRuns: [run] });
  vi.mocked(requestWorktree).mockResolvedValueOnce({ type: 'ctlReply', requestId: 30, ok: true, preview: {
    revision, files: [{ path: 'guide.txt', added: 1, removed: 0, unified: '+Update' }], unassigned: ['guide.txt'], truncated: false,
  } }).mockResolvedValueOnce({ type: 'ctlReply', requestId: 31, ok: false, error: 'worktree-conflict', conflictPaths: ['guide.txt'] });
  fireEvent.click(render(<App />).getByRole('button', { name: 'Review changes' }));
  const dialog = within(await screen.findByRole('dialog', { name: 'Review worktree changes' }));
  expect(await dialog.findByText('Changes without an edit event')).toBeTruthy();
  expect(requestWorktree).toHaveBeenCalledTimes(1);
  fireEvent.click(dialog.getByRole('button', { name: 'Merge changes' }));
  expect(await dialog.findByText('Changes conflict with the original checkout.')).toBeTruthy();
  expect(requestWorktree).toHaveBeenLastCalledWith({ type: 'ctlAgentWorktreeResolve', agentId: 'agent', revision, action: 'merge' });
});

test('the composer can launch a role configured for a separate worktree', async () => {
  const parent = controlledWith('parent', 'Parent', []);
  const role: RoleView = { ...bypassRole, workingFolder: 'worktree', permissionMode: 'ask' };
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, connected: true, settings,
    workspaces: [firstWorkspace], controlled: [parent], roles: [role] });
  vi.mocked(request).mockResolvedValueOnce({ type: 'ctlReply', requestId: 30, ok: true, agentId: 'agent' });
  render(<App />);
  const composer = screen.getByRole('textbox', { name: 'Message' });
  fireEvent.change(composer, { target: { value: '/role editor Update docs' } });
  fireEvent.keyDown(composer, { key: 'Enter' });
  await waitFor(() => expect(request).toHaveBeenCalledWith({ type: 'ctlRoleSpawn', sessionId: 'parent', role: 'editor', task: 'Update docs' }));
});

test('offers two-step discard when an orphaned worktree preview fails', async () => {
  const run: AgentRunView = { id: 'agent', parentId: 'ended-parent', roleId: 'role', role: 'editor', provider: 'codex',
    taskPreview: 'Update docs', workspaceId: firstWorkspace.id, sessionId: 'child', state: 'ended', error: null,
    result: null, updatedAt: 1, worktree: 'review' };
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, connected: true, settings,
    workspaces: [firstWorkspace], agentRuns: [run] });
  vi.mocked(requestWorktree).mockResolvedValueOnce({ type: 'ctlReply', requestId: 30, ok: false, error: 'worktree-unavailable' })
    .mockResolvedValueOnce({ type: 'ctlReply', requestId: 31, ok: true });
  fireEvent.click(render(<App />).getByRole('button', { name: 'Review changes' }));
  const dialog = within(await screen.findByRole('dialog', { name: 'Review worktree changes' }));
  await dialog.findByRole('alert');
  fireEvent.click(dialog.getByRole('button', { name: 'Discard changes' }));
  expect(requestWorktree).toHaveBeenCalledTimes(1);
  fireEvent.click(dialog.getByRole('button', { name: 'Confirm discard' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(requestWorktree).toHaveBeenLastCalledWith({ type: 'ctlAgentWorktreeResolve', agentId: 'agent', action: 'discard' });
});

const reviewRun: AgentRunView = { id: 'agent', parentId: 'ended-parent', roleId: 'role', role: 'editor', provider: 'codex',
  taskPreview: 'Update docs', workspaceId: firstWorkspace.id, sessionId: 'child', state: 'ended', error: null,
  result: null, updatedAt: 1, worktree: 'review' };
const reviewRevision = 'a'.repeat(64);
const reviewPreview = { revision: reviewRevision, files: [], unassigned: [], truncated: false };

test('confirmed child edits are attributed in the worktree preview', async () => {
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, connected: true, settings,
    workspaces: [firstWorkspace], agentRuns: [{ ...reviewRun, role: 'coder' }] });
  vi.mocked(requestWorktree).mockResolvedValueOnce({ type: 'ctlReply', requestId: 1, ok: true, preview: {
    ...reviewPreview, unassigned: ['shell.txt'], files: [
      { path: 'edited.txt', added: 1, removed: 0, unified: '+An edit' },
      { path: 'shell.txt', added: 1, removed: 0, unified: '+A shell change' },
    ],
  } });
  fireEvent.click(render(<App />).getByRole('button', { name: 'Review changes' }));
  const attributed = within(await screen.findByRole('region', { name: 'Changes by coder' }));
  const unassigned = within(screen.getByRole('region', { name: 'Changes without an edit event' }));
  expect(attributed.getByText('edited.txt')).toBeTruthy();
  expect(attributed.getByText('+An edit')).toBeTruthy();
  expect(attributed.queryByText('shell.txt')).toBeNull();
  expect(unassigned.getByText('shell.txt')).toBeTruthy();
  expect(unassigned.getByText('+A shell change')).toBeTruthy();
  expect(unassigned.queryByText('edited.txt')).toBeNull();
  expect(unassigned.getByText('Made in this worktree, for example by a shell command. Review them before merging.')).toBeTruthy();
});

test.each(['cleanup-merge', 'cleanup-discard'] as const)('retries %s without fetching a patch', async worktree => {
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, connected: true, settings,
    workspaces: [firstWorkspace], agentRuns: [{ ...reviewRun, worktree }] });
  vi.mocked(requestWorktree).mockResolvedValueOnce({ type: 'ctlReply', requestId: 30, ok: false, error: 'worktree-cleanup-failed' })
    .mockResolvedValueOnce({ type: 'ctlReply', requestId: 31, ok: true });
  fireEvent.click(render(<App />).getByRole('button', { name: 'Review changes' }));
  const retry = screen.getByRole('button', { name: 'Retry cleanup' });
  expect(requestWorktree).not.toHaveBeenCalled();
  fireEvent.click(retry);
  expect((await screen.findByRole('alert')).textContent).toContain('The changes were resolved, but the child worktree could not be removed.');
  fireEvent.click(retry);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(requestWorktree).toHaveBeenLastCalledWith({ type: 'ctlAgentWorktreeResolve', agentId: 'agent',
    action: worktree === 'cleanup-merge' ? 'merge' : 'discard' });
});

test('a Turkish worktree review refreshes after stale and allows discard of a truncated patch', async () => {
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, connected: true, settings: { ...settings, language: 'tr' },
    workspaces: [firstWorkspace], agentRuns: [reviewRun] });
  vi.mocked(requestWorktree).mockResolvedValueOnce({ type: 'ctlReply', requestId: 1, ok: true, preview: reviewPreview })
    .mockResolvedValueOnce({ type: 'ctlReply', requestId: 2, ok: false, error: 'worktree-stale' })
    .mockResolvedValueOnce({ type: 'ctlReply', requestId: 3, ok: true, preview: { ...reviewPreview, truncated: true } });
  fireEvent.click(render(<App />).getByRole('button', { name: 'Değişiklikleri incele' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Çalışma ağacı değişikliklerini incele' }));
  const merge = dialog.getByRole<HTMLButtonElement>('button', { name: 'Değişiklikleri birleştir' });
  await waitFor(() => expect(merge.disabled).toBe(false));
  fireEvent.click(merge);
  expect((await dialog.findByRole('alert')).textContent).toContain('Değişiklikler güncellendi.');
  fireEvent.click(dialog.getByRole('button', { name: 'Önizlemeyi yenile' }));
  await dialog.findByText(/Yamanın tamamı gösterilemedi/);
  expect(merge.disabled).toBe(true);
  expect(dialog.getByRole<HTMLButtonElement>('button', { name: 'Değişiklikleri at' }).disabled).toBe(false);
});

test('blocks closing while resolving and clears the dialog when the run is merged', async () => {
  const snapshot = { ...initialDashState, connected: true, settings, workspaces: [firstWorkspace], agentRuns: [reviewRun] };
  vi.mocked(useCore).mockReturnValue(snapshot);
  vi.mocked(requestWorktree).mockResolvedValueOnce({ type: 'ctlReply', requestId: 1, ok: true, preview: reviewPreview });
  let finish!: (reply: Awaited<ReturnType<typeof requestWorktree>>) => void;
  vi.mocked(requestWorktree).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const view = render(<App />);
  fireEvent.click(view.getByRole('button', { name: 'Review changes' }));
  const dialog = view.getByRole('dialog');
  const merge = within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Merge changes' });
  await waitFor(() => expect(merge.disabled).toBe(false));
  fireEvent.click(merge);
  expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Close' }).disabled).toBe(true);
  fireEvent.click(dialog.parentElement!);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(view.getByRole('dialog')).toBe(dialog);
  vi.mocked(useCore).mockReturnValue({ ...snapshot, agentRuns: [{ ...reviewRun, worktree: 'merged' }] });
  view.rerender(<App />);
  await act(async () => finish({ type: 'ctlReply', requestId: 2, ok: true }));
  expect(view.queryByRole('dialog')).toBeNull();
  fireEvent.keyDown(document, { key: ',' });
  expect(view.getByRole('dialog', { name: 'Settings' })).toBeTruthy();
});

test('shows persisted partial-apply paths and preserves both folders in the UI', async () => {
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, connected: true, settings,
    workspaces: [firstWorkspace], agentRuns: [{ ...reviewRun, worktree: 'partial' }] });
  vi.mocked(requestWorktree).mockResolvedValueOnce({ type: 'ctlReply', requestId: 1, ok: false,
    error: 'worktree-partial', conflictPaths: ['guide.txt'] });
  fireEvent.click(render(<App />).getByRole('button', { name: 'Review changes' }));
  const dialog = within(screen.getByRole('dialog'));
  expect((await dialog.findByRole('alert')).textContent).toContain('Both folders were kept.');
  expect(dialog.getByText('guide.txt')).toBeTruthy();
  expect(dialog.queryByRole('button', { name: 'Merge changes' })).toBeNull();
  expect(dialog.queryByRole('button', { name: 'Discard changes' })).toBeNull();
});

test('global badge finds a spawn approval after reconnect', async () => {
  const first = controlledWith('first', 'First parent', []);
  const second = controlledWith('second', 'Second parent', []);
  const approve = { id: 'spawn-1', sessionId: second.id, kind: 'spawn' as const, tool: 'spawn_agent',
    summary: '', detail: '', canAllowSession: false, createdAt: 1, spawn: { agentId: 'a1', role: 'editor',
      provider: 'codex' as const, model: 'gpt-5', effort: 'high', bypass: false, taskPreview: 'Edit the guide', reason: ['always' as const] } };
  const snapshot = { ...initialDashState, settings, connected: true, snapshotEpoch: 1,
    workspaces: [firstWorkspace, secondWorkspace], controlled: [first, { ...second, workspaceId: secondWorkspace.id,
      cwd: secondWorkspace.path, pending: [approve, { ...approve, id: 'spawn-2', createdAt: 2,
        spawn: { ...approve.spawn, agentId: 'a2', taskPreview: 'Check the guide' } }] }] };
  vi.mocked(useCore).mockReturnValue(initialDashState);
  const before = render(<App />);
  before.unmount();
  vi.mocked(useCore).mockReturnValue(snapshot);
  vi.mocked(request).mockResolvedValue({ type: 'ctlReply', requestId: 1, ok: true });
  render(<App />);
  fireEvent.click(screen.getByRole('button', { name: '2 pending approvals' }));
  expect(screen.getByRole('tab', { name: /Second folder/ }).getAttribute('aria-selected')).toBe('true');
  const chat = within(screen.getByRole('region', { name: 'Second parent' }));
  expect(chat.getByText('Edit the guide')).toBeTruthy();
  const allow = chat.getAllByRole('button', { name: 'Approve' })[0];
  const deny = chat.getAllByRole('button', { name: 'Deny' })[1];
  await act(async () => { fireEvent.click(allow); fireEvent.click(deny); });
  fireEvent.click(allow);
  fireEvent.click(deny);
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenNthCalledWith(1, { type: 'ctlApprove', sessionId: 'second', approvalId: 'spawn-1', answer: { decision: 'allow' } });
  expect(request).toHaveBeenNthCalledWith(2, { type: 'ctlApprove', sessionId: 'second', approvalId: 'spawn-2', answer: { decision: 'deny' } });
});

test('the role launcher uses the selected parent, preserves a refused command and confirms bypass', async () => {
  const first = controlledWith('first', 'First parent', []);
  const second = controlledWith('second', 'Second parent', []);
  const role = bypassRole;
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, connected: true, settings, roles: [role],
    workspaces: [firstWorkspace], controlled: [first, { ...second, orchestration: 'unsupported-cli' }] });
  vi.mocked(request).mockResolvedValueOnce({ type: 'ctlReply', requestId: 1, ok: false, error: 'busy' })
    .mockResolvedValueOnce({ type: 'ctlReply', requestId: 2, ok: true, agentId: 'a1' });
  render(<App />);
  fireEvent.click(screen.getByRole('tab', { name: /Second parent/ }));
  const chat = within(screen.getByRole('region', { name: 'Second parent' }));
  expect(chat.getByText('Dashboard MCP tools are unavailable in this CLI session.')).toBeTruthy();
  fireEvent.click(chat.getByLabelText('Session menu'));
  fireEvent.click(screen.getByRole('button', { name: 'Start a child agent' }));
  expect(screen.getByRole('dialog', { name: 'Start a child agent' })).toBeTruthy();
  fireEvent.keyDown(document, { key: 'Escape' });

  const command = '/RoLe EDITOR Update the guide';
  const composer = chat.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
  fireEvent.change(composer, { target: { value: command } });
  fireEvent.keyDown(composer, { key: 'Enter' });
  expect(request).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Turn on full auto' })); });
  const dialog = within(screen.getByRole('dialog', { name: 'Start a child agent' }));
  expect(dialog.getByRole<HTMLSelectElement>('combobox', { name: 'Role' }).value).toBe('r1');
  expect(dialog.getByRole('alert').textContent).toContain('busy');
  expect(composer.value).toBe(command);
  fireEvent.click(dialog.getByRole('button', { name: 'Start agent' }));
  await act(async () => { fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Turn on full auto' })); });
  const spawn = { type: 'ctlRoleSpawn', sessionId: second.id, role: role.name, task: 'Update the guide' };
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenNthCalledWith(1, spawn);
  expect(request).toHaveBeenNthCalledWith(2, spawn);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(composer.value).toBe('');
  expect(screen.getByRole('tab', { name: /Second parent/ }).getAttribute('aria-selected')).toBe('true');
});

test('launcher restores focus and keeps bypass confirmation across a role snapshot refresh', () => {
  const parent = controlledWith('parent', 'Parent', []);
  const snapshot = { ...initialDashState, connected: true, settings, roles: [bypassRole], workspaces: [firstWorkspace], controlled: [parent] };
  vi.mocked(useCore).mockReturnValue(snapshot);
  const view = render(<App />);
  const message = screen.getByRole('textbox', { name: 'Message' });
  message.focus();
  fireEvent.change(message, { target: { value: '/role editor Update docs' } });
  fireEvent.keyDown(message, { key: 'Enter' });
  expect(screen.getByRole('alertdialog')).toBeTruthy();
  vi.mocked(useCore).mockReturnValue({ ...snapshot, roles: [{ ...bypassRole }] });
  view.rerender(<App />);
  const cancel = screen.getByRole('button', { name: 'Cancel' });
  fireEvent.keyDown(cancel, { key: 'Escape' });
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(view.container.querySelector('.app')?.hasAttribute('inert')).toBe(true);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(view.container.querySelector('.app')?.hasAttribute('inert')).toBe(false);
  expect(document.activeElement).toBe(message);
  expect(request).not.toHaveBeenCalled();
});

test.each(['role', 'childDiff'] as const)('parent end closes the stale %s dialog and releases shortcuts', dialog => {
  const parent = controlledWith('parent', 'Parent', []);
  const child = { ...controlledWith('child', 'Child', []), parentId: parent.id };
  const snapshot = { ...initialDashState, connected: true, settings, roles: [bypassRole], workspaces: [firstWorkspace], controlled: [parent, child] };
  vi.mocked(useCore).mockReturnValue(snapshot);
  const view = render(<App />);
  if (dialog === 'role') {
    const message = screen.getByRole('textbox', { name: 'Message' });
    fireEvent.change(message, { target: { value: '/role editor Update docs' } });
    fireEvent.keyDown(message, { key: 'Enter' });
    expect(screen.getByRole('alertdialog')).toBeTruthy();
  } else {
    fireEvent.click(screen.getByRole('button', { name: 'Child' }));
    fireEvent.click(screen.getByRole('button', { name: 'View file changes' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
  }
  vi.mocked(useCore).mockReturnValue({ ...snapshot, controlled: [{ ...parent, status: 'ended', endedAt: 2 }, child] });
  view.rerender(<App />);
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByText('This session has ended.')).toBeTruthy();
  fireEvent.keyDown(document, { key: ',' });
  expect(screen.getByRole('dialog', { name: 'Settings' })).toBeTruthy();
});

test('only visible approvals count and a child approval appears on its parent tab', () => {
  const parent = controlledWith('parent', 'Parent', []);
  const child = { ...controlledWith('child', 'Visible child', [{ id: 'visible', createdAt: 2 }]), parentId: parent.id };
  const closed = { ...controlledWith('closed', 'Hidden child', [{ id: 'hidden', createdAt: 1 }]), parentId: parent.id, provider: 'codex' as const };
  const snapshot = { ...initialDashState, connected: true, workspaces: [firstWorkspace], controlled: [parent, child, closed],
    settings: { ...settings, enabledProviders: { ...settings.enabledProviders, codex: false } } };
  vi.mocked(useCore).mockReturnValue(snapshot);
  render(<App />);
  for (const tab of [/First folder/, /Parent/]) {
    expect(screen.getByRole('tab', { name: tab }).getAttribute('aria-label')).toMatch(/1 pending approval$/);
  }
  expect(document.title).toMatch(/^\(1\)(?: |$)/);
  fireEvent.click(screen.getByRole('button', { name: '1 pending approval' }));
  expect(screen.getByRole('region', { name: 'Visible child' })).toBeTruthy();
});

test.each(['approval-expired', 'cancelled'] as const)('a spawn settled as %s removes its card and open bypass confirmation', error => {
  const spawn: PendingApproval = { id: 'spawn-1', sessionId: 'parent', kind: 'spawn', tool: 'spawn_agent', summary: '', detail: '',
    canAllowSession: false, createdAt: 1, spawn: { agentId: 'child', role: 'editor', provider: 'codex', model: null,
      effort: null, taskPreview: 'Update docs', reason: ['always'], bypass: true } };
  const parent = { ...controlledWith('parent', 'Parent', []), pending: [spawn] };
  const run: AgentRunView = { id: 'child', parentId: parent.id, roleId: bypassRole.id, role: 'editor', provider: 'codex', taskPreview: 'Update docs',
    workspaceId: firstWorkspace.id, sessionId: null, state: 'pending-approval', error: null, result: null, updatedAt: 1 };
  const snapshot = { ...initialDashState, connected: true, settings, workspaces: [firstWorkspace], controlled: [parent], agentRuns: [run] };
  vi.mocked(useCore).mockReturnValue(snapshot);
  const view = render(<App />);
  fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
  expect(screen.getByRole('alertdialog')).toBeTruthy();
  vi.mocked(useCore).mockReturnValue({ ...snapshot, controlled: [{ ...parent, pending: [] }],
    agentRuns: [{ ...run, state: 'cancelled', error, updatedAt: 2 }] });
  view.rerender(<App />);
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  expect(screen.queryByRole('button', { name: '1 pending approval' })).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

test('closed providers disappear from workspace tabs, readers, limits and the new-session picker', () => {
  const parent = controlledWith('first', 'First parent', []);
  const disabled = { ...controlledWith('second', 'Second parent', []), provider: 'codex' as const };
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, connected: true, workspaces: [firstWorkspace],
    controlled: [parent, disabled], sessions: [session('Closed reader', 'C:/work/projects/demo')],
    settings: { ...settings, enabledProviders: { ...settings.enabledProviders, codex: false } },
    providers: [{ provider: 'codex', available: true, capabilities: disabled.capabilities, efforts: [] }] });
  const { container } = render(<App />);
  expect(screen.queryByRole('tab', { name: /Second parent/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /All sessions/ }));
  expect(screen.queryByText('Closed reader')).toBeNull();
  expect(container.querySelector('.limits .codex')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'New session' }));
  expect(within(screen.getByRole('dialog')).queryByRole('button', { name: 'Codex' })).toBeNull();
});

beforeEach(() => {
  stubDockSize();
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
});


function workspaceItem(name: string) {
  const button = document.querySelector<HTMLButtonElement>('[aria-controls="workspace-menu"]')!;
  if (button.getAttribute('aria-expanded') !== 'true') fireEvent.click(button);
  return screen.getByRole('menuitem', { name });
}

afterEach(() => {
  cleanup();
  vi.mocked(request).mockReset();
  vi.mocked(requestLayout).mockReset();
  vi.mocked(requestWorktree).mockReset();
  vi.mocked(onHandoffDone).mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const savedLayout = { id: 'focus', name: 'Focus', updatedAt: 1 };
const layoutSnapshot = { ...initialDashState, connected: true, snapshotEpoch: 1, settings, layouts: [savedLayout] };
const layoutDock = (): DockviewApi => vi.mocked(createDockview).mock.results.at(-1)!.value;
const currentWrites = () => vi.mocked(requestLayout).mock.calls.map(([message]) => message)
  .filter(message => message.type === 'ctlLayoutSetCurrent');

function sampleLayout(withDiff = false): LayoutDoc {
  const element = document.createElement('div');
  const api = createDockview(element, { createComponent: () => ({ element: document.createElement('div'), init() {} }) });
  api.layout(1200, 800);
  api.addPanel({ id: 'chat', component: 'chat' });
  if (withDiff) {
    api.addPanel({ id: 'diff', component: 'diff', position: { referencePanel: 'chat', direction: 'right' } });
    api.getPanel('chat')!.group.api.setSize({ width: 800 });
  }
  const doc = { v: 1 as const, dock: { ...api.toJSON() } };
  api.dispose();
  return doc;
}

test('debounces current-layout saves and flushes on pagehide', async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(useCore).mockReturnValue({ ...layoutSnapshot, snapshotEpoch: 0 });
    vi.mocked(requestLayout).mockResolvedValue({ type: 'ctlReply', requestId: 1, ok: true });
    const { rerender } = render(<App />);
    act(() => { layoutDock().getPanel('office')!.api.close(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(currentWrites()).toHaveLength(0);
    vi.mocked(useCore).mockReturnValue(layoutSnapshot);
    rerender(<App />);
    const api = layoutDock();
    expect(api.getPanel('office')).toBeDefined();
    for (let i = 0; i < 10; i++) {
      await act(async () => {
        api.getPanel('chat')!.group.api.setSize({ width: 450 + i * 10 });
        await vi.advanceTimersByTimeAsync(20);
      });
    }
    expect(currentWrites()).toHaveLength(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(currentWrites()).toHaveLength(1);
    expect(currentWrites().at(-1)).toMatchObject({ current: { doc: { dock: api.toJSON() } } });
    await act(async () => {
      api.getPanel('office')!.api.close();
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(currentWrites()).toHaveLength(1);
    fireEvent(window, new Event('pagehide'));
    expect(currentWrites()).toHaveLength(2);
    expect(currentWrites().at(-1)).toMatchObject({ current: { doc: { dock: api.toJSON() } } });
    const trigger = screen.getByRole('button', { name: 'Layout' });
    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Reopen Office' }), { key: 'Escape' });
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: 'Reopen Office' }));
    expect(api.getPanel('office')).toBeDefined();
    const reopened = api.toJSON();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: 'Simple' }));
    expect(currentWrites()).toHaveLength(3);
    expect(currentWrites().at(-1)).toMatchObject({ current: { doc: { dock: reopened } } });
    fireEvent(window, new Event('pagehide'));
    expect(currentWrites().at(-1)).toEqual({ type: 'ctlLayoutSetCurrent', current: { template: 'simple' } });
  } finally {
    vi.useRealTimers();
  }
});

test('restores the current layout from the snapshot', async () => {
  const doc = sampleLayout();
  const cases: { currentLayout: CurrentLayout; ids: string[] }[] = [
    { currentLayout: { doc }, ids: ['chat'] },
    { currentLayout: { layoutId: savedLayout.id, doc: { v: 1, dock: {} } }, ids: ['chat'] },
    { currentLayout: { template: 'simple' }, ids: ['agents', 'chat', 'diff', 'limits'] },
  ];
  for (const { currentLayout, ids } of cases) {
    vi.mocked(useCore).mockReturnValue({ ...layoutSnapshot, snapshotEpoch: 0 });
    vi.mocked(requestLayout).mockResolvedValue({ type: 'ctlReply', requestId: 1, ok: true, layout: doc });
    const app = render(<App />);
    expect(layoutDock().panels).toHaveLength(6);
    vi.mocked(useCore).mockReturnValue({ ...layoutSnapshot, currentLayout });
    app.rerender(<App />);
    await waitFor(() => expect(layoutDock().panels.map(panel => panel.id).sort()).toEqual(ids));
    if ('layoutId' in currentLayout) {
      expect(requestLayout).toHaveBeenCalledWith({ type: 'ctlLayoutGet', id: savedLayout.id });
    }
    vi.mocked(useCore).mockReturnValue({ ...layoutSnapshot, snapshotEpoch: 2, currentLayout: null });
    app.rerender(<App />);
    expect(layoutDock().panels.map(panel => panel.id).sort()).toEqual(ids);
    fireEvent(window, new Event('pagehide'));
    expect(currentWrites()).toHaveLength(0);
    app.unmount();
  }
});

test('top bar has no limit cards; sidebar has them', () => {
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, connected: true, settings });
  const { container } = render(<App />);
  const header = within(container.querySelector('.dashboard-header')!);
  expect(header.queryByText('No data yet')).toBeNull();
  expect(within(container.querySelector('aside.side')!).getByRole('region', { name: 'Usage limits' })).toBeTruthy();
});

function loadDashboardStyles() {
  const style = document.createElement('style');
  style.textContent = readFileSync('ui/src/styles.css', 'utf8');
  document.head.append(style);
  onTestFinished(() => style.remove());
}

function verticalOverflow(element: Element) {
  return getComputedStyle(element).overflowY;
}

test('pending badge is not covered by the rail', () => {
  loadDashboardStyles();
  vi.mocked(useCore).mockReturnValue({
    ...initialDashState, settings, connected: true, workspaces: [firstWorkspace],
    controlled: [controlledWith('c1', 'Open session', [{ id: 'p1', createdAt: 1 }])],
  });
  render(<App />);
  const badge = screen.getByRole('button', { name: '1 pending approval' });
  expect(badge.closest('.dashboard-header')).toBeTruthy();
  expect(getComputedStyle(badge).position).not.toBe('fixed');
});

test('pending badge shares the layout cell, sits below modal layers and shows once at the narrow breakpoint', () => {
  loadDashboardStyles();
  const snapshot = {
    ...initialDashState, settings, connected: true, workspaces: [firstWorkspace],
    controlled: [controlledWith('c1', 'Open session', [{ id: 'p1', createdAt: 1 }])],
  };
  vi.mocked(useCore).mockReturnValue(snapshot);
  const wide = render(<App />);
  const badge = screen.getByRole('button', { name: '1 pending approval' });
  expect(badge.parentElement?.classList.contains('dashboard-tools')).toBe(true);
  expect(badge.parentElement?.querySelector('.layout-menu')).toBeTruthy();
  expect(['auto', '']).toContain(getComputedStyle(badge).zIndex);
  wide.unmount();
  const original = window.matchMedia;
  window.matchMedia = vi.fn((query: string) => ({
    matches: query === '(max-width: 900px)', media: query, onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
  onTestFinished(() => { window.matchMedia = original; });
  render(<App />);
  const badges = screen.getAllByRole('button', { name: '1 pending approval' });
  expect(badges).toHaveLength(1);
  expect(badges[0].classList.contains('rail-pend')).toBe(true);
});

test('Settings, new session and usage dialogs make the app inert', () => {
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, settings, connected: true, workspaces: [firstWorkspace],
    controlled: [controlledWith('c1', 'Open session', [{ id: 'p1', createdAt: 1 }])] });
  const view = render(<App />);
  const app = view.container.querySelector('.app') as HTMLElement;
  expect(app.hasAttribute('inert')).toBe(false);
  fireEvent.keyDown(document, { key: ',' });
  const dialog = screen.getByRole('dialog', { name: 'Settings' });
  expect(app.contains(dialog)).toBe(false);
  expect(app.hasAttribute('inert')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: /Token usage/ }));
  expect(app.hasAttribute('inert')).toBe(true);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(app.hasAttribute('inert')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'New session' }));
  expect(app.contains(screen.getByRole('dialog', { name: 'New session' }))).toBe(false);
  expect(app.hasAttribute('inert')).toBe(true);
});

test('compact limits stay visible with a long session list', () => {
  loadDashboardStyles();
  const sessions = Array.from({ length: 50 }, (_, index) => session(`Reader ${index}`, 'C:/work/projects/tool'));
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, connected: true, settings, sessions });

  const { container } = render(<App />);
  const sidebar = container.querySelector<HTMLElement>('aside.side')!;
  const list = sidebar.querySelector('#active')!;
  const limits = within(sidebar).getByRole('region', { name: 'Usage limits' });
  expect(list.querySelectorAll('.sess')).toHaveLength(50);
  expect(verticalOverflow(list)).toBe('auto');
  expect(verticalOverflow(sidebar)).toBe('clip');
  expect(list.nextElementSibling).toBe(limits);
  expect(limits.nextElementSibling).toBe(sidebar.querySelector('.side-foot'));
});

test('waits for the settings snapshot before showing sidebar limits', () => {
  vi.mocked(useCore).mockReturnValue(initialDashState);
  const { container, rerender } = render(<App />);
  const sidebar = within(container.querySelector('aside.side')!);
  expect(sidebar.queryByRole('region', { name: 'Usage limits' })).toBeNull();

  vi.mocked(useCore).mockReturnValue({
    ...layoutSnapshot,
    settings: { ...settings, enabledProviders: { ...settings.enabledProviders, agy: false } },
  });
  rerender(<App />);
  const limits = within(sidebar.getByRole('region', { name: 'Usage limits' }));
  expect(limits.getAllByRole('heading').map(heading => heading.textContent)).toEqual(['Claude', 'Codex']);
  expect(limits.queryByRole('button', { name: 'Refresh' })).toBeNull();
});

test('opening Limits after the startup snapshot shows stored windows and updates when missing limits arrive', () => {
  let receive!: (message: ServerMsg) => void;
  const store = createCoreStore({
    send() {},
    onMessage(notify) { receive = notify; return () => {}; },
    onConnection: () => () => {},
  });
  vi.mocked(useCore).mockImplementation(() => useSyncExternalStore(store.subscribe, store.getSnapshot));
  const { container } = render(<App />);
  const now = Date.now();
  const limits = {
    ...initialDashState.limits,
    claude: { fiveHour: { usedPct: 37, resetsAt: null }, weekly: null, updatedAt: now },
  };
  act(() => receive({ ...layoutSnapshot, type: 'snapshot', terminals: [], currentLayout: { template: 'office' }, limits }));
  expect(layoutDock().getPanel('limits')).toBeUndefined();
  expect(within(container.querySelector('aside.side')!).getByText('37%')).toBeTruthy();

  function openLimits() {
    fireEvent.click(screen.getByRole('button', { name: 'Layout' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reopen Limits' }));
    return within(container.querySelector('[data-panel="limits"]')!);
  }

  let panel = openLimits();
  expect(panel.getByText('37%')).toBeTruthy();
  expect(within(container.querySelector('[data-panel="limits"] .lim.agy')!).getByText('No data yet')).toBeTruthy();

  act(() => layoutDock().getPanel('limits')!.api.close());
  const agy = { ...limits.agy, geminiFiveHour: { usedPct: 18, resetsAt: null }, updatedAt: now };
  act(() => receive({ type: 'limits', limits: { ...limits, agy } }));
  panel = openLimits();
  expect(panel.getByText('18%')).toBeTruthy();
  act(() => receive({ type: 'limits', limits: { ...limits, agy: { ...agy, geminiFiveHour: { usedPct: 27, resetsAt: null } } } }));
  expect(panel.getByText('27%')).toBeTruthy();
});

test('reset uses the saved origin, while empty dock reset uses Mixed', () => {
  const doc = sampleLayout();
  doc.dock.originTemplate = 'simple';
  vi.mocked(useCore).mockReturnValue({ ...layoutSnapshot, currentLayout: { doc } });
  render(<App />);
  fireEvent.click(screen.getByRole('button', { name: 'Layout' }));
  fireEvent.click(screen.getByRole('button', { name: 'Reset to template' }));
  expect(layoutDock().getPanel('office')).toBeUndefined();
  act(() => { layoutDock().getPanel('diff')!.api.close(); });
  fireEvent(window, new Event('beforeunload'));
  expect(currentWrites().at(-1)).toMatchObject({ current: { doc: { dock: { originTemplate: 'simple' } } } });
  act(() => { for (const panel of layoutDock().panels) panel.api.close(); });
  fireEvent.click(screen.getByRole('button', { name: 'Reset layout' }));
  expect(layoutDock().getPanel('office')).toBeDefined();
});

test('language changes and proportional viewport resize keep a saved reference', async () => {
  const doc = sampleLayout(true);
  let resize!: () => void;
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly callback: () => void) {}
    observe(element: HTMLElement) { if (element.classList.contains('dock-surface')) resize = this.callback; }
    unobserve() {}
    disconnect() {}
  });
  vi.mocked(useCore).mockReturnValue({ ...layoutSnapshot, currentLayout: { doc, layoutId: savedLayout.id } });
  vi.mocked(requestLayout).mockResolvedValue({ type: 'ctlReply', requestId: 1, ok: true, layout: doc });
  const { rerender } = render(<App />);
  await waitFor(() => expect(layoutDock().panels).toHaveLength(2));
  vi.mocked(useCore).mockReturnValue({ ...layoutSnapshot, settings: { ...settings, language: 'tr' } });
  rerender(<App />);
  act(() => { layoutDock().layout(1500, 1000); });
  fireEvent(window, new Event('beforeunload'));
  expect(currentWrites()).toHaveLength(0);

  let resolveSave!: (reply: Awaited<ReturnType<typeof requestLayout>>) => void;
  vi.mocked(requestLayout).mockImplementationOnce(() => new Promise(resolve => { resolveSave = resolve; }));
  fireEvent.click(screen.getByRole('button', { name: 'Yerleşim' }));
  fireEvent.click(screen.getByRole('button', { name: 'Kaydet' }));
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(120);
  act(() => resize());
  await act(async () => { resolveSave({ type: 'ctlReply', requestId: 2, ok: true, layoutId: savedLayout.id }); });
  fireEvent(window, new Event('beforeunload'));
  expect(currentWrites()).toHaveLength(1);
  expect(currentWrites()[0]).toMatchObject({ current: { layoutId: savedLayout.id } });
});

test('hidden-document flush reports a Turkish size error once and retries on reconnect', async () => {
  vi.useFakeTimers();
  try {
    const state = { ...layoutSnapshot, settings: { ...settings, language: 'tr' as const } };
    vi.mocked(useCore).mockReturnValue(state);
    vi.mocked(requestLayout).mockResolvedValue({ type: 'ctlReply', requestId: 1, ok: false, error: 'layout-too-large' });
    const { rerender } = render(<App />);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    act(() => { layoutDock().getPanel('office')!.api.close(); });
    await act(async () => { fireEvent(document, new Event('visibilitychange')); });
    const message = 'Yerleşim 256 KiB boyut sınırını aşıyor.';
    expect(screen.getByText(message)).toBeTruthy();
    fireEvent(window, new Event('beforeunload'));
    expect(currentWrites()).toHaveLength(1);
    act(() => { vi.advanceTimersByTime(2500); });
    expect(screen.queryByText(message)).toBeNull();
    vi.mocked(useCore).mockReturnValue({ ...state, connected: false });
    rerender(<App />);
    vi.mocked(useCore).mockReturnValue({ ...state, snapshotEpoch: 2 });
    await act(async () => { rerender(<App />); });
    expect(currentWrites()).toHaveLength(2);
    expect(currentWrites()[1]).toEqual(currentWrites()[0]);
    expect(screen.queryByText(message)).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test('retries a disconnected named restore and focuses the requested approval after applying it', async () => {
  const doc = sampleLayout();
  const serialized = doc.dock as unknown as ReturnType<DockviewApi['toJSON']>;
  const group = serialized.grid.root.data as typeof serialized.grid.root[];
  Object.assign(group[0].data, { views: ['diff'], activeView: 'diff' });
  serialized.panels = { diff: { id: 'diff', contentComponent: 'diff' } };
  const state = { ...layoutSnapshot, workspaces: [firstWorkspace],
    controlled: [controlledWith('parent', 'Parent', [{ id: 'p1', createdAt: 1 }])],
    currentLayout: { layoutId: savedLayout.id, doc } };
  let rejectFirst!: (error: Error) => void;
  let resolveSecond!: (reply: Awaited<ReturnType<typeof requestLayout>>) => void;
  vi.mocked(requestLayout)
    .mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }))
    .mockImplementationOnce(() => new Promise(resolve => { resolveSecond = resolve; }));
  vi.mocked(useCore).mockReturnValue(state);
  const { rerender } = render(<App />);
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');
  fireEvent.click(screen.getByRole('button', { name: '1 pending approval' }));
  vi.mocked(useCore).mockReturnValue({ ...state, connected: false });
  rerender(<App />);
  await act(async () => { rejectFirst(new Error('disconnected')); });
  vi.mocked(useCore).mockReturnValue({ ...state, snapshotEpoch: 2 });
  rerender(<App />);
  expect(requestLayout).toHaveBeenCalledTimes(2);
  await act(async () => { resolveSecond({ type: 'ctlReply', requestId: 2, ok: true, layout: doc }); });
  expect(layoutDock().getPanel('diff')).toBeDefined();
  expect(screen.getByText('run p1')).toBeTruthy();
  expect(document.activeElement?.getAttribute('data-slot')).toBe('approvals');
  expect(focus.mock.contexts.filter(element => (element as HTMLElement).dataset.slot === 'approvals')).toHaveLength(1);
});

test.each(['snapshot', 'saved'] as const)('reports a corrupt %s layout without deleting saved layouts', async source => {
  const doc = sampleLayout();
  vi.mocked(useCore).mockReturnValue({
    ...layoutSnapshot, currentLayoutCorrupt: source === 'snapshot',
    currentLayout: source === 'saved' ? { layoutId: savedLayout.id, doc } : null,
  });
  vi.mocked(requestLayout).mockResolvedValue({ type: 'ctlReply', requestId: 1, ok: false, error: 'layout-corrupt' });
  render(<App />);
  expect(await screen.findByText('The layout could not be restored. Mixed was applied.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Layout' }));
  expect(screen.getByRole('button', { name: 'Focus' })).toBeTruthy();
  expect(vi.mocked(requestLayout).mock.calls.every(([message]) => message.type === 'ctlLayoutGet')).toBe(true);
});

test.each([true, false])('keeps the document when a saved id disappears (during restore: %s)', async missing => {
  const doc = sampleLayout();
  const state = { ...layoutSnapshot, currentLayout: { layoutId: savedLayout.id, doc } };
  vi.mocked(useCore).mockReturnValue(missing ? { ...state, layouts: [] } : state);
  vi.mocked(requestLayout).mockResolvedValue({ type: 'ctlReply', requestId: 1, ok: true, layout: doc });
  const { rerender } = render(<App />);
  await waitFor(() => expect(layoutDock().panels.map(panel => panel.id)).toEqual(['chat']));
  if (!missing) {
    vi.mocked(useCore).mockReturnValue({ ...state, layouts: [] });
    rerender(<App />);
  }
  fireEvent(window, new Event('beforeunload'));
  expect(currentWrites().at(-1)).toMatchObject({ current: { doc: { dock: { panels: { chat: {} } } } } });
  expect(currentWrites().at(-1)).not.toHaveProperty('current.layoutId');
  expect(layoutDock().panels.map(panel => panel.id)).toEqual(['chat']);
});

test('broken current layout falls back to Mixed', async () => {
  for (const failLoad of [false, true]) {
    const doc = failLoad ? sampleLayout() : { v: 1 as const, dock: {} };
    vi.mocked(useCore).mockReturnValue({ ...layoutSnapshot, snapshotEpoch: 0 });
    const app = render(<App />);
    if (failLoad) vi.spyOn(layoutDock(), 'fromJSON').mockImplementationOnce(() => { throw new Error('invalid dock'); });
    vi.mocked(useCore).mockReturnValue({ ...layoutSnapshot, currentLayout: { doc } });
    app.rerender(<App />);
    expect(await screen.findByText('The layout could not be restored. Mixed was applied.')).toBeTruthy();
    expect(layoutDock().panels).toHaveLength(6);
    fireEvent.click(screen.getByRole('button', { name: 'Layout' }));
    expect(screen.getByRole('button', { name: 'Focus' })).toBeTruthy();
    fireEvent(window, new Event('pagehide'));
    expect(requestLayout).not.toHaveBeenCalled();
    app.unmount();
  }
});

test('loading a saved layout that was deleted elsewhere shows layout-not-found and keeps the current dock', async () => {
  vi.mocked(useCore).mockReturnValue(layoutSnapshot);
  vi.mocked(requestLayout)
    .mockResolvedValueOnce({ type: 'ctlReply', requestId: 1, ok: true })
    .mockResolvedValueOnce({ type: 'ctlReply', requestId: 2, ok: false, error: 'layout-not-found' });
  const { rerender } = render(<App />);
  act(() => { layoutDock().getPanel('office')!.api.close(); });
  const before = layoutDock().toJSON();
  fireEvent.click(screen.getByRole('button', { name: 'Layout' }));
  fireEvent.click(screen.getByRole('button', { name: 'Focus' }));
  vi.mocked(useCore).mockReturnValue({ ...layoutSnapshot, layouts: [] });
  rerender(<App />);
  expect(await screen.findByText('This saved layout no longer exists.')).toBeTruthy();
  expect(requestLayout).toHaveBeenNthCalledWith(1, { type: 'ctlLayoutSetCurrent', current: { doc: { v: 1, dock: before } } });
  expect(requestLayout).toHaveBeenNthCalledWith(2, { type: 'ctlLayoutGet', id: savedLayout.id });
  expect(layoutDock().toJSON()).toEqual(before);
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

test('settings folders filter the sidebar including subfolders', () => {
  vi.mocked(useCore).mockReturnValue({
    ...initialDashState, settings: { ...DEFAULT_SETTINGS, sidebarFolders: ['C:/selected', 'D:/other'] },
    workspaces: [firstWorkspace], sessions: [
      session('Selected root', 'C:/selected'),
      session('Selected child', 'c:\\SELECTED\\child'),
      session('Second selection', '', { workspace: 'D:/other' }),
      session('Similar path', 'C:/selected-other'),
      session('Workspace only', firstWorkspace.path),
    ],
  });
  const { container } = render(<App />);
  for (const area of [within(container.querySelector('aside')!), within(container.querySelector('#grid')!)]) {
    expect(area.getByText('Selected root')).toBeTruthy();
    expect(area.getByText('Selected child')).toBeTruthy();
    expect(area.getByText('Second selection')).toBeTruthy();
    expect(area.queryByText('Similar path')).toBeNull();
    expect(area.queryByText('Workspace only')).toBeNull();
  }
});

test.each([
  ['/', '/tmp/project', '\\\\server\\share\\repo'],
  ['/repo/a\\b', '/repo/a\\b/child', '/repo/a/b'],
  ['\\\\server\\share', '\\\\SERVER\\\\SHARE\\repo', '\\\\server\\other\\repo'],
  ['///tmp/project', '/tmp/project/child', '/tmp/project-other'],
] as const)('filters sidebar and grid paths under %j and counts hidden sessions', (folder, visible, hidden) => {
  vi.mocked(useCore).mockReturnValue({
    ...initialDashState, connected: true, settings: { ...settings, sidebarFolders: [folder] },
    sessions: [session('Visible session', visible), session('Hidden session', hidden)],
  });
  const { container } = render(<App />);
  const sidebar = within(container.querySelector('aside')!);
  const grid = within(container.querySelector('#grid')!);
  for (const area of [sidebar, grid]) {
    expect(area.getByText('Visible session')).toBeTruthy();
    expect(area.queryByText('Hidden session')).toBeNull();
  }
  expect(sidebar.getByRole('button', { name: /1 hidden/ })).toBeTruthy();
});

test('empty folder list falls back to workspace folders, then to all', () => {
  const snapshot = { ...initialDashState, settings: { ...DEFAULT_SETTINGS, sidebarFolders: [] }, sessions: [
    session('Workspace session', `${firstWorkspace.path}/child`),
    session('Outside session', secondWorkspace.path),
  ] };
  vi.mocked(useCore).mockReturnValue({ ...snapshot, workspaces: [firstWorkspace] });
  const { container, rerender } = render(<App />);
  const sidebar = within(container.querySelector('aside')!);
  expect(sidebar.getByText('Workspace session')).toBeTruthy();
  expect(sidebar.queryByText('Outside session')).toBeNull();
  expect(sidebar.getByRole('button', { name: /Workspace folders/ })).toBeTruthy();

  vi.mocked(useCore).mockReturnValue(snapshot);
  rerender(<App />);
  expect(sidebar.getByText('Outside session')).toBeTruthy();
  expect(sidebar.getByRole('button', { name: 'All folders' })).toBeTruthy();
});

test('sidebar shows the filter source and the hidden count', () => {
  vi.mocked(useCore).mockReturnValue({
    ...initialDashState, connected: true, settings: { ...settings, sidebarFolders: ['C:/work/projects', 'D:/selected'] },
    sessions: [session('Hidden session', 'C:/elsewhere'), session('Visible session', 'C:/work/projects/tool'),
      session('Closed session', 'C:/elsewhere', { active: false, endedAt: 1 })],
  });
  const { container } = render(<App />);
  const filter = within(container.querySelector('aside')!).getByRole('button', { name: /2 folders.*1 hidden/ });
  fireEvent.click(filter);
  expect(screen.getByRole('dialog', { name: 'Settings' })).toBeTruthy();
});

test('archived workspaces are not used as fallback folders', () => {
  const snapshot = { ...initialDashState, settings: { ...DEFAULT_SETTINGS, sidebarFolders: [] }, sessions: [
    session('Open workspace session', firstWorkspace.path), session('Archived workspace session', secondWorkspace.path),
  ] };
  const archivedWorkspace = { ...secondWorkspace, archived: true };
  vi.mocked(useCore).mockReturnValue({ ...snapshot, workspaces: [firstWorkspace, archivedWorkspace] });
  const { container, rerender } = render(<App />);
  const sidebar = within(container.querySelector('aside')!);
  expect(sidebar.getByText('Open workspace session')).toBeTruthy();
  expect(sidebar.queryByText('Archived workspace session')).toBeNull();

  vi.mocked(useCore).mockReturnValue({ ...snapshot, workspaces: [archivedWorkspace] });
  rerender(<App />);
  expect(sidebar.getByText('Archived workspace session')).toBeTruthy();
  expect(sidebar.getByRole('button', { name: 'All folders' })).toBeTruthy();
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

  expect(within(container.querySelector<HTMLElement>('aside #active')!).queryByRole('heading')).toBeNull();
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

test('Office includes a native agent linked to a controlled role session and opens its chat', () => {
  const parent = controlledWith('parent', 'Parent', []);
  const role = { ...controlledWith('role', 'Role', []), provider: 'codex' as const, parentId: parent.id };
  const native = agent('Inspect role files', role.cwd, `codex:${role.nativeId}`);
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, connected: true, settings,
    workspaces: [firstWorkspace], controlled: [parent, role], agents: [native] });
  const { container } = render(<App />);
  const office = within(container.querySelector('[data-panel="office"]')!);
  fireEvent.click(office.getByRole('button', { name: /Inspect role files/ }));
  fireEvent.click(office.getByRole('button', { name: 'Chat' }));
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(screen.getByRole('dialog').textContent).toContain(native.task);
});

test('floor picking selects the workspace without revealing chat, and the workspace tab changes the floor', () => {
  localStorage.setItem(selectionKey, JSON.stringify({ workspaceId: firstWorkspace.id, sessionIds: {} }));
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, settings, connected: true,
    workspaces: [firstWorkspace, secondWorkspace] });
  const { container } = render(<App />);
  act(() => layoutDock().getPanel('chat')!.api.close());
  const office = within(container.querySelector('[data-panel="office"]')!);
  fireEvent.click(office.getByRole('button', { name: /^Second folder/ }));
  expect(screen.getByRole('tab', { name: 'Second folder' }).getAttribute('aria-selected')).toBe('true');
  expect(layoutDock().getPanel('chat')).toBeUndefined();
  fireEvent.click(screen.getByRole('tab', { name: 'First folder' }));
  expect(office.getByRole('button', { name: /^First folder/ }).getAttribute('aria-current')).toBe('true');
  expect(layoutDock().getPanel('chat')).toBeDefined();
});

test('archiving the current floor falls back to the active workspace and then to the empty office', () => {
  localStorage.setItem(selectionKey, JSON.stringify({ workspaceId: secondWorkspace.id, sessionIds: {} }));
  const snapshot = { ...initialDashState, settings, connected: true, workspaces: [firstWorkspace, secondWorkspace] };
  vi.mocked(useCore).mockReturnValue(snapshot);
  const { container, rerender } = render(<App />);
  const office = within(container.querySelector('[data-panel="office"]')!);
  expect(office.getByRole('button', { name: /^Second folder/ }).getAttribute('aria-current')).toBe('true');
  vi.mocked(useCore).mockReturnValue({ ...snapshot, workspaces: [firstWorkspace, { ...secondWorkspace, archived: true }] });
  rerender(<App />);
  expect(office.queryByRole('button', { name: /^Second folder/ })).toBeNull();
  expect(office.getByRole('button', { name: /^First folder/ }).getAttribute('aria-current')).toBe('true');
  vi.mocked(useCore).mockReturnValue({ ...snapshot, workspaces: [] });
  rerender(<App />);
  expect(office.getByText('Open a workspace to see its office floor.')).toBeTruthy();
});

test('the appearance checkbox persists the elevator preference', () => {
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, settings });
  const { unmount } = render(<App />);
  fireEvent.keyDown(document, { key: ',' });
  const checkbox = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Elevator animation' });
  expect(checkbox.checked).toBe(true);
  fireEvent.click(checkbox);
  expect(checkbox.checked).toBe(false);
  unmount();
  render(<App />);
  fireEvent.keyDown(document, { key: ',' });
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Elevator animation' }).checked).toBe(false);
  localStorage.setItem('ad-office', 'null');
});

function handoffFixture() {
  const source = controlledWith('c1', 'Source', []);
  const other = controlledWith('c2', 'Other', []);
  const target = { ...controlledWith('target', 'Hand-off target', []), provider: 'codex' as const, handoffSourceSessionId: source.id };
  const snapshot = {
    ...initialDashState, settings, connected: true, workspaces: [firstWorkspace], controlled: [source, other],
    providers: [{ provider: 'codex' as const, available: true, efforts: [], capabilities: source.capabilities }],
  };
  vi.mocked(useCore).mockReturnValue(snapshot);
  const listeners = new Set<(message: HandoffDoneMsg) => void>();
  vi.mocked(onHandoffDone).mockImplementation(notify => {
    listeners.add(notify);
    return () => { listeners.delete(notify); };
  });
  let accept!: (reply: CtlReply) => void;
  vi.mocked(request).mockReturnValueOnce(new Promise(resolve => { accept = resolve; }));
  const ok = { type: 'ctlReply', requestId: 4, ok: true } satisfies CtlReply;
  const done: HandoffDoneMsg = { type: 'handoffDone', requestId: ok.requestId, sourceSessionId: source.id, targetSessionId: target.id, error: null };
  return {
    source, other, target, snapshot, ok, listeners,
    reply: (reply: CtlReply = ok) => act(async () => { accept(reply); }),
    complete: (message: Partial<HandoffDoneMsg> = {}) => act(async () => { listeners.forEach(notify => notify({ ...done, ...message })); }),
  };
}

function handoffFromComposer() {
  const box = screen.getByRole('textbox', { name: 'Message' });
  fireEvent.change(box, { target: { value: '/handoff codex' } });
  fireEvent.keyDown(box, { key: 'Enter' });
}

const externalDemo = session('demo', secondWorkspace.path, { liveness: 'stopped' });
const externalTarget = controlledSession({
  id: 'external-target', provider: 'codex', nativeId: 'demo', title: 'Imported session', workspaceId: secondWorkspace.id,
});
const externalSnapshot = {
  ...initialDashState, connected: true, snapshotEpoch: 1, sessions: [externalDemo],
  workspaces: [firstWorkspace, secondWorkspace],
  providers: [{ provider: 'codex' as const, available: true, efforts: [], capabilities: externalTarget.capabilities }],
};

function pickExternal() {
  fireEvent.click(within(screen.getByRole('complementary')).getByRole('button', { name: /demo/ }));
}

test.each(['agent', 'session'] as const)('the %s terminal closes when its target is lost', type => {
  const linked = agent('Linked subagent', externalDemo.cwd, externalDemo.id);
  const snapshot = { ...externalSnapshot, agents: [linked] };
  vi.mocked(useCore).mockReturnValue(snapshot);
  const { rerender } = render(<App />);
  pickExternal();
  fireEvent.click(screen.getByRole('button', { name: type === 'agent' ? /Open conversation.*Linked subagent/ : /Open main session/ }));
  expect(screen.getByRole('dialog')).toBeTruthy();
  vi.mocked(useCore).mockReturnValue(type === 'agent' ? { ...snapshot, agents: [] } : {
    ...snapshot, sessions: [{ ...externalDemo, endedAt: 2, active: false }],
  });
  rerender(<App />);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByText('This session has ended.')).toBeTruthy();
  fireEvent.keyDown(document, { key: ',' });
  expect(screen.getByRole('dialog', { name: 'Settings' })).toBeTruthy();
});

test('resumed external session is hidden from read-only sidebar and grid', () => {
  vi.mocked(useCore).mockReturnValue(externalSnapshot);
  const { container, rerender } = render(<App />);
  const sidebar = within(container.querySelector('aside')!);
  expect(sidebar.getByText('demo')).toBeTruthy();
  expect(within(container.querySelector('#grid')!).getByText('demo')).toBeTruthy();
  vi.mocked(useCore).mockReturnValue({ ...externalSnapshot, controlled: [externalTarget] });
  rerender(<App />);
  fireEvent.click(sidebar.getByRole('button', { name: /All sessions/ }));
  const grid = within(container.querySelector('#grid')!);
  expect(sidebar.queryByText('demo')).toBeNull();
  expect(grid.queryByText('demo')).toBeNull();
});

test('uncertain external session requires confirmation before ctlExternalResume confirm:true and live disables Resume', async () => {
  vi.mocked(useCore).mockReturnValue({
    ...externalSnapshot, sessions: [{ ...externalDemo, liveness: 'uncertain' }],
  });
  const { rerender } = render(<App />);
  pickExternal();
  fireEvent.click(screen.getByRole('button', { name: 'Resume in app' }));
  expect(request).not.toHaveBeenCalled();
  const confirm = () => within(screen.getByRole('alertdialog', { name: 'Resume external session?' }))
    .getByRole('button', { name: 'Resume anyway' });

  vi.mocked(useCore).mockReturnValue({
    ...externalSnapshot, sessions: [{ ...externalDemo, liveness: 'live' }],
  });
  rerender(<App />);
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Resume in app' }).disabled).toBe(true);
  expect(request).not.toHaveBeenCalled();

  vi.mocked(useCore).mockReturnValue({
    ...externalSnapshot, sessions: [{ ...externalDemo, liveness: 'uncertain' }],
  });
  rerender(<App />);
  fireEvent.click(screen.getByRole('button', { name: 'Resume in app' }));
  vi.mocked(request).mockResolvedValueOnce({ type: 'ctlReply', requestId: 7, ok: true, sessionId: externalTarget.id });
  await act(async () => { fireEvent.click(confirm()); });
  expect(request).toHaveBeenCalledExactlyOnceWith({ type: 'ctlExternalResume', targetId: externalDemo.id, confirm: true });
  vi.mocked(useCore).mockReturnValue({ ...externalSnapshot, controlled: [externalTarget] });
  rerender(<App />);
  expect(screen.getByRole('tab', { name: secondWorkspace.name, selected: true })).toBeTruthy();
  expect(screen.getByRole('tab', { name: /Imported session/, selected: true })).toBeTruthy();
});

test.each(['confirm-required', 'busy'] as const)('external resume holds its lock until %s and ignores a reply after leaving the source', async error => {
  vi.mocked(useCore).mockReturnValue({
    ...externalSnapshot, sessions: [externalDemo, session('other', firstWorkspace.path)],
  });
  let reply!: (value: CtlReply) => void;
  vi.mocked(request).mockReturnValueOnce(new Promise(resolve => { reply = resolve; }));
  render(<App />);
  pickExternal();
  fireEvent.click(screen.getByRole('button', { name: /Open main session/ }));
  const terminal = screen.getByRole('dialog');
  const resume = within(terminal).getByRole('button', { name: 'Resume in app' });
  fireEvent.click(resume);
  fireEvent.click(resume);
  expect(resume.getAttribute('aria-busy')).toBe('true');
  expect(request).toHaveBeenCalledExactlyOnceWith({ type: 'ctlExternalResume', targetId: externalDemo.id });
  if (error === 'confirm-required') {
    fireEvent.click(within(terminal).getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('button', { name: /All sessions/ }));
    pickExternal();
  }
  await act(async () => { reply({ type: 'ctlReply', requestId: 8, ok: false, error }); });
  expect(screen.queryByRole('alertdialog')).toBeNull();
  if (error === 'busy') expect(within(terminal).getByRole('alert').textContent).toMatch(/busy/i);
  expect(request).toHaveBeenCalledTimes(1);
});

test('a stopped external session opens confirmation when core requests it', async () => {
  vi.mocked(useCore).mockReturnValue(externalSnapshot);
  vi.mocked(request).mockResolvedValueOnce({ type: 'ctlReply', requestId: 8, ok: false, error: 'confirm-required' });
  render(<App />);
  pickExternal();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Resume in app' })); });
  expect(request).toHaveBeenCalledExactlyOnceWith({ type: 'ctlExternalResume', targetId: externalDemo.id });
  expect(screen.getByRole('alertdialog').textContent).toMatch(/still be open elsewhere/i);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
});

test('shows a localized error if core discovers ownership after external Resume is offered', async () => {
  vi.mocked(useCore).mockReturnValue(externalSnapshot);
  vi.mocked(request).mockResolvedValue({ type: 'ctlReply', requestId: 1, ok: false, error: 'session-owned-by-run' });
  render(<App />);
  pickExternal();
  fireEvent.click(screen.getByRole('button', { name: 'Resume in app' }));
  expect(await screen.findByText('This session belongs to a worktree agent run.')).toBeTruthy();
});

test('an external resume stays locked across reader selections until its reply settles', async () => {
  const other = session('Other external', firstWorkspace.path, { liveness: 'uncertain' });
  vi.mocked(useCore).mockReturnValue({ ...externalSnapshot, sessions: [externalDemo, other] });
  let reply!: (value: CtlReply) => void;
  vi.mocked(request).mockReturnValueOnce(new Promise(resolve => { reply = resolve; }));
  render(<App />);
  pickExternal();
  fireEvent.click(screen.getByRole('button', { name: 'Resume in app' }));
  fireEvent.click(within(screen.getByRole('complementary')).getByRole('button', { name: /Other external/ }));
  const resume = screen.getByRole<HTMLButtonElement>('button', { name: 'Resume in app' });
  expect(resume.disabled).toBe(true);
  fireEvent.click(resume);
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(request).toHaveBeenCalledExactlyOnceWith({ type: 'ctlExternalResume', targetId: externalDemo.id });

  await act(async () => { reply({ type: 'ctlReply', requestId: 8, ok: false, error: 'confirm-required' }); });
  expect(resume.disabled).toBe(false);
  fireEvent.click(resume);
  expect(screen.getByRole('alertdialog')).toBeTruthy();
});

test('terminal resume selects the new workspace even when the controlled session is published before the reply', async () => {
  vi.mocked(useCore).mockReturnValue(externalSnapshot);
  let reply!: (value: CtlReply) => void;
  vi.mocked(request).mockReturnValueOnce(new Promise(resolve => { reply = resolve; }));
  const { rerender } = render(<App />);
  pickExternal();
  fireEvent.click(screen.getByRole('button', { name: /Open main session/ }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Resume in app' }));
  vi.mocked(useCore).mockReturnValue({ ...externalSnapshot, controlled: [externalTarget] });
  rerender(<App />);
  await act(async () => { reply({ type: 'ctlReply', requestId: 8, ok: true, sessionId: externalTarget.id }); });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByRole('tab', { name: secondWorkspace.name, selected: true })).toBeTruthy();
  expect(screen.getByRole('tab', { name: /Imported session/, selected: true })).toBeTruthy();
});

test('reader resume selects the imported session after the source goes inactive', async () => {
  vi.mocked(useCore).mockReturnValue(externalSnapshot);
  let reply!: (value: CtlReply) => void;
  vi.mocked(request).mockReturnValueOnce(new Promise(resolve => { reply = resolve; }));
  const { rerender } = render(<App />);
  pickExternal();
  fireEvent.click(screen.getByRole('button', { name: 'Resume in app' }));
  expect(request).toHaveBeenCalledExactlyOnceWith({ type: 'ctlExternalResume', targetId: externalDemo.id });

  vi.mocked(useCore).mockReturnValue({
    ...externalSnapshot, sessions: [{ ...externalDemo, active: false }], controlled: [externalTarget],
  });
  rerender(<App />);
  expect(within(screen.getByRole('complementary')).queryByText('demo')).toBeNull();
  await act(async () => { reply({ type: 'ctlReply', requestId: 8, ok: true, sessionId: externalTarget.id }); });
  expect(screen.getByRole('tab', { name: secondWorkspace.name, selected: true })).toBeTruthy();
  expect(screen.getByRole('tab', { name: /Imported session/, selected: true })).toBeTruthy();
});

test('reader hand-off selects the target after the source goes inactive', async () => {
  const flow = handoffFixture();
  vi.mocked(useCore).mockReturnValue(externalSnapshot);
  const { rerender } = render(<App />);
  pickExternal();
  fireEvent.click(screen.getByRole('button', { name: 'Hand off to Codex' }));
  expect(request).toHaveBeenCalledExactlyOnceWith({ type: 'ctlExternalHandoff', targetId: externalDemo.id, provider: 'codex' });
  await flow.reply();

  vi.mocked(useCore).mockReturnValue({
    ...externalSnapshot, sessions: [{ ...externalDemo, active: false }],
    controlled: [{ ...flow.target, workspaceId: secondWorkspace.id }],
  });
  rerender(<App />);
  expect(within(screen.getByRole('complementary')).queryByText('demo')).toBeNull();
  await flow.complete({ sourceSessionId: externalDemo.id });
  expect(screen.getByRole('tab', { name: secondWorkspace.name, selected: true })).toBeTruthy();
  expect(screen.getByRole('tab', { name: /Hand-off target/, selected: true })).toBeTruthy();
});

test.each([
  { label: 'empty cwd', source: { cwd: '' }, provider: {}, reason: 'The session has no working folder.', blocksHandoff: true },
  { label: 'blank cwd', source: { cwd: ' \t ' }, provider: {}, reason: 'The session has no working folder.', blocksHandoff: true },
  { label: 'invalid Claude UUID', source: { id: 'claude:demo' }, provider: {}, reason: 'This Claude session does not have a valid session ID.', blocksHandoff: false },
  { label: 'invalid Claude prefix', source: { id: 'invalid12345678-1234-1234-1234-123456789abc' }, provider: {}, reason: 'This Claude session does not have a valid session ID.', blocksHandoff: false },
  { label: 'unavailable CLI', source: {}, provider: { available: false }, reason: 'The provider CLI is unavailable.', blocksHandoff: true },
  { label: 'missing Ask mode', source: {}, provider: { capabilities: { ...externalTarget.capabilities, permissionModes: [] } }, reason: 'The provider does not support Ask mode.', blocksHandoff: true },
] as const)('external eligibility handles $label', ({ source, provider, reason, blocksHandoff }) => {
  const claude = { ...externalDemo, provider: 'claude' as const, id: 'claude:12345678-1234-1234-1234-123456789abc', ...source };
  vi.mocked(useCore).mockReturnValue({
    ...externalSnapshot, workspaces: [], sessions: [claude], providers: [{
      ...externalSnapshot.providers[0], provider: 'claude', ...provider,
      capabilities: { ...externalTarget.capabilities, permissionModes: [...(provider.capabilities?.permissionModes ?? externalTarget.capabilities.permissionModes)] },
    }],
  });
  render(<App />);
  pickExternal();
  const resume = screen.getByRole<HTMLButtonElement>('button', { name: 'Resume in app', description: reason });
  expect(resume.disabled).toBe(true);
  fireEvent.click(resume);
  const handoff = screen.getByRole<HTMLButtonElement>('button', { name: 'Hand off to Claude' });
  expect(handoff.disabled).toBe(blocksHandoff);
  if (blocksHandoff) {
    expect(screen.getByRole('button', { name: 'Hand off to Claude', description: reason })).toBe(handoff);
    fireEvent.click(handoff);
  }
  expect(request).not.toHaveBeenCalled();
});

test('subagent terminals and unmatched reader headers omit external actions', () => {
  vi.mocked(useCore).mockReturnValue({
    ...externalSnapshot,
    agents: [
      { ...agent('Linked subagent', externalDemo.cwd, externalDemo.id), id: externalDemo.id },
      agent('Unmatched subagent', externalDemo.cwd, null),
    ],
  });
  render(<App />);
  pickExternal();
  expect(screen.getByRole('button', { name: 'Resume in app' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /Open conversation.*Linked subagent/ }));
  const terminal = within(screen.getByRole('dialog', { name: /Linked subagent/ }));
  expect(terminal.queryByRole('button', { name: 'Resume in app' })).toBeNull();
  expect(terminal.queryByRole('button', { name: 'Hand off to Codex' })).toBeNull();
  fireEvent.click(terminal.getByRole('button', { name: 'Close' }));

  fireEvent.click(within(screen.getByRole('complementary')).getByRole('button', { name: /Unmatched/ }));
  expect(screen.getByRole('heading', { name: 'Unmatched' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Open main session|Resume in app|Hand off to Codex/ })).toBeNull();
});

test('external failures clear when switching between reader and terminal', async () => {
  vi.mocked(useCore).mockReturnValue(externalSnapshot);
  vi.mocked(request).mockResolvedValueOnce({ type: 'ctlReply', requestId: 8, ok: false, error: 'busy' });
  render(<App />);
  pickExternal();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Resume in app' })); });
  expect(screen.getByRole('alert').textContent).toMatch(/busy/i);
  fireEvent.click(screen.getByRole('button', { name: /Open main session/ }));
  const terminal = screen.getByRole('dialog');
  expect(within(terminal).queryByRole('alert')).toBeNull();
  fireEvent.click(within(terminal).getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('alert')).toBeNull();
});

test('external CLI-not-found offers a shortcut to Settings', async () => {
  vi.mocked(useCore).mockReturnValue(externalSnapshot);
  vi.mocked(request).mockResolvedValueOnce({ type: 'ctlReply', requestId: 8, ok: false, error: 'cli-not-found' });
  render(<App />);
  pickExternal();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Resume in app' })); });
  fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Open Settings' }));
  expect(screen.getByRole('button', { name: /Token usage/ })).toBeTruthy();
});

test.each(['workspace change', 'snapshot change', 'provider unavailable', 'already imported'] as const)
  ('an open confirmation cannot send a resume after %s', (change) => {
    const snapshot = { ...externalSnapshot, sessions: [{ ...externalDemo, liveness: 'uncertain' as const }] };
    vi.mocked(useCore).mockReturnValue(snapshot);
    const { rerender } = render(<App />);
    pickExternal();
    fireEvent.click(screen.getByRole('button', { name: 'Resume in app' }));
    const confirm = within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Resume anyway' });
    if (change === 'workspace change') {
      fireEvent.click(screen.getByRole('tab', { name: secondWorkspace.name, hidden: true }));
    } else {
      vi.mocked(useCore).mockReturnValue({
        ...snapshot,
        snapshotEpoch: change === 'snapshot change' ? 2 : snapshot.snapshotEpoch,
        controlled: change === 'already imported' ? [externalTarget] : [],
        providers: change === 'provider unavailable' ? [] : snapshot.providers,
      });
      rerender(<App />);
    }
    expect(screen.queryByRole('alertdialog')).toBeNull();
    fireEvent.click(confirm);
    expect(request).not.toHaveBeenCalled();
  });

test('external hand-off shows the completion error in one source error slot and unlocks the action', async () => {
  const flow = handoffFixture();
  vi.mocked(useCore).mockReturnValue(externalSnapshot);
  render(<App />);
  pickExternal();
  const handoff = screen.getByRole<HTMLButtonElement>('button', { name: 'Hand off to Codex' });
  fireEvent.click(handoff);
  expect(handoff.getAttribute('aria-busy')).toBe('true');
  await flow.reply();
  await flow.complete({ sourceSessionId: externalDemo.id, targetSessionId: null, error: 'spawn-failed' });
  expect(screen.getAllByRole('alert').map(alert => alert.textContent)).toEqual(['The CLI process could not be started.']);
  expect(handoff.disabled).toBe(false);
  expect(handoff.hasAttribute('aria-busy')).toBe(false);
});

test.each(['stays', 'leaves', 'returns'] as const)('external hand-off in reader view selects the target only when the user %s', async navigation => {
  const flow = handoffFixture();
  const snapshot = { ...externalSnapshot, sessions: [{ ...externalDemo, liveness: 'live' as const }] };
  vi.mocked(useCore).mockReturnValue(snapshot);
  const { rerender } = render(<App />);
  pickExternal();
  const handoff = screen.getByRole('button', { name: 'Hand off to Codex' });
  fireEvent.click(handoff);
  fireEvent.click(handoff);
  expect(request).toHaveBeenCalledExactlyOnceWith({ type: 'ctlExternalHandoff', targetId: externalDemo.id, provider: 'codex' });
  const target = { ...flow.target, workspaceId: secondWorkspace.id };
  vi.mocked(useCore).mockReturnValue({ ...snapshot, controlled: [target] });
  rerender(<App />);
  await flow.reply();
  await flow.complete({ sourceSessionId: externalDemo.id, requestId: flow.ok.requestId + 1 });
  expect(screen.queryByRole('tab', { name: /Hand-off target/, selected: true })).toBeNull();
  if (navigation !== 'stays') fireEvent.click(screen.getByRole('button', { name: /All sessions/ }));
  if (navigation === 'returns') pickExternal();
  await flow.complete({ sourceSessionId: externalDemo.id });
  expect(Boolean(screen.queryByRole('tab', { name: /Hand-off target/, selected: true }))).toBe(navigation === 'stays');
});

test('/new opens the preset dialog for the source workspace', () => {
  const source = { ...controlledWith('c1', 'Source', []), workspaceId: secondWorkspace.id, cwd: secondWorkspace.path };
  vi.mocked(useCore).mockReturnValue({
    ...initialDashState, settings, connected: true, workspaces: [firstWorkspace, secondWorkspace], controlled: [source],
  });
  render(<App />);
  fireEvent.click(screen.getByRole('tab', { name: 'Second folder' }));
  const box = screen.getByRole('textbox', { name: 'Message' });
  fireEvent.change(box, { target: { value: '/new' } });
  fireEvent.keyDown(box, { key: 'Enter' });
  const dialog = screen.getByRole('dialog', { name: 'New session' });
  expect(within(dialog).getByLabelText<HTMLInputElement>('Folder').value).toBe(secondWorkspace.path);
  expect(request).not.toHaveBeenCalled();
});

test.each(['stays', 'switches', 'returns'] as const)('selects the hand-off target only when the user %s on the source', async navigation => {
  const source = controlledWith('c1', 'Source', []);
  const other = controlledWith('c2', 'Other', []);
  const target = { ...controlledWith('c3', 'Hand-off target', []), provider: 'codex' as const, handoffSourceSessionId: source.id };
  const snapshot = {
    ...initialDashState, settings, connected: true, workspaces: [firstWorkspace], controlled: [source, other],
    providers: [{ provider: 'codex' as const, available: true, efforts: [], capabilities: source.capabilities }],
  };
  vi.mocked(useCore).mockReturnValue(snapshot);
  let accept!: (reply: CtlReply) => void;
  vi.mocked(request).mockReturnValueOnce(new Promise(resolve => { accept = resolve; }));
  const listeners = new Set<(message: HandoffDoneMsg) => void>();
  vi.mocked(onHandoffDone).mockImplementation(notify => {
    listeners.add(notify);
    return () => { listeners.delete(notify); };
  });
  const { rerender } = render(<App />);
  function startHandoff() {
    const box = screen.getByRole('textbox', { name: 'Message' });
    fireEvent.change(box, { target: { value: '/handoff codex' } });
    fireEvent.keyDown(box, { key: 'Enter' });
  }
  startHandoff();
  if (navigation !== 'stays') fireEvent.click(screen.getByRole('tab', { name: /Other/ }));
  if (navigation === 'returns') {
    fireEvent.click(screen.getByRole('tab', { name: /Source/ }));
    startHandoff();
  }
  expect(request).toHaveBeenCalledExactlyOnceWith({ type: 'ctlHandoff', sessionId: source.id, provider: 'codex' });
  await act(async () => { accept({ type: 'ctlReply', requestId: 4, ok: true }); });
  vi.mocked(useCore).mockReturnValue({ ...snapshot, controlled: [source, other, target] });
  rerender(<App />);
  const done: HandoffDoneMsg = { type: 'handoffDone', requestId: 4, sourceSessionId: source.id, targetSessionId: target.id, error: null };
  await act(async () => { listeners.forEach(notify => notify(done)); });
  const selected = navigation === 'stays' ? target : navigation === 'switches' ? other : source;
  expect(screen.getByRole('tab', { name: new RegExp(selected.title), selected: true })).toBeTruthy();
});

test.each(['workspace', 'reader'] as const)('leaving for the %s prevents hand-off navigation even after returning', async navigation => {
  const flow = handoffFixture();
  vi.mocked(useCore).mockReturnValue({ ...flow.snapshot, workspaces: [firstWorkspace, secondWorkspace] });
  const { rerender } = render(<App />);
  handoffFromComposer();
  await flow.reply();
  if (navigation === 'workspace') fireEvent.click(screen.getByRole('tab', { name: 'Second folder' }));
  else fireEvent.click(screen.getByRole('button', { name: /All sessions/ }));
  expect(screen.queryByRole('region', { name: 'Source' })).toBeNull();
  if (navigation === 'workspace') fireEvent.click(screen.getByRole('tab', { name: 'First folder' }));
  else fireEvent.click(screen.getByRole('tab', { name: /^Source ·/ }));
  vi.mocked(useCore).mockReturnValue({ ...flow.snapshot, controlled: [...flow.snapshot.controlled, flow.target] });
  rerender(<App />);
  await flow.complete();
  expect(screen.getByRole('tab', { name: /^Source ·/, selected: true })).toBeTruthy();
});

test.each(['New session', 'History'] as const)('hand-off completion cannot replace a session selected from %s before it is published', async dialog => {
  const flow = handoffFixture();
  const selected = controlledWith('c3', 'Selected session', []);
  const snapshot = { ...flow.snapshot, controlled: [...flow.snapshot.controlled, { ...selected, endedAt: 2 }] };
  vi.mocked(useCore).mockReturnValue(snapshot);
  const { rerender } = render(<App />);
  handoffFromComposer();
  await flow.reply();
  if (dialog === 'History') {
    vi.mocked(request).mockResolvedValueOnce({ ...flow.ok, history: [{
      sessionId: selected.id, provider: selected.provider, title: selected.title, endedAt: 2, canResume: true, firstUserText: '',
    }] });
    fireEvent.click(workspaceItem('History'));
  } else {
    fireEvent.click(screen.getByRole('button', { name: 'New session' }));
  }
  vi.mocked(request).mockResolvedValueOnce({ ...flow.ok, sessionId: selected.id });
  fireEvent.click(await screen.findByRole('button', { name: dialog === 'History' ? 'Resume' : 'Start session' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  vi.mocked(useCore).mockReturnValue({ ...snapshot, controlled: [...snapshot.controlled, flow.target] });
  rerender(<App />);
  await flow.complete();
  expect(screen.getByRole('tab', { name: /^Source ·/, selected: true })).toBeTruthy();
  vi.mocked(useCore).mockReturnValue({ ...snapshot, controlled: [...flow.snapshot.controlled, selected, flow.target] });
  rerender(<App />);
  expect(screen.getByRole('tab', { name: /^Selected session ·/, selected: true })).toBeTruthy();
});

test.each(['spawn-failed', 'cli-not-found'] as const)('shows %s after leaving and returning during an accepted hand-off', async error => {
  const flow = handoffFixture();
  const { rerender } = render(<App />);
  handoffFromComposer();
  await flow.reply();
  vi.mocked(useCore).mockReturnValue({ ...flow.snapshot, controlled: [{ ...flow.source, handoffPending: true }, flow.other] });
  rerender(<App />);
  fireEvent.click(screen.getByRole('tab', { name: /^Other ·/ }));
  if (error === 'cli-not-found') fireEvent.click(screen.getByRole('tab', { name: /^Source ·/ }));
  await flow.complete({ error, detail: error === 'cli-not-found' ? 'codex' : undefined, targetSessionId: null });
  if (error === 'spawn-failed') {
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: /^Source ·/ }));
  }
  expect(screen.getByRole('alert').textContent).toContain(error === 'spawn-failed' ? 'The CLI process could not be started.' : 'Codex CLI was not found.');
  if (error === 'cli-not-found') expect(screen.getByRole('button', { name: 'Open Settings' })).toBeTruthy();
});

test('a menu hand-off keeps its draft, lock and refusal after a tab remount before the reply', async () => {
  const flow = handoffFixture();
  render(<App />);
  const text = 'Unsent draft';
  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: text } });
  fireEvent.click(screen.getByLabelText('Session menu'));
  fireEvent.click(screen.getByRole('button', { name: 'Hand off to Codex' }));
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' }).value).toBe(text);
  fireEvent.click(screen.getByRole('tab', { name: /^Other ·/ }));
  fireEvent.click(screen.getByRole('tab', { name: /^Source ·/ }));
  const box = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
  const send = screen.getByRole<HTMLButtonElement>('button', { name: 'Send' });
  fireEvent.change(box, { target: { value: '/new' } });
  expect(send.disabled).toBe(true);
  fireEvent.keyDown(box, { key: 'Enter' });
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.change(box, { target: { value: text } });
  fireEvent.click(screen.getByLabelText('Session menu'));
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Hand off to Codex' }).disabled).toBe(true);
  expect(request).toHaveBeenCalledOnce();
  await flow.reply({ ...flow.ok, ok: false, error: 'busy' });
  expect(box.value).toBe(text);
  expect(send.disabled).toBe(false);
  expect(screen.getByRole('alert').textContent).toContain('The session is busy.');
});

test('disconnect clears all hand-off listeners and unlocks the composer before a new snapshot', async () => {
  const flow = handoffFixture();
  const { rerender } = render(<App />);
  handoffFromComposer();
  await flow.reply();
  fireEvent.click(screen.getByRole('tab', { name: /^Other ·/ }));
  vi.mocked(request).mockResolvedValueOnce({ ...flow.ok, requestId: 5 });
  await act(async () => { handoffFromComposer(); });
  expect(flow.listeners.size).toBe(3);
  const box = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
  fireEvent.change(box, { target: { value: 'Offline draft' } });
  expect(within(screen.getByRole('region', { name: 'Other' })).getByRole('status').textContent).toBe('Hand-off in progress…');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send' }).disabled).toBe(true);

  vi.mocked(useCore).mockReturnValue({
    ...flow.snapshot, connected: false, controlled: [flow.source, { ...flow.other, handoffPending: true }],
  });
  rerender(<App />);

  expect(flow.listeners.size).toBe(0);
  expect(box.value).toBe('Offline draft');
  expect(screen.queryByText('Hand-off in progress…')).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send' }).disabled).toBe(false);
  expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Model' }).disabled).toBe(false);
});

test.each(['ended', 'removed'] as const)('prunes a draft and failure when the source is %s', async lifecycle => {
  const flow = handoffFixture();
  const { rerender } = render(<App />);
  handoffFromComposer();
  await flow.reply();
  await flow.complete({ error: 'cli-not-found', detail: 'codex', targetSessionId: null });
  const message = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
  fireEvent.change(message(), { target: { value: 'An old draft' } });
  expect(screen.getByRole('button', { name: 'Open Settings' })).toBeTruthy();

  const controlled = lifecycle === 'ended'
    ? [{ ...flow.source, status: 'ended' as const, endedAt: 2 }, flow.other]
    : [flow.other];
  vi.mocked(useCore).mockReturnValue({
    ...flow.snapshot, controlled, snapshotEpoch: lifecycle === 'removed' ? 1 : flow.snapshot.snapshotEpoch,
  });
  rerender(<App />);
  expect(screen.queryByRole('region', { name: 'Source' })).toBeNull();

  vi.mocked(useCore).mockReturnValue({
    ...flow.snapshot, snapshotEpoch: lifecycle === 'removed' ? 1 : flow.snapshot.snapshotEpoch,
  });
  rerender(<App />);
  fireEvent.click(screen.getByRole('tab', { name: /^Source ·/ }));
  expect(message().value).toBe('');
  expect(screen.queryByRole('alert')).toBeNull();
});

test('ending the source clears its accepted hand-off without a completion', async () => {
  const flow = handoffFixture();
  const { rerender } = render(<App />);
  handoffFromComposer();
  await flow.reply();
  expect(flow.listeners.size).toBe(2);
  vi.mocked(request).mockResolvedValueOnce(flow.ok);
  fireEvent.click(screen.getByLabelText('Session menu'));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'End session' })); });
  expect(request).toHaveBeenLastCalledWith({ type: 'ctlEnd', sessionId: flow.source.id });
  vi.mocked(useCore).mockReturnValue({
    ...flow.snapshot, controlled: [{ ...flow.source, status: 'ended', endedAt: 2 }, flow.other],
  });
  rerender(<App />);
  expect(flow.listeners.size).toBe(1);

  vi.mocked(useCore).mockReturnValue(flow.snapshot);
  rerender(<App />);
  fireEvent.click(screen.getByRole('tab', { name: /^Source ·/ }));
  expect(screen.queryByText('Hand-off in progress…')).toBeNull();
  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: 'A new draft' } });
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send' }).disabled).toBe(false);
});

test('a lazy history resume confirms before resending, and a live refusal keeps the prompt', async () => {
  const flow = handoffFixture();
  render(<App />);
  const message = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
  fireEvent.change(message(), { target: { value: 'continue work' } });
  fireEvent.keyDown(message(), { key: 'Enter' });
  await flow.reply({ ...flow.ok, ok: false, error: 'confirm-required' });
  expect(request).toHaveBeenCalledOnce();
  const confirm = () => within(screen.getByRole('alertdialog', { name: 'Resume session?' }))
    .getByRole('button', { name: 'Resume anyway' });
  expect(confirm()).toBeTruthy();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(message().value).toBe('continue work');
  expect(request).toHaveBeenCalledOnce();

  vi.mocked(request).mockResolvedValueOnce({ ...flow.ok, ok: false, error: 'confirm-required' });
  fireEvent.keyDown(message(), { key: 'Enter' });
  await screen.findByRole('alertdialog');
  vi.mocked(request).mockResolvedValueOnce({ ...flow.ok, ok: false, error: 'busy', detail: 'running-elsewhere' });
  await act(async () => { fireEvent.click(confirm()); });
  expect(request).toHaveBeenLastCalledWith({ type: 'ctlSend', sessionId: flow.source.id, text: 'continue work', confirm: true });
  expect(message().value).toBe('continue work');
  expect(screen.getByRole('alert').textContent).toContain('This session is still running elsewhere.');
});

test.each(['switch chats', 'open settings'] as const)('a resume confirmation reply surfaces on its source after users %s', async navigation => {
  const flow = handoffFixture();
  render(<App />);
  const message = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
  fireEvent.change(message(), { target: { value: 'continue work' } });
  fireEvent.keyDown(message(), { key: 'Enter' });
  if (navigation === 'switch chats') fireEvent.click(screen.getByRole('tab', { name: /^Other / }));
  else fireEvent.keyDown(document, { key: ',' });
  await flow.reply({ ...flow.ok, ok: false, error: 'confirm-required' });
  expect(screen.queryByRole('alertdialog')).toBeNull();
  if (navigation === 'switch chats') {
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: /^Source / }));
  } else fireEvent.keyDown(document, { key: 'Escape' });
  expect(message().value).toBe('continue work');
  expect(screen.getByRole('alert').textContent).toMatch(/Confirm that .*session is no longer running/);
  expect(request).toHaveBeenCalledOnce();
});

test.each(['while away', 'after typing', 'after a new hand-off'] as const)('a send refused %s surfaces on the source and preserves newer draft changes', async arrival => {
  const flow = handoffFixture();
  render(<App />);
  const message = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
  const switchTo = (tab: RegExp) => fireEvent.click(screen.getByRole('tab', { name: tab }));
  fireEvent.change(message(), { target: { value: 'deploy now' } });
  fireEvent.keyDown(message(), { key: 'Enter' });
  expect(request).toHaveBeenLastCalledWith({ type: 'ctlSend', sessionId: flow.source.id, text: 'deploy now' });
  expect(message().value).toBe('');
  switchTo(/^Other ·/);
  if (arrival !== 'while away') {
    switchTo(/^Source ·/);
    if (arrival === 'after typing') {
      fireEvent.change(message(), { target: { value: 'new draft' } });
    } else {
      vi.mocked(request).mockResolvedValueOnce({ ...flow.ok, requestId: 5 });
      await act(async () => { handoffFromComposer(); });
      expect(message().value).toBe('');
      expect(within(screen.getByRole('region', { name: 'Source' })).getByRole('status').textContent).toBe('Hand-off in progress…');
    }
  }
  await flow.reply({ ...flow.ok, ok: false, error: 'busy' });
  if (arrival === 'while away') {
    expect(screen.queryByRole('alert')).toBeNull();
    switchTo(/^Source ·/);
  }
  expect(message().value).toBe({ 'while away': 'deploy now', 'after typing': 'new draft', 'after a new hand-off': '' }[arrival]);
  expect(screen.getByRole('alert').textContent).toBe('The session is busy. Try again in a moment.');
});

test('approvals work during capture and text typed during capture survives the target switch', async () => {
  const flow = handoffFixture();
  const { rerender } = render(<App />);
  handoffFromComposer();
  await flow.reply();
  const capturing = { ...controlledWith('c1', 'Source', [{ id: 'p1', createdAt: 1 }]), handoffPending: true };
  vi.mocked(useCore).mockReturnValue({ ...flow.snapshot, controlled: [capturing, flow.other, flow.target] });
  rerender(<App />);
  const draft = 'Follow up on the source';
  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: draft } });
  vi.mocked(request).mockResolvedValueOnce(flow.ok);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Allow' })); });
  expect(request).toHaveBeenLastCalledWith({ type: 'ctlApprove', sessionId: 'c1', approvalId: 'p1', answer: { decision: 'allow' } });
  vi.mocked(useCore).mockReturnValue({ ...flow.snapshot, controlled: [flow.source, flow.other, flow.target] });
  rerender(<App />);
  await flow.complete();
  expect(screen.getByRole('tab', { name: /^Hand-off target ·/, selected: true })).toBeTruthy();
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' }).value).toBe('');
  fireEvent.click(screen.getByRole('tab', { name: /^Source ·/ }));
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' }).value).toBe(draft);
});

test('pending badge counts approvals across sessions, is inert behind Settings and opens the oldest', () => {
  vi.mocked(useCore).mockReturnValue({
    ...initialDashState, settings, connected: true, workspaces: [firstWorkspace], controlled: [
      controlledWith('c1', 'Newer', [{ id: 'p2', createdAt: 50 }, { id: 'p3', createdAt: 60 }]),
      controlledWith('c2', 'Older', [{ id: 'p1', createdAt: 10 }]),
    ],
  });
  const view = render(<App />);
  const badge = screen.getByRole('button', { name: '3 pending approvals' });
  fireEvent.keyDown(document, { key: ',' });
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(badge.closest('.app')?.hasAttribute('inert')).toBe(true);
  expect(screen.queryByRole('button', { name: '3 pending approvals' })).toBeNull();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(view.container.querySelector('.app')?.hasAttribute('inert')).toBe(false);
  fireEvent.click(badge);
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

test('folder picker and bounded recent list use workspace commands', async () => {
  loadDashboardStyles();
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, settings, connected: true, workspaces: [firstWorkspace] });
  const recentFolders = Array.from({ length: 10 }, (_, index) => ({
    ...secondWorkspace, id: `recent-${index}`, name: `Recent folder ${index}`,
    path: `/work/${'long-folder-name/'.repeat(20)}${index}`, archived: true,
  }));
  const pickFolder = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(firstWorkspace.path);
  vi.stubGlobal('core', { pickFolder });
  vi.mocked(request)
    .mockResolvedValueOnce({ type: 'ctlReply', requestId: 1, ok: true, workspaceId: firstWorkspace.id })
    .mockResolvedValueOnce({ type: 'ctlReply', requestId: 2, ok: true, recentFolders })
    .mockResolvedValueOnce({ type: 'ctlReply', requestId: 3, ok: true, workspaceId: secondWorkspace.id });
  render(<App />);
  const add = screen.getByRole('button', { name: 'Add workspace' });
  await act(async () => { fireEvent.click(add); });
  expect(pickFolder).toHaveBeenCalledOnce();
  expect(request).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(add); });
  expect(request).toHaveBeenCalledWith({ type: 'ctlWorkspaceAdd', path: firstWorkspace.path });
  fireEvent.click(workspaceItem('Recent folders'));
  expect(request).toHaveBeenCalledWith({ type: 'ctlWorkspaceRecent' });
  const recent = await screen.findByRole('group', { name: 'Recent folders' });
  const recentStyle = getComputedStyle(recent);
  expect(verticalOverflow(recent)).toBe('auto');
  expect(recentStyle.maxHeight).not.toMatch(/^(?:none)?$/);
  expect(within(recent).getAllByRole('button')).toHaveLength(10);
  fireEvent.click(within(recent).getByRole('button', { name: /Recent folder 9/ }));
  expect(request).toHaveBeenCalledWith({ type: 'ctlWorkspaceAdd', path: recentFolders[9].path });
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
  fireEvent.click(workspaceItem(archive));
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
    fireEvent.click(workspaceItem('Rename workspace'));
    fireEvent.change(screen.getByLabelText('Workspace name'), { target: { value: 'Draft name' } });
  } else {
    fireEvent.click(workspaceItem('Archive workspace'));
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
  fireEvent.click(workspaceItem(action));
  expect(request).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('tab', { name: 'Second folder' }));
  expect(screen.getByRole('tab', { name: 'Second folder', selected: true })).toBeTruthy();
  await act(async () => { resolveReply({ ...reply }); });
  expect(screen.queryByRole(role, { name })).toBeNull();
});

test('the expanded Rename workspace button closes the form', () => {
  vi.mocked(useCore).mockReturnValue({ ...initialDashState, settings, connected: true, workspaces: [firstWorkspace] });
  render(<App />);
  const rename = workspaceItem('Rename workspace');
  fireEvent.click(rename);
  expect(rename.hasAttribute('aria-expanded')).toBe(false);
  fireEvent.change(screen.getByLabelText('Workspace name'), { target: { value: 'Draft name' } });
  fireEvent.click(rename);
  expect(screen.queryByRole('form', { name: 'Rename workspace' })).toBeNull();
});

test.each([true, false])('automatic hand-off follows the source only while visible (%s)', async visible => {
  const flow = handoffFixture();
  const { rerender } = render(<App />);
  const title = visible ? 'Source' : 'Other';
  fireEvent.click(screen.getByRole('tab', { name: new RegExp('^' + title + ' ·') }));

  // React can render the ended source before the completion message reaches this view.
  vi.mocked(useCore).mockReturnValue({
    ...flow.snapshot,
    controlled: [{ ...flow.source, endedAt: 1, status: 'ended', selfHandoffTargetSessionId: flow.target.id }, flow.other, flow.target],
  });
  rerender(<App />);
  await flow.complete({ requestId: -1 });
  expect(screen.getByRole('tab', { name: visible ? /^Hand-off target ·/ : /^Other ·/, selected: true })).toBeTruthy();
});

test.each(['ordinary end', 'cancelled hand-off'])('a later automatic hand-off stays in the background after %s', async reason => {
  const flow = handoffFixture();
  const { rerender } = render(<App />);
  fireEvent.click(screen.getByRole('tab', { name: /^Source ·/ }));
  if (reason === 'cancelled hand-off') {
    vi.mocked(useCore).mockReturnValue({ ...flow.snapshot, controlled: [{ ...flow.source, handoffPending: true }, flow.other] });
    rerender(<App />);
  }
  const ended = { ...flow.source, endedAt: 1, status: 'ended' } as const;
  vi.mocked(useCore).mockReturnValue({ ...flow.snapshot, controlled: [ended, flow.other] });
  rerender(<App />);
  expect(screen.getByRole('tab', { name: /^Other ·/, selected: true })).toBeTruthy();
  if (reason === 'cancelled hand-off') await flow.complete({ requestId: -1, targetSessionId: null, error: 'ended' });
  vi.mocked(useCore).mockReturnValue(flow.snapshot);
  rerender(<App />);
  vi.mocked(useCore).mockReturnValue({
    ...flow.snapshot, controlled: [{ ...ended, endedAt: 2, selfHandoffTargetSessionId: flow.target.id }, flow.other, flow.target],
  });
  rerender(<App />);
  await flow.complete({ requestId: -1 });
  expect(screen.getByRole('tab', { name: /^Other ·/, selected: true })).toBeTruthy();
});

test('the renderer store forwards automatic completions without accepting unclaimed manual completions', () => {
  let receive!: (message: ServerMsg) => void;
  const store = createCoreStore({
    send: vi.fn(),
    onMessage(callback) { receive = callback; return () => {}; },
    onConnection() { return () => {}; },
  });
  const unsubscribe = store.subscribe(() => {});
  const observed = vi.fn();
  const stop = store.onHandoffDone(observed);
  const snapshot = {
    type: 'snapshot', terminals: [], agents: [], sessions: [], limits: initialDashState.limits, daily: [],
    settings, providers: [], workspaces: [], controlled: [], agentRuns: [], layouts: [], currentLayout: null, currentLayoutCorrupt: false,
  } satisfies ServerMsg;
  receive(snapshot);
  const done: HandoffDoneMsg = { type: 'handoffDone', requestId: -1, sourceSessionId: 'src', targetSessionId: 'new', error: null };
  receive({ ...done, requestId: 17 });
  receive(done);
  expect(observed).toHaveBeenCalledExactlyOnceWith(done);
  stop();
  unsubscribe();
});

function withNotifyBridge() {
  const notify = vi.fn();
  const setTray = vi.fn();
  let click: ((id: string) => void) | undefined;
  const previous = window.core;
  window.core = { send: vi.fn(), onMessage: () => () => {}, onConnection: () => () => {}, pickFolder: async () => null,
    notify, setTray, onNotificationClick: cb => { click = cb; return () => { click = undefined; }; } };
  onTestFinished(() => { window.core = previous; });
  return { notify, setTray, click: (id: string) => click?.(id) };
}

test('new approval calls notify with translated text', () => {
  const bridge = withNotifyBridge();
  const base = { ...initialDashState, settings, connected: true, workspaces: [firstWorkspace] };
  vi.mocked(useCore).mockReturnValue({ ...base, controlled: [controlledWith('c2', 'Older', [{ id: 'p1', createdAt: 10 }])] });
  const view = render(<App />);
  expect(bridge.notify).not.toHaveBeenCalled();
  expect(bridge.setTray).toHaveBeenLastCalledWith({ pending: 1, tooltip: 'Agent Dashboard · 1 pending approval', showLabel: 'Show', quitLabel: 'Quit' });
  vi.mocked(useCore).mockReturnValue({ ...base, controlled: [controlledWith('c2', 'Older', [{ id: 'p1', createdAt: 10 }, { id: 'p2', createdAt: 20 }])] });
  view.rerender(<App />);
  expect(bridge.notify).toHaveBeenCalledExactlyOnceWith({ id: 'approval:p2', kind: 'approval', title: 'Approval needed', body: 'run p2' });
});

test('notification click opens the approval chat', () => {
  const bridge = withNotifyBridge();
  const base = { ...initialDashState, settings, connected: true, workspaces: [firstWorkspace] };
  vi.mocked(useCore).mockReturnValue({ ...base, controlled: [controlledWith('c1', 'Newer', [])] });
  const view = render(<App />);
  vi.mocked(useCore).mockReturnValue({ ...base, controlled: [controlledWith('c1', 'Newer', []), controlledWith('c2', 'Older', [{ id: 'p1', createdAt: 10 }])] });
  view.rerender(<App />);
  expect(bridge.notify).toHaveBeenCalledOnce();
  act(() => bridge.click('approval:p1'));
  expect(screen.getByRole('region', { name: 'Older' })).toBeTruthy();
  expect(screen.getByText('run p1')).toBeTruthy();
});

test('a notification click for a resolved approval opens the session without the approval', () => {
  const bridge = withNotifyBridge();
  const base = { ...initialDashState, settings, connected: true, workspaces: [firstWorkspace] };
  const sessions = (approvals: { id: string; createdAt: number }[]) => [controlledWith('c1', 'Newer', []), controlledWith('c2', 'Older', approvals)];
  vi.mocked(useCore).mockReturnValue({ ...base, controlled: sessions([]) });
  const view = render(<App />);
  vi.mocked(useCore).mockReturnValue({ ...base, controlled: sessions([{ id: 'p1', createdAt: 10 }]) });
  view.rerender(<App />);
  vi.mocked(useCore).mockReturnValue({ ...base, controlled: sessions([]) });
  view.rerender(<App />);
  act(() => bridge.click('approval:p1'));
  expect(screen.getByRole('region', { name: 'Older' })).toBeTruthy();
  expect(screen.queryByText('run p1')).toBeNull();
});

test('a notification click for an ended session or a missing agent does nothing', () => {
  const bridge = withNotifyBridge();
  const base = { ...initialDashState, settings, connected: true, workspaces: [firstWorkspace] };
  vi.mocked(useCore).mockReturnValue({ ...base, controlled: [controlledWith('c1', 'Newer', [])] });
  const view = render(<App />);
  vi.mocked(useCore).mockReturnValue({ ...base, controlled: [controlledWith('c1', 'Newer', []), controlledWith('c2', 'Older', [{ id: 'p1', createdAt: 10 }])] });
  view.rerender(<App />);
  vi.mocked(useCore).mockReturnValue({ ...base, controlled: [controlledWith('c1', 'Newer', [])] });
  view.rerender(<App />);
  act(() => bridge.click('approval:p1'));
  expect(screen.queryByRole('region', { name: 'Older' })).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
});
