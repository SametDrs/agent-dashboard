import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { ConvLine, ServerMsg } from '@shared/types';
import { onTerminal, send } from '../ws';
import { Terminal } from './Terminal';

vi.mock('../ws', () => ({ send: vi.fn(), onTerminal: vi.fn() }));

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

function deliver(lines: ConvLine[], flags: Partial<Pick<Extract<ServerMsg, { type: 'conv' }>, 'older' | 'reset' | 'hasMore'>> = {}) {
  act(() => receive({ type: 'conv', targetId: target.id, lines, older: false, reset: false, hasMore: false, ...flags }));
}

function scrollToTop(container: HTMLElement) {
  const viewport = container.querySelector<HTMLElement>('.tbody')!;
  Object.defineProperty(viewport, 'scrollHeight', { value: 1000, configurable: true });
  viewport.scrollTop = 0;
  fireEvent.scroll(viewport);
}

afterEach(() => { cleanup(); vi.clearAllMocks(); });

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

test('folds tool output after 40 lines and expands it on demand', () => {
  showTerminal();
  const output = Array.from({ length: 41 }, (_, i) => `Output ${i + 1}`).join('\n');
  deliver([line(1, output, 'out')], { reset: true });
  expect(screen.queryByText(/Output 41/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'devamını göster' }));
  expect(screen.getByText(/Output 41/)).toBeTruthy();
});

test('prepends older pages, appends live lines, and replaces both on reset', () => {
  const { container } = showTerminal();
  deliver([line(2, 'Latest page')], { reset: true, hasMore: true });
  scrollToTop(container);
  expect(send).toHaveBeenLastCalledWith({ type: 'older', targetId: target.id, beforeSeq: 2 });
  deliver([line(1, 'Older page')], { older: true });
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
  deliver([line(14, 'Replacement')], { reset: true, hasMore: true });
  scrollToTop(container);
  expect(send).toHaveBeenCalledTimes(2);
  deliver([line(11, 'Stale older reply')], { older: true });
  expect(screen.queryByText('Stale older reply')).toBeNull();
  scrollToTop(container);
  expect(send).toHaveBeenLastCalledWith({ type: 'older', targetId: target.id, beforeSeq: 14 });
  deliver([line(13, 'Valid older reply')], { older: true });
  expect(Array.from(container.querySelectorAll('.l'), row => row.textContent)).toEqual(['Valid older reply', 'Replacement']);
});
