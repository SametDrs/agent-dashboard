import type { BrowserWindow } from 'electron';
import { expect, test, vi } from 'vitest';
import { handlePickFolder } from './pickFolder';

const main = { processId: 1, routingId: 2, parent: null };
const win = { isDestroyed: () => false, webContents: { mainFrame: main } } as unknown as BrowserWindow;
const dialog = (filePaths: string[], canceled = false) => vi.fn(async () => ({ canceled, filePaths }));

test('returns the first chosen folder for the main frame', async () => {
  const open = dialog(['C:/a', 'C:/b']);
  await expect(handlePickFolder({ senderFrame: main } as never, win, open)).resolves.toBe('C:/a');
  expect(open).toHaveBeenCalledWith(win, { properties: ['openDirectory'] });
});

test('cancel gives null', async () => {
  await expect(handlePickFolder({ senderFrame: main } as never, win, dialog([], true))).resolves.toBeNull();
});

test('a child frame, an unknown frame or a missing window is refused without a dialog', async () => {
  const open = dialog(['C:/a']);
  const child = { processId: 1, routingId: 3, parent: main };
  const otherWindow = { processId: 9, routingId: 2, parent: null };
  await expect(handlePickFolder({ senderFrame: child } as never, win, open)).resolves.toBeNull();
  await expect(handlePickFolder({ senderFrame: otherWindow } as never, win, open)).resolves.toBeNull();
  await expect(handlePickFolder({ senderFrame: null } as never, win, open)).resolves.toBeNull();
  await expect(handlePickFolder({ senderFrame: main } as never, undefined, open)).resolves.toBeNull();
  expect(open).not.toHaveBeenCalled();
});
