import { expect, test, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { NOTIFY_CLICK_CHANNEL, type NotifyPayload } from '../../shared/notifyIpc';
import { createNotifier, handleNotify, isForeground } from './notify';

const main = { processId: 1, routingId: 2 };
function fakeWin() {
  return {
    isDestroyed: () => false, isMinimized: vi.fn(() => true), restore: vi.fn(), show: vi.fn(), focus: vi.fn(),
    webContents: { mainFrame: main, send: vi.fn() },
  };
}
function setup(foreground = false) {
  const win = fakeWin();
  const shown: { opts: unknown; click?: () => void }[] = [];
  let clock = 0;
  const create = vi.fn((opts: { title: string; body: string; silent: true }) => {
    const entry: { opts: unknown; click?: () => void } = { opts };
    return { on: (_e: 'click', cb: () => void) => { entry.click = cb; }, show: () => { shown.push(entry); } };
  });
  const notifier = createNotifier({ create, win: () => win as unknown as BrowserWindow, foreground: () => foreground, now: () => clock });
  return { win, shown, notifier, create, tick: (ms: number) => { clock += ms; } };
}
const payload = (id = 'approval:p1'): NotifyPayload => ({ id, kind: 'approval', title: 'Approval needed', body: 'run tests' });

test('focused window shows nothing', () => {
  const { notifier, create } = setup(true);
  expect(notifier.show(payload())).toBe(false);
  expect(create).not.toHaveBeenCalled();
});

test('minimized window shows a silent notification', () => {
  const { notifier, shown } = setup();
  expect(notifier.show(payload())).toBe(true);
  expect(shown.map(s => s.opts)).toEqual([{ title: 'Approval needed', body: 'run tests', silent: true }]);
});

test('repeated id is dropped', () => {
  const { notifier, shown, tick } = setup();
  notifier.show(payload());
  tick(9 * 60_000);
  expect(notifier.show(payload())).toBe(false);
  tick(60_000);
  expect(notifier.show(payload())).toBe(true);
  expect(shown).toHaveLength(2);
});

test('rate limit drops a burst', () => {
  const { notifier, shown, tick } = setup();
  const results = Array.from({ length: 8 }, (_, i) => notifier.show(payload(`run:${i}:failed`)));
  expect(results.filter(Boolean)).toHaveLength(6);
  tick(10_000);
  expect(notifier.show(payload('run:9:failed'))).toBe(true);
  expect(shown).toHaveLength(7);
});

test('click focuses the window and sends the id', () => {
  const { notifier, shown, win } = setup();
  notifier.show(payload());
  shown[0].click!();
  expect(win.restore).toHaveBeenCalled();
  expect(win.show).toHaveBeenCalled();
  expect(win.focus).toHaveBeenCalled();
  expect(win.webContents.send).toHaveBeenCalledWith(NOTIFY_CLICK_CHANNEL, 'approval:p1');
});

test('foreign frame or URL is ignored', () => {
  const win = fakeWin() as unknown as BrowserWindow;
  const notifier = { show: vi.fn(() => true) };
  const deps = { isAppUrl: (url: string) => url.startsWith('file:'), notifier };
  const top = { parent: null, ...main, url: 'file:///index.html' };
  expect(handleNotify({ senderFrame: { ...top, parent: {} } } as never, win, payload(), deps)).toBe(false);
  expect(handleNotify({ senderFrame: { ...top, routingId: 9 } } as never, win, payload(), deps)).toBe(false);
  expect(handleNotify({ senderFrame: { ...top, url: 'https://example.com/' } } as never, win, payload(), deps)).toBe(false);
  expect(handleNotify({ senderFrame: top } as never, undefined, payload(), deps)).toBe(false);
  expect(notifier.show).not.toHaveBeenCalled();
  expect(handleNotify({ senderFrame: top } as never, win, payload(), deps)).toBe(true);
  expect(notifier.show).toHaveBeenCalledWith(payload());
});

test('invalid payload is ignored', () => {
  const win = fakeWin() as unknown as BrowserWindow;
  const notifier = { show: vi.fn(() => true) };
  const top = { parent: null, ...main, url: 'file:///index.html' };
  expect(handleNotify({ senderFrame: top } as never, win, { ...payload(), id: 'bad id' }, { isAppUrl: () => true, notifier })).toBe(false);
  expect(notifier.show).not.toHaveBeenCalled();
});

test('isForeground needs a visible, restored and focused window', () => {
  const win = (visible: boolean, minimized: boolean, focused: boolean) => ({
    isDestroyed: () => false, isVisible: () => visible, isMinimized: () => minimized, isFocused: () => focused,
  }) as unknown as BrowserWindow;
  expect(isForeground(win(true, false, true), false)).toBe(true);
  expect(isForeground(win(false, false, true), false)).toBe(false);
  expect(isForeground(win(true, true, true), false)).toBe(false);
  expect(isForeground(win(true, false, false), false)).toBe(false);
  expect(isForeground(undefined, false)).toBe(false);
});

test('__adForceBackground is ignored unless test hooks are on', () => {
  const globals = globalThis as { __adForceBackground?: boolean };
  const focused = { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, isFocused: () => true } as unknown as BrowserWindow;
  try {
    globals.__adForceBackground = true;
    expect(isForeground(focused, false)).toBe(true);
    expect(isForeground(focused, true)).toBe(false);
    globals.__adForceBackground = false;
    expect(isForeground(undefined, true)).toBe(true);
  } finally { delete globals.__adForceBackground; }
});
