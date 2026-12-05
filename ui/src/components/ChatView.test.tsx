import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { ChatItem } from '@shared/types';
import { request, send } from '../coreStore';
import { LanguageContext } from '../i18n';
import { ChatView } from './ChatView';
import { controlledSession } from './testSession';

const state = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock('../coreStore', () => ({
  send: vi.fn(),
  request: vi.fn(async () => ({ type: 'ctlReply', requestId: 1, ok: true })),
  useCore: () => state.value,
}));

const at = { ts: 1 };
function setChat(items: ChatItem[], extra: { hasMore?: boolean; delta?: string } = {}, connected = true) {
  state.value = {
    connected, controlled: [controlledSession()], providers: [],
    chat: { c1: { items, hasMore: false, delta: '', ...extra } },
  };
}

afterEach(() => { cleanup(); vi.clearAllMocks(); });

test('renders items as text, not HTML', () => {
  const evil = '<img src=x onerror=alert(1)>';
  setChat([{ seq: 1, ...at, kind: 'user', text: evil }, { seq: 2, ...at, kind: 'assistant', text: evil }]);
  const { container } = render(<ChatView sessionId="c1" onSettings={() => {}} />);
  expect(screen.getAllByText(evil)).toHaveLength(2);
  expect(container.querySelector('img')).toBeNull();
});

test('tool result nests under its call', () => {
  setChat([
    { seq: 1, ...at, kind: 'tool', toolUseId: 't1', name: 'Bash', summary: 'ls -la' },
    { seq: 2, ...at, kind: 'toolResult', toolUseId: 't1', ok: true, text: 'file-a file-b' },
  ]);
  render(<ChatView sessionId="c1" onSettings={() => {}} />);
  const details = screen.getByText('ls -la').closest('details');
  expect(details).not.toBeNull();
  expect(details!.textContent).toContain('file-a file-b');
  expect(document.querySelectorAll('.chatscroll details')).toHaveLength(1);
});

test('shows delta below the last item', () => {
  setChat([{ seq: 1, ...at, kind: 'user', text: 'hi' }], { delta: 'partial answer' });
  render(<ChatView sessionId="c1" onSettings={() => {}} />);
  expect(screen.getByText('partial answer')).toBeTruthy();
});

test('exit notice shows code and stderr as text', () => {
  setChat([{ seq: 1, ...at, kind: 'notice', code: 'exited', detail: JSON.stringify({ code: 2, stderr: '<b>boom</b>' }) }]);
  const { container } = render(<ChatView sessionId="c1" onSettings={() => {}} />);
  expect(screen.getByText('<b>boom</b>')).toBeTruthy();
  expect(container.querySelector('.chatscroll b')).toBeNull();
  expect(container.textContent).toContain('2');
});

test('subscribes on mount, unsubscribes on unmount, loads older', () => {
  setChat([{ seq: 7, ...at, kind: 'user', text: 'x' }], { hasMore: true });
  const { unmount } = render(<ChatView sessionId="c1" onSettings={() => {}} />);
  expect(send).toHaveBeenCalledWith({ type: 'chatSubscribe', sessionId: 'c1' });
  fireEvent.click(screen.getByRole('button', { name: 'Load older' }));
  expect(send).toHaveBeenCalledWith({ type: 'chatOlder', sessionId: 'c1', beforeSeq: 7 });
  unmount();
  expect(send).toHaveBeenCalledWith({ type: 'chatUnsubscribe', sessionId: 'c1' });
});

test('does not subscribe while disconnected', () => {
  setChat([], {}, false);
  render(<ChatView sessionId="c1" onSettings={() => {}} />);
  expect(send).not.toHaveBeenCalled();
});

test('resubscribes when a new snapshot arrives while still connected', () => {
  setChat([{ seq: 1, ...at, kind: 'user', text: 'x' }]);
  (state.value as { snapshotEpoch: number }).snapshotEpoch = 1;
  const { rerender } = render(<ChatView sessionId="c1" onSettings={() => {}} />);
  vi.mocked(send).mockClear();
  state.value = { ...state.value, snapshotEpoch: 2 };
  rerender(<ChatView sessionId="c1" onSettings={() => {}} />);
  expect(send).toHaveBeenCalledWith({ type: 'chatSubscribe', sessionId: 'c1' });
});

test('a tool call without result shows running only while the session is busy', () => {
  const call: ChatItem[] = [{ seq: 1, ...at, kind: 'tool', toolUseId: 't1', name: 'Bash', summary: 'ls' }];
  setChat(call);
  state.value = { ...state.value, controlled: [controlledSession({ status: 'running' })] };
  render(<ChatView sessionId="c1" onSettings={() => {}} />);
  expect(document.querySelector('.tstate')!.textContent).toBe('running');
  cleanup();
  state.value = { ...state.value, controlled: [controlledSession({ status: 'idle' })] };
  render(<ChatView sessionId="c1" onSettings={() => {}} />);
  expect(document.querySelector('.tstate')!.textContent).toBe('no result');
});

test('header shows provider badge and token usage when known', () => {
  setChat([]);
  state.value = {
    ...state.value,
    controlled: [controlledSession({ provider: 'codex', tokens: 12_300, contextWindow: 200_000 })],
  };
  render(<ChatView sessionId="c1" onSettings={() => {}} />);
  expect(screen.getByText('Codex')).toBeTruthy();
  expect(screen.getByText('12.3k / 200k')).toBeTruthy();
});

test('exited and spawnFailed notices name the session provider', () => {
  setChat([
    { seq: 1, ...at, kind: 'notice', code: 'exited', detail: JSON.stringify({ code: 1, stderr: '' }) },
    { seq: 2, ...at, kind: 'notice', code: 'spawnFailed', detail: JSON.stringify({ code: null, stderr: '' }) },
  ]);
  state.value = { ...state.value, controlled: [controlledSession({ provider: 'codex' })] };
  render(<ChatView sessionId="c1" onSettings={() => {}} />);
  expect(screen.getByText(/The Codex process exited/)).toBeTruthy();
  expect(screen.getByText(/Codex could not be started/)).toBeTruthy();
  cleanup();
  state.value = { ...state.value, controlled: [controlledSession({ provider: 'agy' })] };
  render(<ChatView sessionId="c1" onSettings={() => {}} />);
  expect(screen.getByText(/The agy process exited/)).toBeTruthy();
  expect(screen.getByText(/agy could not be started/)).toBeTruthy();
});

test('distinguishes undelivered user messages and shows translated send errors', () => {
  setChat([
    { seq: 1, ...at, kind: 'user', text: 'accepted' },
    { seq: 2, ...at, kind: 'user', text: 'queued', undelivered: true },
    { seq: 3, ...at, kind: 'notice', code: 'sendFailed', error: 'invalid-cwd' },
  ]);
  render(<LanguageContext.Provider value="tr"><ChatView sessionId="c1" onSettings={() => {}} /></LanguageContext.Provider>);
  expect(screen.getByText('İletilemedi').closest('.msg')?.classList.contains('undelivered')).toBe(true);
  expect(screen.getByText('accepted').classList.contains('undelivered')).toBe(false);
  expect(screen.getByText('Klasör yok veya bir dizin değil.')).toBeTruthy();
});

test('renders current and stored legacy warnings as localized notices', () => {
  setChat([
    { seq: 1, ...at, kind: 'notice', code: 'warning', detail: 'Synthetic warning' },
    { seq: 2, ...at, kind: 'assistant', notice: 'warning', text: 'Warning: Stored warning' },
  ]);
  render(<LanguageContext.Provider value="tr"><ChatView sessionId="c1" onSettings={() => {}} /></LanguageContext.Provider>);
  expect(screen.getAllByText('Uyarı')).toHaveLength(2);
  expect(screen.getByText('Synthetic warning').closest('.cline')).toBeTruthy();
  expect(screen.getByText('Stored warning').closest('.cline')).toBeTruthy();
});

test('chat error is an alert and keeps its existing action', async () => {
  setChat([]);
  vi.mocked(request).mockResolvedValueOnce({ type: 'ctlReply', requestId: 1, ok: false, error: 'cli-not-found' });
  const onSettings = vi.fn();
  render(<ChatView sessionId="c1" onSettings={onSettings} />);
  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: 'hi' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  const alert = await screen.findByRole('alert');
  expect(alert.classList.contains('state-error')).toBe(true);
  fireEvent.click(within(alert).getByRole('button', { name: 'Open Settings' }));
  expect(onSettings).toHaveBeenCalled();
});
