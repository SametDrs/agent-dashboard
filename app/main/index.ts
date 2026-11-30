import { app, type BrowserWindow } from 'electron';
import path from 'node:path';
import { APP_NAME } from '../../shared/appInfo';
import { startCore, type CoreHandle } from './coreProcess';
import { createWindow } from './window';

app.setName(APP_NAME);
// AGENT_DASHBOARD_USER_DATA lets tests and smoke checks use a throwaway profile.
app.setPath('userData', process.env['AGENT_DASHBOARD_USER_DATA'] || path.join(app.getPath('appData'), APP_NAME));

let core: CoreHandle | undefined;
let win: BrowserWindow | undefined;
let quitting = false;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win?.isMinimized()) win.restore();
    win?.focus();
  });
  app.on('before-quit', e => {
    if (quitting) return;
    quitting = true;
    e.preventDefault();
    void (core?.shutdown() ?? Promise.resolve())
      .catch(error => console.error('shutdown failed:', error))
      // Quit normally (quitting is set, so before-quit returns early): app.exit(0) intermittently hung the process on Windows.
      .finally(() => app.quit());
  });
  app.on('window-all-closed', () => app.quit());
  void app.whenReady().then(async () => {
    try {
      // A restarted core has no ports from before; reloading hands the window a fresh one.
      core = await startCore(path.join(app.getPath('userData'), 'data'), () => win?.webContents.reload());
    } catch (error) {
      console.error('core failed to start:', error);
      app.exit(1);
      return;
    }
    console.log('core ready');
    win = createWindow(() => core);
  });
}
