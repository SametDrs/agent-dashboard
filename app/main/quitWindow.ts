import type { BrowserWindow, IpcMainEvent } from 'electron';
import { FLUSH_LAYOUT, LAYOUT_FLUSHED } from '../layoutQuit';
import { isMainTopFrame } from './pickFolder';

/** Give the renderer time to acknowledge its last write and then run unload. */
export async function closeWindowForQuit(win: BrowserWindow | undefined,
  { allowClose, timeoutMs = 750 }: { allowClose?(): void; timeoutMs?: number } = {}): Promise<void> {
  if (!win || win.isDestroyed()) return;
  const contents = win.webContents;
  await new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timer);
      contents.off('ipc-message', onMessage);
      win.off('closed', finish);
      resolve();
    };
    function onMessage(event: IpcMainEvent, channel: string) {
      if (channel === LAYOUT_FLUSHED && isMainTopFrame(event, win)) finish();
    }
    const timer = setTimeout(finish, timeoutMs);
    contents.on('ipc-message', onMessage);
    win.once('closed', finish);
    try { contents.send(FLUSH_LAYOUT); } catch { finish(); }
  });
  if (win.isDestroyed()) return;
  allowClose?.();
  await new Promise<void>((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      win.off('closed', finish);
      resolve();
    };
    const forceClose = () => {
      try {
        if (!win.isDestroyed()) win.destroy();
        finish();
      } catch (error) {
        clearTimeout(timer);
        win.off('closed', finish);
        reject(error);
      }
    };
    const timer = setTimeout(forceClose, timeoutMs);
    win.once('closed', finish);
    try { win.close(); } catch { forceClose(); }
  });
}
