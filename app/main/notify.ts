import type { BrowserWindow, IpcMainEvent } from 'electron';
import { NOTIFY_CLICK_CHANNEL, parseNotifyPayload, type NotifyPayload } from '../../shared/notifyIpc';
import { isMainTopFrame } from './pickFolder';

/** A repeated id is dropped for this long. */
export const NOTIFY_REPEAT_MS = 10 * 60_000;
/** At most NOTIFY_BURST notifications per NOTIFY_BURST_MS. */
export const NOTIFY_BURST = 6;
export const NOTIFY_BURST_MS = 10_000;
/** Shown notifications are kept referenced so their click handler survives garbage collection. */
const keepAlive = 20;

interface NotificationLike { on(e: 'click', cb: () => void): void; show(): void }
export interface NotifierDeps {
  create(opts: { title: string; body: string; silent: true }): NotificationLike;
  win(): BrowserWindow | undefined;
  foreground(): boolean;
  now?: () => number;
}

/** Restores, shows and focuses the window. */
export function revealWindow(win: BrowserWindow | undefined): BrowserWindow | undefined {
  if (!win || win.isDestroyed()) return undefined;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  return win;
}

/** Visible, not minimized and focused; `__adForceBackground` overrides it under test hooks. */
export function isForeground(win: BrowserWindow | undefined, testHooks: boolean): boolean {
  const forced = (globalThis as { __adForceBackground?: unknown }).__adForceBackground;
  if (testHooks && typeof forced === 'boolean') return !forced;
  return !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused();
}

export function createNotifier(deps: NotifierDeps): { show(p: NotifyPayload): boolean } {
  const now = deps.now ?? Date.now;
  const seen = new Map<string, number>();
  const recent: number[] = [];
  const live: NotificationLike[] = [];
  return {
    show(p) {
      if (deps.foreground()) return false;
      const t = now();
      for (const [id, at] of seen) if (t - at >= NOTIFY_REPEAT_MS) seen.delete(id);
      if (seen.has(p.id)) return false;
      while (recent.length && t - recent[0]! >= NOTIFY_BURST_MS) recent.shift();
      if (recent.length >= NOTIFY_BURST) return false;
      seen.set(p.id, t);
      recent.push(t);
      const notification = deps.create({ title: p.title, body: p.body, silent: true });
      notification.on('click', () => {
        const index = live.indexOf(notification);
        if (index >= 0) live.splice(index, 1);
        const win = revealWindow(deps.win());
        win?.webContents.send(NOTIFY_CLICK_CHANNEL, p.id);
      });
      live.push(notification);
      if (live.length > keepAlive) live.shift();
      notification.show();
      return true;
    },
  };
}

/** Handler for ipcMain.on('notify'): only the top frame of the live main window on the app URL, valid payloads only. */
export function handleNotify(
  event: Pick<IpcMainEvent, 'senderFrame'>, win: BrowserWindow | undefined, value: unknown,
  deps: { isAppUrl(url: string): boolean; notifier: { show(p: NotifyPayload): boolean } },
): boolean {
  if (!win || !isMainTopFrame(event, win) || !deps.isAppUrl(event.senderFrame?.url ?? '')) return false;
  const payload = parseNotifyPayload(value);
  return payload ? deps.notifier.show(payload) : false;
}
