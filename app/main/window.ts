import { BrowserWindow, MessageChannelMain } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CoreHandle } from './coreProcess';

const here = path.dirname(fileURLToPath(import.meta.url));

export function createWindow(core: () => CoreHandle | undefined): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    webPreferences: {
      preload: path.join(here, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', e => e.preventDefault());
  // Every (re)load gets a fresh port pair; the old port closes with the old page.
  win.webContents.on('did-finish-load', () => {
    const handle = core();
    if (!handle) return;
    const { port1, port2 } = new MessageChannelMain();
    handle.connect(port1);
    win.webContents.postMessage('core-port', null, [port2]);
  });
  const devUrl = process.env['ELECTRON_RENDERER_URL'];
  if (devUrl) void win.loadURL(devUrl);
  else void win.loadFile(path.join(here, '../renderer/index.html'));
  return win;
}
