import { app, dialog, ipcMain, nativeTheme, type BrowserWindow } from 'electron';
import { createThemeSaver, handleSetTheme, isAppUrl, readThemePref, watchSystemTheme, THEME_CHANNEL, THEME_FILE, windowBackground } from './theme';
import path from 'node:path';
import { APP_NAME } from '../../shared/appInfo';
import { startCore, type CoreHandle } from './coreProcess';
import { handlePickFolder, PICK_FOLDER_CHANNEL } from './pickFolder';
import { closeWindowForQuit } from './quitWindow';
import { connectWindow, createWindow, devRendererUrl, notifyDisconnected } from './window';

app.setName(APP_NAME);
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
  });
}
