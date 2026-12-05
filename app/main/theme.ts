import { readFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import type { ThemePref } from '../../shared/types';
import { THEMES } from '../../ui/src/theme/tokens';
import { isMainTopFrame } from './pickFolder';

export const THEME_CHANNEL = 'set-theme';
/** Window theme preference in userData, read before the window exists (background color, nativeTheme). */
export const THEME_FILE = 'window-theme.json';

export function isThemePref(value: unknown): value is ThemePref {
  return value === 'system' || value === 'dark' || value === 'light';
}

/** The page background of the resolved theme, so the window does not flash before the first paint. */
export function windowBackground(pref: ThemePref, systemDark: boolean): string {
  const theme = pref === 'system' ? (systemDark ? 'dark' : 'light') : pref;
  return THEMES[theme].bg;
}

export function readThemePref(file: string): ThemePref {
  try {
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const theme = value && typeof value === 'object' ? (value as { theme?: unknown }).theme : undefined;
    return isThemePref(theme) ? theme : 'system';
  } catch {
    return 'system';
  }
}

/** Atomic write (tmp file, then rename) so a crash never leaves a short file. Never rejects. */
export async function writeThemePref(file: string, pref: ThemePref): Promise<void> {
  const tmp = `${file}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify({ theme: pref }));
    await rename(tmp, file);
  } catch (error) { console.error('saving the window theme failed:', error); }
}

/** Debounced saver: the last value wins; flush() writes a pending value right away (app quit). */
export function createThemeSaver(file: string, delayMs: number, write: (file: string, pref: ThemePref) => Promise<void> = writeThemePref) {
  let pending: ThemePref | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inflight: Promise<void> = Promise.resolve();
  const run = () => {
    timer = undefined;
    if (pending === undefined) return;
    const pref = pending;
    pending = undefined;
    inflight = inflight.then(() => write(file, pref));
  };
  return {
    save(pref: ThemePref): void {
      pending = pref;
      if (timer) clearTimeout(timer);
      timer = setTimeout(run, delayMs);
    },
    async flush(): Promise<void> {
      if (timer) clearTimeout(timer);
      run();
      await inflight;
    },
  };
}

/** True for the app's own pages: a file: page, or the dev server origin when one is in use. */
export function isAppUrl(url: string, devUrl: string | undefined): boolean {
  try {
    const u = new URL(url);
    if (u.protocol === 'file:') return true;
    return !!devUrl && u.origin === new URL(devUrl).origin;
  } catch {
    return false;
  }
}

interface NativeThemeLike { themeSource: ThemePref; readonly shouldUseDarkColors: boolean }
interface NativeThemeEvents extends NativeThemeLike {
  on(event: 'updated', listener: () => void): unknown;
  removeListener(event: 'updated', listener: () => void): unknown;
}

/** With the `system` preference, follows OS theme changes in the window background; unsubscribes when the window closes. */
export function watchSystemTheme(win: BrowserWindow, nativeTheme: NativeThemeEvents): void {
  const onUpdated = () => {
    if (win.isDestroyed() || nativeTheme.themeSource !== 'system') return;
    win.setBackgroundColor(windowBackground('system', nativeTheme.shouldUseDarkColors));
  };
  nativeTheme.on('updated', onUpdated);
  win.once('closed', () => { nativeTheme.removeListener('updated', onUpdated); });
}

/** Handler for ipcMain.handle('set-theme'): syncs nativeTheme, the window background and the saved preference. */
export function handleSetTheme(
  event: Pick<IpcMainInvokeEvent, 'senderFrame'>, win: BrowserWindow | undefined, value: unknown,
  deps: { nativeTheme: NativeThemeLike; save: (pref: ThemePref) => void; isAppUrl: (url: string) => boolean },
): boolean {
  if (!win || !isMainTopFrame(event, win) || !isThemePref(value)) return false;
  if (!deps.isAppUrl(event.senderFrame?.url ?? '')) return false;
  if (deps.nativeTheme.themeSource === value) return true; // unchanged: nothing to sync or write
  deps.nativeTheme.themeSource = value;
  win.setBackgroundColor(windowBackground(value, deps.nativeTheme.shouldUseDarkColors));
  deps.save(value);
  return true;
}
