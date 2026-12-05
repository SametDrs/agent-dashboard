import { readFileSync, writeFileSync } from 'node:fs';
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

export function writeThemePref(file: string, pref: ThemePref): void {
  try { writeFileSync(file, JSON.stringify({ theme: pref })); } catch (error) { console.error('saving the window theme failed:', error); }
}

interface NativeThemeLike { themeSource: ThemePref; readonly shouldUseDarkColors: boolean }

/** Handler for ipcMain.handle('set-theme'): syncs nativeTheme, the window background and the saved preference. */
export function handleSetTheme(
  event: Pick<IpcMainInvokeEvent, 'senderFrame'>, win: BrowserWindow | undefined, value: unknown,
  deps: { nativeTheme: NativeThemeLike; save: (pref: ThemePref) => void },
): boolean {
  if (!win || !isMainTopFrame(event, win) || !isThemePref(value)) return false;
  deps.nativeTheme.themeSource = value;
  win.setBackgroundColor(windowBackground(value, deps.nativeTheme.shouldUseDarkColors));
  deps.save(value);
  return true;
}
