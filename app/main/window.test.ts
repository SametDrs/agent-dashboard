import { expect, test, vi } from 'vitest';
import { APP_DISPLAY_NAME } from '../../shared/appInfo';

const created: { options: Record<string, unknown> }[] = [];
vi.mock('electron', () => {
  class BrowserWindow {
    webContents = { setWindowOpenHandler: vi.fn(), on: vi.fn() };
    loadFile = vi.fn(async () => undefined);
    loadURL = vi.fn(async () => undefined);
    constructor(public options: Record<string, unknown>) { created.push(this); }
  }
  const handlers = { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() };
  return { app: { isPackaged: true }, BrowserWindow, MessageChannelMain: class {}, session: { defaultSession: handlers } };
});

test('window title is APP_DISPLAY_NAME', async () => {
  const { createWindow } = await import('./window');
  createWindow(() => undefined);
  expect(APP_DISPLAY_NAME).toBe('Agent Dashboard');
  expect(created[0].options.title).toBe(APP_DISPLAY_NAME);
});
