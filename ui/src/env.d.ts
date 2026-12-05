import type { ClientMsg, ServerMsg, ThemePref } from '../../shared/types';
import type { NotifyPayload, TrayState } from '../../shared/notifyIpc';

declare global {
  interface CoreBridge {
    send(msg: ClientMsg): void;
    onMessage(cb: (msg: ServerMsg) => void): () => void;
    onConnection(cb: (connected: boolean) => void): () => void;
    onBeforeQuit?(cb: () => Promise<void>): () => void;
    /** Native folder picker; null when cancelled. */
    pickFolder(): Promise<string | null>;
    /** Syncs the native theme and window background with the theme setting. */
    setTheme?(pref: ThemePref): void;
    /** OS notification; main shows it only while the window is in the background. Throws TypeError when invalid. */
    notify?(p: NotifyPayload): void;
    /** Tray icon badge, tooltip and menu labels. */
    setTray?(s: TrayState): void;
    onNotificationClick?(cb: (id: string) => void): () => void;
  }
  interface Window { core?: CoreBridge }
}
export {};
