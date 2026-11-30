import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { ConvLine, ServerMsg } from '@shared/types';
import { onTerminal, send } from '../coreStore';
import { Terminal } from './Terminal';

vi.mock('../coreStore', () => ({ send: vi.fn(), onTerminal: vi.fn() }));

const target = { id: 'codex:agent', provider: 'codex', model: 'GPT', task: 'Test', tokens: null, duration: '0:01', project: 'app' } as const;
const detach = vi.fn();
let receive: Parameters<typeof onTerminal>[0];

function showTerminal() {
  vi.mocked(onTerminal).mockImplementation(listener => { receive = listener; return detach; });
  return render(<Terminal target={target} connected onClose={vi.fn()} initialTab="conv" />);
}

function line(seq: number, text: string, kind: ConvLine['kind'] = 'ai'): ConvLine {
  return { seq, text, kind, ts: 0 };
}

function deliver(lines: ConvLine[], flags: Partial<Pick<Extract<ServerMsg, { type: 'conv' }>, 'older' | 'reset' | 'hasMore' | 'requestId'>> = {}) {
  act(() => receive({ type: 'conv', targetId: target.id, lines, older: false, reset: false, hasMore: false, ...flags }));
}

function latestOlderRequest() {
  const request = vi.mocked(send).mock.lastCall?.[0];
  if (request?.type !== 'older') throw new Error('Expected an older request');
  return request;
}

function scrollToTop(container: HTMLElement) {
  const viewport = container.querySelector<HTMLElement>('.tbody')!;
  Object.defineProperty(viewport, 'scrollHeight', { value: 1000, configurable: true });
  viewport.scrollTop = 0;
  fireEvent.scroll(viewport);
}

afterEach(() => { cleanup(); vi.clearAllMocks(); vi.useRealTimers(); });

test('subscribes on mount and unsubscribes on unmount', () => {
  const { unmount } = showTerminal();
  expect(send).toHaveBeenCalledWith({ type: 'subscribe', targetId: target.id });
  unmount();
  expect(send).toHaveBeenLastCalledWith({ type: 'unsubscribe', targetId: target.id });
  expect(detach).toHaveBeenCalledOnce();
});

test('switching targets releases the previous subscription', () => {
  const { rerender } = showTerminal();
  deliver([line(1, 'Previous agent')], { reset: true });
  const next = { ...target, id: 'codex:next' };
  rerender(<Terminal target={next} connected onClose={vi.fn()} initialTab="conv" />);
  expect(send).toHaveBeenNthCalledWith(2, { type: 'unsubscribe', targetId: target.id });
  expect(send).toHaveBeenNthCalledWith(3, { type: 'subscribe', targetId: next.id });
  expect(screen.queryByText('Previous agent')).toBeNull();
});

test('folds tool output after 40 lines and keeps expanded output on reset', () => {
  showTerminal();
  const output = Array.from({ length: 41 }, (_, i) => `Output ${i + 1}`).join('\n');
  deliver([line(1, output, 'out')], { reset: true });
  expect(screen.queryByText(/Output 41/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'devamını göster' }));
  deliver([line(1, output, 'out'), line(2, 'New output')], { reset: true });
  expect(screen.getByText(/Output 41/)).toBeTruthy();
});

test('prepends older pages, appends live lines, and replaces both on reset', () => {
  const { container } = showTerminal();
  deliver([line(2, 'Latest page')], { reset: true, hasMore: true });
  scrollToTop(container);
  expect(latestOlderRequest()).toMatchObject({ targetId: target.id, beforeSeq: 2 });
  deliver([line(1, 'Older page')], { older: true, requestId: latestOlderRequest().requestId });
  deliver([line(3, 'Live line')], { hasMore: true });
  expect(Array.from(container.querySelectorAll('.l'), row => row.textContent)).toEqual(['Older page', 'Latest page', 'Live line']);
  scrollToTop(container);
  expect(send).toHaveBeenCalledTimes(2);
  deliver([line(1, 'Replacement')], { reset: true });
  expect(Array.from(container.querySelectorAll('.l'), row => row.textContent)).toEqual(['Replacement']);
});

test('drops an older reply requested before a reset and can page the replacement', () => {
  const { container } = showTerminal();
  deliver([line(12, 'Original')], { reset: true, hasMore: true });
  scrollToTop(container);
  const stale = latestOlderRequest();
  deliver([line(14, 'Replacement')], { reset: true, hasMore: true });
  scrollToTop(container);
  const current = latestOlderRequest();
  expect(current.beforeSeq).toBe(14);
  deliver([line(11, 'Stale older reply')], { older: true, requestId: stale.requestId });
  expect(screen.queryByText('Stale older reply')).toBeNull();
  scrollToTop(container);
  expect(latestOlderRequest()).toBe(current);
  deliver([line(13, 'Valid older reply')], { older: true, requestId: current.requestId });
  expect(Array.from(container.querySelectorAll('.l'), row => row.textContent)).toEqual(['Valid older reply', 'Replacement']);
});

test('retries an unanswered older request after ten seconds', () => {
  vi.useFakeTimers();
  const { container } = showTerminal();
  deliver([line(12, 'Latest')], { reset: true, hasMore: true });
  scrollToTop(container);
  const first = latestOlderRequest();
  act(() => vi.advanceTimersByTime(9999));
  scrollToTop(container);
  expect(latestOlderRequest()).toBe(first);
  act(() => vi.advanceTimersByTime(1));
  scrollToTop(container);
  expect(latestOlderRequest().requestId).not.toBe(first.requestId);
});

test('caps the transcript and fetches evicted lines from the new head', () => {
  const { container } = showTerminal();
  deliver([line(0, 'Evicted')], { reset: true });
  deliver(Array.from({ length: 5000 }, (_, i) => line(i + 1, `Live ${i + 1}`)));
  expect(container.querySelectorAll('.l')).toHaveLength(5000);
  expect(screen.queryByText('Evicted')).toBeNull();
  scrollToTop(container);
  expect(latestOlderRequest().beforeSeq).toBe(1);
  deliver([line(0, 'Evicted')], { older: true, requestId: latestOlderRequest().requestId });
  expect(screen.getByText('Evicted')).toBeTruthy();
  expect(container.querySelectorAll('.l')).toHaveLength(5000);
  const viewport = container.querySelector<HTMLElement>('.tbody')!;
  viewport.scrollTop = viewport.scrollHeight;
  fireEvent.scroll(viewport);
  expect(send).toHaveBeenLastCalledWith({ type: 'subscribe', targetId: target.id });
});

test('preserves the scroll position when an older page arrives in the changes tab', () => {
  const { container } = showTerminal();
  deliver([line(2, 'Latest')], { reset: true, hasMore: true });
  const viewport = container.querySelector<HTMLElement>('.tbody')!;
  const anchor = screen.getByText('Latest');
  Object.defineProperty(anchor, 'offsetTop', { get: () => anchor.previousElementSibling ? 75 : 0 });
  scrollToTop(container);
  fireEvent.click(screen.getByRole('button', { name: /Değişiklikler/ }));
  deliver([line(1, 'Older')], { older: true, requestId: latestOlderRequest().requestId });
  fireEvent.click(screen.getByRole('button', { name: 'Konuşma' }));
  expect(viewport.scrollTop).toBe(75);
});
