import type { ClientMsg, ServerMsg, ThemePref } from '../../shared/types';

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
  }
  interface Window { core?: CoreBridge }
}
export {};
