/// <reference types="electron-vite/node" />
import { app, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, Tray, type BrowserWindow } from 'electron';
import { createThemeSaver, handleSetTheme, isAppUrl, readThemePref, watchSystemTheme, THEME_CHANNEL, THEME_FILE, windowBackground } from './theme';
import path from 'node:path';
import { APP_ID, APP_NAME } from '../../shared/appInfo';
import { NOTIFY_CHANNEL, NOTIFY_CLICK_CHANNEL, TRAY_CHANNEL, type NotifyPayload, type TrayState } from '../../shared/notifyIpc';
import { startCore, testHooks, type CoreHandle } from './coreProcess';
import { createNotifier, handleNotify, isForeground, revealWindow } from './notify';
import { createTray, handleTrayState } from './tray';
import trayIcon from './assets/tray.png?asset';
import trayIcon2x from './assets/tray@2x.png?asset';
import trayBadgeIcon from './assets/tray-badge.png?asset';
import trayBadgeIcon2x from './assets/tray-badge@2x.png?asset';
import overlayBadgeIcon from './assets/overlay-badge.png?asset';
import { handlePickFolder, PICK_FOLDER_CHANNEL } from './pickFolder';
import { closeWindowForQuit } from './quitWindow';
import { connectWindow, createWindow, devRendererUrl, notifyDisconnected } from './window';

app.setName(APP_NAME);
app.setAppUserModelId(APP_ID);
// AGENT_DASHBOARD_USER_DATA lets tests and smoke checks use a throwaway profile (unpackaged builds only).
const userDataOverride = app.isPackaged ? undefined : process.env['AGENT_DASHBOARD_USER_DATA'];
app.setPath('userData', userDataOverride || path.join(app.getPath('appData'), APP_NAME));

let core: CoreHandle | undefined;
let starting: Promise<CoreHandle | undefined> | undefined;
let win: BrowserWindow | undefined;
let quitting = false;
let closingWindow = false;
let readyToQuit = false;
let themeSaver: ReturnType<typeof createThemeSaver> | undefined;
let tray: ReturnType<typeof createTray> | undefined;
/** The renderer may send its tray state before the tray exists. */
let lastTrayState: TrayState | undefined;
/** Aborting stops a core that is still starting (before-quit during startup). */
const startAbort = new AbortController();

const liveWindow = () => (win && !win.isDestroyed() ? win : undefined);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (quitting) return;
    const w = liveWindow();
    if (!w) return;
    if (w.isMinimized()) w.restore();
    w.focus();
  });
  app.on('before-quit', e => {
    if (readyToQuit) return;
    e.preventDefault();
    if (quitting) return;
    quitting = true;
    if (!core) startAbort.abort();
    void closeWindowForQuit(liveWindow(), { allowClose: () => { closingWindow = true; } })
      .catch(error => console.error('window close failed:', error))
      .then(() => themeSaver?.flush())
      .then(() => starting ?? core)
      .then(handle => handle?.shutdown())
      .catch(error => console.error('shutdown failed:', error))
      .finally(() => {
        tray?.destroy();
        tray = undefined;
        readyToQuit = true;
        app.quit();
      });
  });
  app.on('window-all-closed', () => { if (!quitting) app.quit(); });
  void app.whenReady().then(async () => {
    // before-quit shuts down whatever `starting` resolves to, so it must be set before any later quit.
    if (quitting) return;
    starting = startCore(path.join(app.getPath('userData'), 'data'), {
      // A restarted core has no ports from before: hand the window a fresh one.
      onRestarted: () => { const w = liveWindow(); if (w) connectWindow(w, () => core); },
      onDisconnected: () => notifyDisconnected(liveWindow()),
    }, startAbort.signal).catch(error => {
      console.error('core failed to start:', error);
      if (!quitting) {
        dialog.showErrorBox('Core failed to start', error instanceof Error ? error.message : String(error));
        app.exit(1);
      }
      return undefined;
    });
    ipcMain.handle(PICK_FOLDER_CHANNEL, event => handlePickFolder(event, liveWindow(), (w, options) => dialog.showOpenDialog(w, options)));
    const themeFile = path.join(app.getPath('userData'), THEME_FILE);
    const themePref = readThemePref(themeFile);
    nativeTheme.themeSource = themePref;
    const saver = createThemeSaver(themeFile, 250);
    themeSaver = saver;
    const devUrl = devRendererUrl();
    ipcMain.handle(THEME_CHANNEL, (event, value: unknown) => {
      handleSetTheme(event, liveWindow(), value, { nativeTheme, save: pref => saver.save(pref), isAppUrl: url => isAppUrl(url, devUrl) });
    });
    const notifier = createNotifier({
      create: opts => new Notification(opts), win: liveWindow, foreground: () => isForeground(liveWindow(), testHooks()),
    });
    if (testHooks()) {
      // Test hook: the same path as a notification click (reveal the window, send the id to the renderer).
      (globalThis as { __adClickNotification?: (id: string) => void }).__adClickNotification = id => {
        revealWindow(liveWindow())?.webContents.send(NOTIFY_CLICK_CHANNEL, id);
      };
    }
    ipcMain.on(NOTIFY_CHANNEL, (event, value: unknown) => {
      handleNotify(event, liveWindow(), value, { isAppUrl: url => isAppUrl(url, devUrl), notifier: {
        show(p: NotifyPayload) {
          const shown = notifier.show(p);
          if (shown && testHooks()) ((globalThis as { __adNotifications?: NotifyPayload[] }).__adNotifications ??= []).push(p);
          return shown;
        },
      } });
    });
    ipcMain.on(TRAY_CHANNEL, (event, value: unknown) => {
      handleTrayState(event, liveWindow(), value, { isAppUrl: url => isAppUrl(url, devUrl), tray: {
        update(s: TrayState) {
          lastTrayState = s;
          if (testHooks()) (globalThis as { __adTray?: TrayState }).__adTray = s;
          tray?.update(s);
        },
      } });
    });
    core = await starting;
    if (!core || quitting) return;
    console.log('core ready');
    win = createWindow(() => core, { backgroundColor: windowBackground(themePref, nativeTheme.shouldUseDarkColors) });
    watchSystemTheme(win, nativeTheme);
    win.on('close', event => {
      if (closingWindow) return;
      event.preventDefault();
      if (!quitting) app.quit();
    });
    win.on('closed', () => { win = undefined; });
    tray = createTray({
      Tray, Menu, nativeImage, win: liveWindow, quit: () => app.quit(),
      icons: { normal: trayIcon, normal2x: trayIcon2x, badge: trayBadgeIcon, badge2x: trayBadgeIcon2x, overlay: overlayBadgeIcon },
    });
    if (lastTrayState) tray.update(lastTrayState);
  });
}
