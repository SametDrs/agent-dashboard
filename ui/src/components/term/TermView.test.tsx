// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { TermView } from './TermView';
import { attachTerminal, resizeTerminal, writeTerminal } from '../../coreStore';
const x = vi.hoisted(() => ({ options: { theme: {} }, write: vi.fn(), dispose: vi.fn(), open: vi.fn(), loadAddon: vi.fn(),
  attachCustomKeyEventHandler: vi.fn(), onData: vi.fn(), cols: 94, rows: 28, fit: vi.fn(), detach: vi.fn(), visible: true }));
vi.mock('@xterm/xterm', () => ({ Terminal: class { constructor() { return x; } } }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit = x.fit; } }));
vi.mock('../../coreStore', () => ({ attachTerminal: vi.fn(() => x.detach), resizeTerminal: vi.fn(), writeTerminal: vi.fn() }));
vi.mock('../../layout/DockContext', async original => ({ ...await original<typeof import('../../layout/DockContext')>(), usePanelVisible: () => x.visible }));
const view = () => <TermView terminalId="one" active label="Shell" />;
const sink = () => vi.mocked(attachTerminal).mock.calls.at(-1)![1];
let resize: () => void;
let resizes: Array<() => void> = [];
beforeEach(() => {
  vi.clearAllMocks(); x.visible = true; resizes = [];
  vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { resize = cb; resizes.push(cb); } observe() {} disconnect() {} });
  x.onData.mockReturnValue({ dispose: vi.fn() });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });
test('writes replay then data to xterm', () => {
  render(view()); sink().replay('history', false); sink().data('live');
  expect(x.write.mock.calls.map(call => call[0]).join('')).toBe('\x1bchistorylive');
});
test('typing sends termInput', () => {
  render(view()); x.onData.mock.calls[0][0]('hello');
  expect(writeTerminal).toHaveBeenCalledWith('one', 'hello');
});
test('resize is debounced and sent', () => {
  vi.useFakeTimers(); render(view()); resize(); resize(); vi.advanceTimersByTime(49);
  expect(resizeTerminal).not.toHaveBeenCalled(); vi.advanceTimersByTime(1);
  expect(x.fit).toHaveBeenCalledTimes(1); expect(resizeTerminal).toHaveBeenCalledWith('one', 94, 28);
});
test('hidden panel detaches and re-attaches with replay', () => {
  const ui = render(view()); x.visible = false; ui.rerender(view()); expect(x.detach).toHaveBeenCalledOnce();
  x.visible = true; ui.rerender(view()); expect(attachTerminal).toHaveBeenCalledTimes(2);
  sink().replay('new tail', true); expect(x.write.mock.calls.map(c => c[0]).join('')).toBe('\x1bcnew tail');
});
test('xterm is disposed on unmount', () => {
  render(view()).unmount(); expect(x.dispose).toHaveBeenCalledOnce();
});
test('theme change re-applies the xterm theme', async () => {
  render(view()); document.documentElement.style.setProperty('--color-term-bg', 'test-background');
  document.documentElement.dataset.theme = 'light';
  await waitFor(() => expect(x.options.theme).toMatchObject({ background: 'test-background' }));
  document.documentElement.style.removeProperty('--color-term-bg');
});
test('two visible views of one terminal: only the most recent one sends resize', () => {
  vi.useFakeTimers();
  const ui = render(<><TermView terminalId="one" active label="Panel" /><TermView terminalId="one" active label="Drawer" /></>);
  vi.mocked(resizeTerminal).mockClear();
  const observers = resizes; observers.forEach(cb => cb());
  vi.advanceTimersByTime(50);
  expect(resizeTerminal).toHaveBeenCalledTimes(1);
  // Focusing the first view hands it ownership.
  vi.mocked(resizeTerminal).mockClear();
  fireEvent.focusIn(ui.getByRole('group', { name: 'Panel' }));
  expect(resizeTerminal).toHaveBeenCalledTimes(1);
  observers.forEach(cb => cb()); vi.advanceTimersByTime(50);
  expect(resizeTerminal).toHaveBeenCalledTimes(2);
});
