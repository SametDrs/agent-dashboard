import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Workspace, WorkspaceHistoryEntry } from '@shared/types';
import { App } from '../App';
import { initialDashState, onHandoffDone, request, useCore } from '../coreStore';
import type { CtlReply } from '../coreStore';
import { LanguageContext } from '../i18n';
import { stubDockSize } from '../layout/testDock';
import { controlledSession } from './testSession';
import { WorkspaceHistory } from './WorkspaceHistory';

vi.mock('../coreStore', async importOriginal => ({
  ...await importOriginal<typeof import('../coreStore')>(),
  request: vi.fn(),
  useCore: vi.fn(),
  onHandoffDone: vi.fn(),
}));

const workspace: Workspace = { id: 'w1', name: 'First workspace', path: '/work/first', createdAt: 1, lastUsedAt: 1, archived: false };
const entry: WorkspaceHistoryEntry = {
  sessionId: 'c1', provider: 'codex', title: 'New result', firstUserText: 'First message preview',
  endedAt: Date.UTC(2026, 11, 2, 12), canResume: true,
};
const props = { workspace, connected: true, onClose: () => {}, onResumed: () => {} };
const ok = { type: 'ctlReply', requestId: 1, ok: true } satisfies CtlReply;
const history = (row: WorkspaceHistoryEntry = entry): CtlReply => ({ ...ok, workspaceId: workspace.id, history: [row] });

function deferReply() {
  let resolve!: (reply: CtlReply) => void;
  vi.mocked(request).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  return (reply: CtlReply) => act(async () => { resolve(reply); });
}

function searchDelay(ms = 500) {
  return act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

function resumeButton() {
  return screen.getByRole<HTMLButtonElement>('button', { name: 'Resume' });
}

test.each([
  ['en', 'This child session cannot be resumed because its worktree was merged or discarded.'],
  ['tr', 'Çalışma ağacı birleştirildiği veya atıldığı için bu alt oturum sürdürülemez.'],
] as const)('shows the worktree resolution reason in %s', async (language, reason) => {
  vi.mocked(request).mockResolvedValueOnce(history({ ...entry, canResume: false, resumeUnavailableReason: 'worktree-resolved' }));
  render(<LanguageContext.Provider value={language}><WorkspaceHistory {...props} /></LanguageContext.Provider>);
  await searchDelay();
  expect(screen.getByText(reason)).toBeTruthy();
});

beforeEach(() => { vi.useFakeTimers(); stubDockSize(); });

function workspaceItem(name: string) {
  const button = document.querySelector<HTMLButtonElement>('[aria-controls="workspace-menu"]')!;
  if (button.getAttribute('aria-expanded') !== 'true') fireEvent.click(button);
  return screen.getByRole('menuitem', { name });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.mocked(request).mockReset();
  vi.mocked(useCore).mockReset();
  vi.mocked(onHandoffDone).mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('history drops a late reply from an older search', async () => {
  const old = deferReply();
  vi.mocked(request).mockResolvedValueOnce(history());
  render(<WorkspaceHistory {...props} />);
  await searchDelay();
  expect(request).toHaveBeenCalledWith({ type: 'ctlWorkspaceHistory', workspaceId: workspace.id, query: '' });

  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'new' } });
  expect(request).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('status').textContent).toMatch(/Loading/);
  await searchDelay();
  expect(request).toHaveBeenLastCalledWith({ type: 'ctlWorkspaceHistory', workspaceId: workspace.id, query: 'new' });
  expect(screen.getByText('New result')).toBeTruthy();
  expect(screen.getByText('Codex')).toBeTruthy();
  expect(screen.getByText('First message preview')).toBeTruthy();
  expect(screen.getByText(/2026/).getAttribute('datetime')).toBe(new Date(entry.endedAt).toISOString());

  await old(history({ ...entry, title: 'Old result' }));
  expect(screen.queryByText('Old result')).toBeNull();
  expect(screen.getByText('New result')).toBeTruthy();
});

test('resume navigates only after success', async () => {
  vi.mocked(request).mockResolvedValueOnce(history());
  const finish = deferReply();
  const onResumed = vi.fn();
  render(<WorkspaceHistory {...props} onResumed={onResumed} />);
  await searchDelay();

  const button = resumeButton();
  fireEvent.click(button);
  expect(request).toHaveBeenLastCalledWith({ type: 'ctlHistoryResume', workspaceId: workspace.id, sessionId: entry.sessionId });
  expect(button.disabled).toBe(true);
  fireEvent.click(button);
  expect(request).toHaveBeenCalledTimes(2);
  expect(onResumed).not.toHaveBeenCalled();

  await finish({ ...ok, sessionId: 'reopened' });
  expect(onResumed).toHaveBeenCalledWith('reopened');
  expect(resumeButton().disabled).toBe(false);
});

test('resume failure stays in history and allows retry', async () => {
  vi.mocked(request).mockResolvedValueOnce(history()).mockResolvedValueOnce({ ...ok, ok: false, error: 'busy' })
    .mockResolvedValueOnce({ ...ok, sessionId: entry.sessionId });
  const onResumed = vi.fn();
  render(<WorkspaceHistory {...props} onResumed={onResumed} />);
  await searchDelay();
  await act(async () => { fireEvent.click(resumeButton()); });

  expect(onResumed).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toBe('Could not resume “New result”.');
  expect(resumeButton().disabled).toBe(false);
  await act(async () => { fireEvent.click(resumeButton()); });
  expect(request).toHaveBeenCalledTimes(3);
  expect(onResumed).toHaveBeenCalledWith(entry.sessionId);
  expect(screen.queryByRole('alert')).toBeNull();
});

test('a pending resume cannot navigate after a disconnect', async () => {
  vi.mocked(request).mockResolvedValueOnce(history());
  const finish = deferReply();
  const onResumed = vi.fn();
  const { rerender } = render(<WorkspaceHistory {...props} onResumed={onResumed} />);
  await searchDelay();
  fireEvent.click(resumeButton());
  rerender(<WorkspaceHistory {...props} onResumed={onResumed} connected={false} />);
  expect(screen.getByRole('alert').textContent).toMatch(/not connected/i);
  rerender(<WorkspaceHistory {...props} onResumed={onResumed} />);

  await finish({ ...ok, sessionId: entry.sessionId });
  expect(onResumed).not.toHaveBeenCalled();
});

test('non-resumable history row cannot issue a command', async () => {
  vi.mocked(request).mockResolvedValueOnce(history({ ...entry, canResume: false }));
  render(<WorkspaceHistory {...props} />);
  await searchDelay();

  expect(resumeButton().disabled).toBe(true);
  expect(screen.getByRole('button', { name: 'Resume', description: 'New result This session cannot be resumed.' })).toBe(resumeButton());
  fireEvent.click(resumeButton());
  expect(request).toHaveBeenCalledTimes(1);
});

test('opens history for the captured workspace and selects the resumed session when published', async () => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
  const ended = controlledSession({ id: entry.sessionId, title: entry.title, workspaceId: workspace.id, endedAt: entry.endedAt });
  const other = { ...workspace, id: 'w2', name: 'Second workspace', path: '/work/second' };
  const snapshot = { ...initialDashState, connected: true, snapshotEpoch: 1, workspaces: [workspace, other], controlled: [ended] };
  vi.mocked(useCore).mockReturnValue(snapshot);
  vi.mocked(request).mockResolvedValueOnce(history()).mockResolvedValueOnce({ ...ok, sessionId: entry.sessionId });
  const { rerender } = render(<App />);
  const otherTab = screen.getByRole('tab', { name: other.name });
  fireEvent.click(workspaceItem('History'));
  expect(screen.getByRole('dialog', { name: /First workspace/ })).toBeTruthy();
  fireEvent.click(otherTab);
  await searchDelay();
  expect(request).toHaveBeenCalledWith({ type: 'ctlWorkspaceHistory', workspaceId: workspace.id, query: '' });

  await act(async () => { fireEvent.click(resumeButton()); });
  expect(request).toHaveBeenLastCalledWith({ type: 'ctlHistoryResume', workspaceId: workspace.id, sessionId: entry.sessionId });
  expect(screen.queryByRole('dialog')).toBeNull();
  vi.mocked(useCore).mockReturnValue({ ...snapshot, controlled: [{ ...ended, status: 'idle', endedAt: null }] });
  rerender(<App />);
  expect(screen.getByRole('tab', { name: workspace.name }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByRole('tab', { name: /New result/ }).getAttribute('aria-selected')).toBe('true');
});

test('debounces consecutive queries and updates one mounted status at the 200 ms boundary', async () => {
  vi.mocked(request).mockResolvedValueOnce(history()).mockResolvedValueOnce({ ...ok, history: [] });
  render(<WorkspaceHistory {...props} />);
  const status = screen.getByRole('status');
  const search = screen.getByRole('searchbox');
  expect(status.textContent).toBe('Loading history…');
  fireEvent.change(search, { target: { value: 'm' } });
  await searchDelay(100);
  fireEvent.change(search, { target: { value: 'mi' } });
  await searchDelay(100);
  fireEvent.change(search, { target: { value: 'migration' } });
  await searchDelay(199);
  expect(request).not.toHaveBeenCalled();
  await searchDelay(1);
  expect(request).toHaveBeenCalledExactlyOnceWith({ type: 'ctlWorkspaceHistory', workspaceId: workspace.id, query: 'migration' });
  expect(screen.getByRole('status')).toBe(status);
  expect(status.textContent).toBe('1 session found.');
  fireEvent.change(search, { target: { value: 'none' } });
  await searchDelay(200);
  expect(screen.getByRole('status')).toBe(status);
  expect(status.textContent).toBe('No sessions found.');
  expect(screen.queryByRole('list')).toBeNull();
});

test('locks every row until the resume settles even after changing the query', async () => {
  const second = { ...entry, sessionId: 'c2', title: 'Billing result' };
  vi.mocked(request).mockResolvedValueOnce({ ...ok, history: [entry, second] });
  const finish = deferReply();
  vi.mocked(request).mockResolvedValueOnce(history(second));
  const onResumed = vi.fn();
  render(<WorkspaceHistory {...props} onResumed={onResumed} />);
  await searchDelay();
  const firstButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Resume', description: entry.title });
  const secondButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Resume', description: second.title });
  fireEvent.click(firstButton);
  expect(firstButton.textContent).toBe('Resuming…');
  expect(firstButton.getAttribute('aria-busy')).toBe('true');
  expect(firstButton.disabled).toBe(true);
  expect(secondButton.disabled).toBe(true);
  fireEvent.click(secondButton);
  expect(request).toHaveBeenCalledTimes(2);

  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'billing' } });
  await searchDelay();
  expect(resumeButton().disabled).toBe(true);
  await finish({ ...ok, sessionId: entry.sessionId });
  expect(onResumed).not.toHaveBeenCalled();
  expect(resumeButton().disabled).toBe(false);
});

test('clears a resume error on query changes and suppresses a late failure', async () => {
  vi.mocked(request).mockResolvedValueOnce(history()).mockResolvedValueOnce({ ...ok, ok: false, error: 'unsupported' });
  const onResumed = vi.fn();
  render(<WorkspaceHistory {...props} onResumed={onResumed} />);
  await searchDelay();
  await act(async () => { fireEvent.click(resumeButton()); });
  expect(screen.getByRole('alert').textContent).toBe('“New result” cannot be resumed.');
  const search = screen.getByRole('searchbox');
  vi.mocked(request).mockResolvedValueOnce(history());
  fireEvent.change(search, { target: { value: 'new' } });
  expect(screen.queryByRole('alert')).toBeNull();
  await searchDelay();

  const finish = deferReply();
  vi.mocked(request).mockResolvedValueOnce({ ...ok, ok: false, error: 'busy' });
  fireEvent.click(resumeButton());
  fireEvent.change(search, { target: { value: 'billing' } });
  await searchDelay();
  await finish({ ...ok, ok: false, error: 'unsupported' });
  expect(screen.getAllByRole('alert').map(alert => alert.textContent)).toEqual(['Could not load workspace history. Try again.']);
});

test.each(['timeout', 'disconnected'])('shows search and resume %s errors and permits another search', async reason => {
  const message = reason === 'timeout' ? /No answer from the core/ : /The core is not connected/;
  vi.mocked(request).mockRejectedValueOnce(new Error(reason)).mockResolvedValueOnce(history()).mockRejectedValueOnce(new Error(reason));
  render(<WorkspaceHistory {...props} />);
  await searchDelay();
  expect(screen.getByRole('alert').textContent).toMatch(message);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'new' } });
  await searchDelay();
  expect(screen.queryByRole('alert')).toBeNull();
  await act(async () => { fireEvent.click(resumeButton()); });
  expect(screen.getByRole('alert').textContent).toMatch(message);
  expect(resumeButton().disabled).toBe(false);
});

test('treats a successful resume reply without a session id as a failure', async () => {
  vi.mocked(request).mockResolvedValueOnce(history()).mockResolvedValueOnce(ok);
  const onResumed = vi.fn();
  render(<WorkspaceHistory {...props} onResumed={onResumed} />);
  await searchDelay();
  await act(async () => { fireEvent.click(resumeButton()); });
  expect(screen.getByRole('alert').textContent).toBe('Could not resume “New result”.');
  expect(resumeButton().disabled).toBe(false);
  expect(onResumed).not.toHaveBeenCalled();
});

test.each(['search', 'resume'])('ignores a pending %s reply after unmount', async pending => {
  if (pending === 'resume') vi.mocked(request).mockResolvedValueOnce(history());
  const finish = deferReply();
  const onResumed = vi.fn();
  const { unmount } = render(<WorkspaceHistory {...props} onResumed={onResumed} />);
  await searchDelay();
  if (pending === 'resume') fireEvent.click(resumeButton());
  unmount();
  vi.mocked(request).mockResolvedValueOnce({ ...ok, history: [] });
  render(<WorkspaceHistory {...props} onResumed={onResumed} />);
  await searchDelay();
  await finish({ ...history(), sessionId: entry.sessionId });
  expect(onResumed).not.toHaveBeenCalled();
  expect(screen.getByRole('status').textContent).toBe('No sessions found.');
  expect(screen.queryByText(entry.title)).toBeNull();
});

test('translates pending and displayed errors without refreshing history and formats Turkish dates', async () => {
  const untitled = { ...entry, title: '', firstUserText: null };
  const finishSearch = deferReply();
  const finishResume = deferReply();
  const { rerender } = render(<LanguageContext.Provider value="en"><WorkspaceHistory {...props} /></LanguageContext.Provider>);
  await searchDelay();
  rerender(<LanguageContext.Provider value="tr"><WorkspaceHistory {...props} /></LanguageContext.Provider>);
  await searchDelay();
  expect(request).toHaveBeenCalledTimes(1);
  await finishSearch(history(untitled));
  expect(screen.getByRole('dialog', { name: `${workspace.name} geçmişi` })).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Adsız oturum' })).toBeTruthy();
  const formattedDate = new Intl.DateTimeFormat('tr-TR', { dateStyle: 'medium', timeStyle: 'short' }).format(entry.endedAt);
  expect(screen.getByText(formattedDate).tagName).toBe('TIME');
  expect(screen.queryByText(entry.firstUserText!)).toBeNull();
  const resume = screen.getByRole('button', { name: 'Devam et', description: 'Adsız oturum' });
  fireEvent.click(resume);
  expect(resume.textContent).toBe('Devam ediliyor…');
  rerender(<LanguageContext.Provider value="en"><WorkspaceHistory {...props} /></LanguageContext.Provider>);
  await finishResume({ ...ok, ok: false, error: 'unsupported' });
  expect(screen.getByRole('alert').textContent).toBe('“Untitled session” cannot be resumed.');
  rerender(<LanguageContext.Provider value="tr"><WorkspaceHistory {...props} /></LanguageContext.Provider>);
  expect(screen.getByRole('alert').textContent).toBe('“Adsız oturum” sürdürülemez.');
  expect(request).toHaveBeenCalledTimes(2);
});

test('keeps a workspace history failure localized after a language change', async () => {
  vi.mocked(request).mockResolvedValueOnce({ ...ok, ok: false, error: 'busy' });
  const { rerender } = render(<LanguageContext.Provider value="en"><WorkspaceHistory {...props} /></LanguageContext.Provider>);
  await searchDelay();
  expect(screen.getByRole('alert').textContent).toBe('Could not load workspace history. Try again.');
  rerender(<LanguageContext.Provider value="tr"><WorkspaceHistory {...props} /></LanguageContext.Provider>);
  expect(screen.getByRole('alert').textContent).toBe('Çalışma alanı geçmişi yüklenemedi. Tekrar deneyin.');
  await searchDelay();
  expect(request).toHaveBeenCalledTimes(1);
});

test.each([NaN, Infinity, 9e15])('renders a fallback for invalid end date %s', async endedAt => {
  vi.mocked(request).mockResolvedValueOnce(history({ ...entry, endedAt }));
  render(<WorkspaceHistory {...props} />);
  await searchDelay();
  expect(screen.getByText('End time unavailable')).toBeTruthy();
  expect(document.querySelector('time')).toBeNull();
});

test('focuses the close button when history opens disconnected', () => {
  render(<WorkspaceHistory {...props} connected={false} />);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));
  expect(screen.getByRole<HTMLInputElement>('searchbox').disabled).toBe(true);
});

const appSnapshot = { ...initialDashState, connected: true, snapshotEpoch: 1, workspaces: [workspace] };
const openSession = controlledSession({ id: 'open', title: 'Open session', workspaceId: workspace.id });
const endedSession = controlledSession({ id: entry.sessionId, title: entry.title, workspaceId: workspace.id, endedAt: entry.endedAt });
const reopenedSession = { ...endedSession, status: 'idle' as const, endedAt: null };

function openHistory() {
  const opener = document.querySelector<HTMLButtonElement>('[aria-controls="workspace-menu"]')!;
  fireEvent.click(workspaceItem('History'));
  return opener;
}

const externalHistory = {
  ...entry, sessionId: 'codex:history-1', targetId: 'codex:history-1', source: 'external', liveness: 'uncertain',
} satisfies WorkspaceHistoryEntry;
const historyTarget = controlledSession({ id: 'handoff-target', title: 'Converted history', workspaceId: workspace.id });
const externalHistorySnapshot = {
  ...appSnapshot, providers: [{ provider: 'codex' as const, available: true, efforts: [], capabilities: historyTarget.capabilities }],
};
const stoppedHistory = { ...externalHistory, liveness: 'stopped' as const };

test.each(['controlled', 'external'] as const)('history blocks a second %s resume and completes the first after confirmation', async second => {
  const other = second === 'controlled' ? entry : {
    ...externalHistory, sessionId: 'codex:other', targetId: 'codex:other', title: 'Other external session',
  };
  vi.mocked(useCore).mockReturnValue(externalHistorySnapshot);
  vi.mocked(request).mockResolvedValueOnce({ ...ok, history: [{ ...stoppedHistory, title: 'Stopped session' }, other] });
  const finish = deferReply();
  vi.mocked(request).mockResolvedValueOnce({ ...ok, sessionId: historyTarget.id });
  const { rerender } = render(<App />);
  openHistory();
  await searchDelay();
  const firstResume = screen.getByRole('button', { name: 'Resume in app', description: 'Stopped session' });
  const otherResume = second === 'controlled' ? resumeButton() : screen.getByRole<HTMLButtonElement>(
    'button', { name: 'Resume in app', description: other.title },
  );
  act(() => {
    fireEvent.click(firstResume);
    fireEvent.click(otherResume);
  });
  expect(otherResume.disabled).toBe(true);
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenLastCalledWith({ type: 'ctlExternalResume', targetId: stoppedHistory.targetId });

  await finish({ ...ok, ok: false, error: 'confirm-required' });
  const confirm = within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Resume anyway' });
  await act(async () => { fireEvent.click(confirm); });
  expect(request).toHaveBeenCalledTimes(3);
  expect(request).toHaveBeenLastCalledWith({ type: 'ctlExternalResume', targetId: stoppedHistory.targetId, confirm: true });
  expect(screen.queryByRole('dialog')).toBeNull();
  vi.mocked(useCore).mockReturnValue({ ...externalHistorySnapshot, controlled: [historyTarget] });
  rerender(<App />);
  expect(screen.getByRole('tab', { name: /Converted history/, selected: true })).toBeTruthy();
});

test.each(['Resume in app', 'Hand off to Codex'])('history keeps keyboard focus in the dialog during %s', async action => {
  vi.mocked(useCore).mockReturnValue(externalHistorySnapshot);
  vi.mocked(request).mockResolvedValueOnce(history(stoppedHistory));
  const finish = deferReply();
  render(<App />);
  openHistory();
  await searchDelay();
  const button = screen.getByRole<HTMLButtonElement>('button', { name: action });
  const search = screen.getByRole('searchbox');
  button.focus();
  fireEvent.click(button);
  expect(button.disabled).toBe(true);
  expect(document.activeElement).toBe(search);

  if (action === 'Resume in app') {
    await finish({ ...ok, ok: false, error: 'confirm-required' });
    const cancel = within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' });
    expect(document.activeElement).toBe(cancel);
    fireEvent.keyDown(cancel, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(document.activeElement).toBe(search);
  } else {
    await finish({ ...ok, ok: false, error: 'busy' });
    expect(document.activeElement).toBe(search);
  }
});

test.each(['search', 'close', 'late reply'] as const)('history clears external failures after %s', async exit => {
  vi.mocked(useCore).mockReturnValue({
    ...externalHistorySnapshot,
    sessions: [{
      id: stoppedHistory.targetId, provider: 'codex', liveness: 'stopped', model: null, project: 'History',
      workspace: workspace.path, cwd: workspace.path, startedAt: 1, active: false, endedAt: 2,
      contextPct: null, tokens: null, agentIds: [],
    }],
  });
  vi.mocked(request).mockResolvedValueOnce(history(stoppedHistory));
  const finish = deferReply();
  vi.mocked(request).mockResolvedValueOnce(history(stoppedHistory));
  render(<App />);
  openHistory();
  await searchDelay();
  fireEvent.click(screen.getByRole('button', { name: 'Resume in app' }));

  if (exit === 'late reply') fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  await finish({ ...ok, ok: false, error: 'busy' });
  if (exit !== 'late reply') {
    expect(screen.getByRole('alert').textContent).toMatch(/busy/i);
    if (exit === 'search') fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'new' } });
    else fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  }
  if (exit !== 'search') openHistory();
  await searchDelay();
  expect(screen.getByRole('button', { name: 'Resume in app' })).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});

test('external hand-off in history issues ctlExternalHandoff and selects the target on handoffDone', async () => {
  vi.mocked(useCore).mockReturnValue(externalHistorySnapshot);
  vi.mocked(request).mockResolvedValueOnce(history(externalHistory)).mockResolvedValueOnce({ ...ok, requestId: 2 });
  let complete!: Parameters<typeof onHandoffDone>[0];
  vi.mocked(onHandoffDone).mockImplementation(listener => { complete = listener; return () => {}; });
  const { rerender } = render(<App />);
  openHistory();
  await searchDelay();
  expect(screen.getByText('External')).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Hand off to Codex' })); });
  expect(request).toHaveBeenLastCalledWith({ type: 'ctlExternalHandoff', targetId: externalHistory.targetId, provider: 'codex' });
  vi.mocked(useCore).mockReturnValue({ ...externalHistorySnapshot, controlled: [historyTarget] });
  rerender(<App />);
  await act(async () => { complete({
    type: 'handoffDone', requestId: 2, sourceSessionId: externalHistory.targetId, targetSessionId: historyTarget.id, error: null,
  }); });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByRole('tab', { name: /Converted history/, selected: true })).toBeTruthy();
});

test('changing history search prevents a pending external resume from reopening confirmation', async () => {
  vi.mocked(useCore).mockReturnValue(externalHistorySnapshot);
  vi.mocked(request).mockResolvedValueOnce(history({ ...externalHistory, liveness: 'stopped' }));
  const finish = deferReply();
  vi.mocked(request).mockResolvedValueOnce({ ...ok, history: [] });
  render(<App />);
  openHistory();
  await searchDelay();
  fireEvent.click(screen.getByRole('button', { name: 'Resume in app' }));
  expect(request).toHaveBeenLastCalledWith({ type: 'ctlExternalResume', targetId: externalHistory.targetId });
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'different' } });
  await searchDelay();
  await finish({ ...ok, ok: false, error: 'confirm-required' });
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(screen.getByRole('dialog')).toBeTruthy();
});

test.each(['close button', 'backdrop', 'Escape'])('closes history via %s and restores focus', async method => {
  vi.mocked(useCore).mockReturnValue(appSnapshot);
  vi.mocked(request).mockResolvedValueOnce(history());
  render(<App />);
  const opener = openHistory();
  const dialog = screen.getByRole('dialog');
  const search = within(dialog).getByRole('searchbox');
  expect(document.activeElement).toBe(search);
  expect(opener.closest('[inert]')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Workspace' })).toBeNull();
  await searchDelay();
  const close = within(dialog).getByRole('button', { name: 'Close' });
  const resume = resumeButton();
  close.focus();
  fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
  expect(document.activeElement).toBe(resume);
  fireEvent.keyDown(resume, { key: 'Tab' });
  expect(document.activeElement).toBe(close);
  if (method === 'close button') fireEvent.click(close);
  else if (method === 'backdrop') fireEvent.click(dialog.parentElement!);
  else fireEvent.keyDown(close, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(opener.closest('[inert]')).toBeNull();
  expect(document.activeElement).toBe(opener);
});

test('restores focus to the workspace area when disconnect disables the History opener', () => {
  vi.mocked(useCore).mockReturnValue(appSnapshot);
  const { rerender } = render(<App />);
  const opener = openHistory();
  vi.mocked(useCore).mockReturnValue({ ...appSnapshot, connected: false });
  rerender(<App />);
  expect(opener.disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(document.activeElement).toBe(screen.getByRole('main'));
});

test('a different workspace starts with an empty query and drops the previous search', async () => {
  const other = { ...workspace, id: 'w2', name: 'Second workspace' };
  const finishSearch = deferReply();
  vi.mocked(request).mockResolvedValueOnce({ ...ok, history: [] });
  const { rerender } = render(<WorkspaceHistory {...props} />);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'migration' } });
  await searchDelay();
  rerender(<WorkspaceHistory {...props} workspace={other} />);
  const search = screen.getByRole<HTMLInputElement>('searchbox');
  expect(search.value).toBe('');
  expect(document.activeElement).toBe(search);
  await searchDelay();
  expect(request).toHaveBeenLastCalledWith({ type: 'ctlWorkspaceHistory', workspaceId: other.id, query: '' });
  await finishSearch(history());
  expect(screen.queryByText(entry.title)).toBeNull();
});

test('Escape cancels IME composition and clears a non-empty search before closing', () => {
  vi.mocked(useCore).mockReturnValue(appSnapshot);
  render(<App />);
  openHistory();
  const search = screen.getByRole<HTMLInputElement>('searchbox');
  fireEvent.change(search, { target: { value: 'migration' } });
  fireEvent.keyDown(search, { key: 'Escape', isComposing: true });
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(search.value).toBe('migration');
  fireEvent.keyDown(search, { key: 'Escape' });
  expect(search.value).toBe('');
  expect(screen.getByRole('dialog')).toBeTruthy();
  fireEvent.keyDown(search, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('reconnect keeps the query, ignores the old epoch reply and refreshes the workspace title', async () => {
  vi.mocked(useCore).mockReturnValue(appSnapshot);
  const finishSearch = deferReply();
  vi.mocked(request).mockResolvedValueOnce(history());
  const { rerender } = render(<App />);
  openHistory();
  const search = screen.getByRole<HTMLInputElement>('searchbox');
  fireEvent.change(search, { target: { value: 'migration' } });
  await searchDelay();
  vi.mocked(useCore).mockReturnValue({ ...appSnapshot, connected: false });
  rerender(<App />);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));
  vi.mocked(useCore).mockReturnValue({ ...appSnapshot, snapshotEpoch: 2, workspaces: [{ ...workspace, name: 'Renamed workspace' }] });
  rerender(<App />);
  expect(screen.getByRole('dialog', { name: 'Renamed workspace history' })).toBeTruthy();
  expect(screen.getByRole('searchbox')).toBe(search);
  expect(search.value).toBe('migration');
  await searchDelay();
  expect(request).toHaveBeenLastCalledWith({ type: 'ctlWorkspaceHistory', workspaceId: workspace.id, query: 'migration' });
  await finishSearch(history({ ...entry, title: 'Old epoch result' }));
  expect(screen.queryByText('Old epoch result')).toBeNull();
  expect(screen.getByText(entry.title)).toBeTruthy();
});

test('a snapshot change invalidates a pending resume even without a disconnected render', async () => {
  vi.mocked(useCore).mockReturnValue(appSnapshot);
  vi.mocked(request).mockResolvedValueOnce(history());
  const finishResume = deferReply();
  const { rerender } = render(<App />);
  openHistory();
  await searchDelay();
  fireEvent.click(resumeButton());
  vi.mocked(useCore).mockReturnValue({ ...appSnapshot, snapshotEpoch: 2 });
  rerender(<App />);
  await finishResume({ ...ok, sessionId: entry.sessionId });
  expect(screen.getByRole('dialog')).toBeTruthy();
});

test('resumes into chat from the reader', async () => {
  const snapshot = { ...appSnapshot, controlled: [openSession, endedSession] };
  vi.mocked(useCore).mockReturnValue(snapshot);
  vi.mocked(request).mockResolvedValueOnce(history()).mockResolvedValueOnce({ ...ok, sessionId: entry.sessionId });
  const { rerender } = render(<App />);
  fireEvent.click(screen.getByRole('button', { name: /All sessions/ }));
  expect(screen.queryByRole('region', { name: openSession.title })).toBeNull();
  openHistory();
  await searchDelay();
  await act(async () => { fireEvent.click(resumeButton()); });
  vi.mocked(useCore).mockReturnValue({ ...snapshot, controlled: [openSession, reopenedSession] });
  rerender(<App />);
  expect(screen.getByRole('region', { name: entry.title })).toBeTruthy();
  expect(screen.getByRole('tab', { name: /New result/, selected: true })).toBeTruthy();
});

test.each(['missing from snapshot', 'ended before reply', 'publication overdue'])('forgets a resumed session when %s', async state => {
  const snapshot = { ...appSnapshot, controlled: [openSession, endedSession] };
  vi.mocked(useCore).mockReturnValue(snapshot);
  vi.mocked(request).mockResolvedValueOnce(history());
  const finishResume = deferReply();
  const { rerender } = render(<App />);
  openHistory();
  await searchDelay();
  fireEvent.click(resumeButton());
  if (state === 'ended before reply') {
    vi.mocked(useCore).mockReturnValue({ ...snapshot, controlled: [openSession, { ...endedSession, endedAt: entry.endedAt + 1 }] });
    rerender(<App />);
  }
  await finishResume({ ...ok, sessionId: entry.sessionId });
  expect(screen.queryByRole('dialog')).toBeNull();
  const snapshotEpoch = state === 'missing from snapshot' ? 2 : snapshot.snapshotEpoch;
  if (state === 'missing from snapshot') {
    vi.mocked(useCore).mockReturnValue({ ...snapshot, snapshotEpoch, controlled: [openSession] });
    rerender(<App />);
  }
  if (state === 'publication overdue') await searchDelay(5000);
  vi.mocked(useCore).mockReturnValue({ ...snapshot, snapshotEpoch, controlled: [openSession, reopenedSession] });
  rerender(<App />);
  expect(screen.getByRole('tab', { name: /Open session/, selected: true })).toBeTruthy();
});

test('WorkspaceBar hides History without a workspace and disables it while disconnected or busy', async () => {
  vi.mocked(useCore).mockReturnValue({ ...appSnapshot, workspaces: [{ ...workspace, archived: true }] });
  const { rerender } = render(<App />);
  workspaceItem('Recent folders');
  expect(screen.queryByRole('menuitem', { name: 'History' })).toBeNull();
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

  vi.mocked(useCore).mockReturnValue({ ...appSnapshot, connected: false });
  rerender(<App />);
  const historyButton = screen.getByRole<HTMLButtonElement>('menuitem', { name: 'History', hidden: true });
  expect(historyButton.disabled).toBe(true);
  vi.mocked(useCore).mockReturnValue(appSnapshot);
  rerender(<App />);
  expect(historyButton.disabled).toBe(false);
  const finish = deferReply();
  fireEvent.click(workspaceItem('Recent folders'));
  expect(historyButton.disabled).toBe(true);
  await finish({ ...ok, recentFolders: [] });
  expect(historyButton.disabled).toBe(false);
});
