import type { BrowserWindow, IpcMainEvent, MenuItemConstructorOptions, NativeImage } from 'electron';
import { parseTrayState, type TrayState } from '../../shared/notifyIpc';
import { revealWindow } from './notify';
import { isMainTopFrame } from './pickFolder';

interface TrayLike {
  setImage(image: NativeImage): void;
  setToolTip(tooltip: string): void;
  setContextMenu(menu: unknown): void;
  on(event: 'click', cb: () => void): unknown;
  destroy(): void;
}
export interface TrayDeps {
  Tray: new (image: NativeImage) => TrayLike;
  Menu: { buildFromTemplate(template: MenuItemConstructorOptions[]): unknown };
  nativeImage: { createFromPath(path: string): NativeImage };
  /** Optional @2x files: electron-vite assets get hashed names, so Electron cannot pair them by file name. */
  icons: { normal: string; badge: string; overlay: string; normal2x?: string; badge2x?: string };
  win(): BrowserWindow | undefined;
  quit(): void;
}

export function createTray(deps: TrayDeps): { update(s: TrayState): void; destroy(): void } {
  const load = (path: string, path2x?: string) => {
    const image = deps.nativeImage.createFromPath(path);
    if (path2x) image.addRepresentation({ scaleFactor: 2, buffer: deps.nativeImage.createFromPath(path2x).toPNG() });
    return image;
  };
  const normal = load(deps.icons.normal, deps.icons.normal2x);
  const badge = load(deps.icons.badge, deps.icons.badge2x);
  const overlay = deps.nativeImage.createFromPath(deps.icons.overlay);
  const tray = new deps.Tray(normal);
  const show = () => { revealWindow(deps.win()); };
  tray.on('click', show);
  let destroyed = false;
  return {
    update(s) {
      if (destroyed) return;
      tray.setImage(s.pending > 0 ? badge : normal);
      tray.setToolTip(s.tooltip);
      tray.setContextMenu(deps.Menu.buildFromTemplate([
        { label: s.showLabel, click: show }, { type: 'separator' }, { label: s.quitLabel, click: () => deps.quit() },
      ]));
      const win = deps.win();
      if (win && !win.isDestroyed()) win.setOverlayIcon(s.pending > 0 ? overlay : null, s.tooltip);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      tray.destroy();
    },
  };
}

/** Handler for ipcMain.on('tray-state'): same sender check as 'notify', then parseTrayState. */
export function handleTrayState(
  event: Pick<IpcMainEvent, 'senderFrame'>, win: BrowserWindow | undefined, value: unknown,
  deps: { isAppUrl(url: string): boolean; tray: { update(s: TrayState): void } | undefined },
): boolean {
  if (!win || !isMainTopFrame(event, win) || !deps.isAppUrl(event.senderFrame?.url ?? '')) return false;
  const state = parseTrayState(value);
  if (!state || !deps.tray) return false;
  deps.tray.update(state);
  return true;
}
