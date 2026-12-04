import { EventEmitter } from 'node:events';
import type { BrowserWindow } from 'electron';
import { expect, test, vi } from 'vitest';
import { closeWindowForQuit } from './quitWindow';

function fixture() {
  const mainFrame = { processId: 1, routingId: 2, parent: null };
  const webContents = Object.assign(new EventEmitter(), { mainFrame, send: vi.fn() });
  const win = Object.assign(new EventEmitter(), {
    webContents, isDestroyed: vi.fn(() => false), close: vi.fn(), destroy: vi.fn(),
  });
  return { win, window: win as unknown as BrowserWindow, webContents, mainFrame };
}

test('gives the top frame time to flush and waits for unload before core can shut down', async () => {
  const { win, window, webContents, mainFrame } = fixture();
  const shutdown = vi.fn();
  const allowClose = vi.fn();
  const quit = closeWindowForQuit(window, { allowClose }).then(shutdown);
  expect(webContents.send).toHaveBeenCalledExactlyOnceWith('layout-flush-before-quit');
  webContents.emit('ipc-message', { senderFrame: {} }, 'layout-flushed-before-quit');
  expect(win.close).not.toHaveBeenCalled();
  expect(allowClose).not.toHaveBeenCalled();
  webContents.emit('ipc-message', { senderFrame: mainFrame }, 'layout-flushed-before-quit');
  await Promise.resolve();
  expect(win.close).toHaveBeenCalledOnce();
  expect(allowClose).toHaveBeenCalledBefore(win.close);
  expect(shutdown).not.toHaveBeenCalled();
  win.emit('closed');
  await quit;
  expect(shutdown).toHaveBeenCalledOnce();
  expect(win.destroy).not.toHaveBeenCalled();
});

test('an unresponsive renderer cannot hold quit open', async () => {
  vi.useFakeTimers();
  try {
    const { win, window } = fixture();
    const shutdown = vi.fn();
    const quit = closeWindowForQuit(window, { timeoutMs: 20 }).then(shutdown);
    await vi.advanceTimersByTimeAsync(20);
    expect(win.close).toHaveBeenCalledOnce();
    expect(shutdown).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20);
    await quit;
    expect(win.destroy).toHaveBeenCalledOnce();
    expect(shutdown).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});
