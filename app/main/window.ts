import { app, BrowserWindow, MessageChannelMain, session } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_DISPLAY_NAME } from '../../shared/appInfo';
import type { CoreHandle } from './coreProcess';

const here = path.dirname(fileURLToPath(import.meta.url));

/** The electron-vite dev server URL, honoured only in unpackaged builds and only on loopback http. */
export function devRendererUrl(): string | undefined {
  if (app.isPackaged) return undefined;
  const raw = process.env['ELECTRON_RENDERER_URL'];
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')) return url.href;
  } catch { /* fall through */ }
  console.error('Ignoring ELECTRON_RENDERER_URL: only http://localhost or http://127.0.0.1 is allowed');
  return undefined;
}

/** Hands the page a fresh port to core; the page's previous port is closed by the preload. */
export function connectWindow(win: BrowserWindow, core: () => CoreHandle | undefined): void {
  if (win.isDestroyed()) return;
  const handle = core();
  if (!handle) return;
  const { port1, port2 } = new MessageChannelMain();
  try {
    handle.connect(port1);
  } catch (error) {
    port1.close();
    port2.close();
    console.error('core connect failed:', error);
    return;
  }
  try {
    win.webContents.postMessage('core-port', null, [port2]);
  } catch (error) {
    port2.close(); // core sees the channel close and drops the client
    console.error('handing the core port to the window failed:', error);
  }
}

/** Tells the page its core is gone (crash); a later connectWindow reconnects it. */
export function notifyDisconnected(win: BrowserWindow | undefined): void {
  if (!win || win.isDestroyed()) return;
  try { win.webContents.send('core-disconnected'); } catch (error) { console.error('core-disconnected:', error); }
}

export function createWindow(core: () => CoreHandle | undefined, options: { backgroundColor?: string } = {}): BrowserWindow {
  // The UI needs no browser permissions (camera, notifications, ...).
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  const win = new BrowserWindow({
    title: APP_DISPLAY_NAME,
    width: 1280,
    height: 820,
    // Matches the first paint of the cached theme, so there is no white flash.
    ...(options.backgroundColor ? { backgroundColor: options.backgroundColor } : {}),
    webPreferences: {
      preload: path.join(here, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const contents = win.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', e => e.preventDefault());
  contents.on('will-frame-navigate', e => e.preventDefault());
  contents.on('will-redirect', e => e.preventDefault());
  contents.on('will-attach-webview', e => e.preventDefault());
  // Every (re)load gets a fresh port pair; the old port closes with the old page.
  contents.on('did-finish-load', () => connectWindow(win, core));
  const devUrl = devRendererUrl();
  if (devUrl) void win.loadURL(devUrl);
  else void win.loadFile(path.join(here, '../renderer/index.html'));
  return win;
}
