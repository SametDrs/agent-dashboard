import type { BrowserWindow, IpcMainInvokeEvent, OpenDialogOptions } from 'electron';

export const PICK_FOLDER_CHANNEL = 'pick-folder';

type OpenDialog = (win: BrowserWindow, options: OpenDialogOptions) => Promise<{ canceled: boolean; filePaths: string[] }>;

/** True only when the call comes from the top frame of this window (not a child frame or another window). */
export function isMainTopFrame(event: Pick<IpcMainInvokeEvent, 'senderFrame'>, win: BrowserWindow | undefined) {
  if (!win || win.isDestroyed()) return false;
  const frame = event.senderFrame;
  const main = win.webContents.mainFrame;
  return !!frame && frame.parent === null && frame.processId === main.processId && frame.routingId === main.routingId;
}

let picking = false;

/** Handler for ipcMain.handle('pick-folder'): the first chosen directory, or null when cancelled or refused. */
export async function handlePickFolder(
  event: Pick<IpcMainInvokeEvent, 'senderFrame'>, win: BrowserWindow | undefined, showOpenDialog: OpenDialog,
): Promise<string | null> {
  if (!win || !isMainTopFrame(event, win)) return null;
  if (picking) return null; // one dialog at a time
  picking = true;
  try {
    const result = await showOpenDialog(win, { properties: ['openDirectory'] });
    return result.canceled ? null : result.filePaths[0] ?? null;
  } finally {
    picking = false;
  }
}
