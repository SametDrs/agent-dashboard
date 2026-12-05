import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import { expect, test, vi } from 'vitest';
import { THEMES } from '../../ui/src/theme/tokens';
import { handleSetTheme, isThemePref, readThemePref, windowBackground, writeThemePref } from './theme';

const main = { processId: 1, routingId: 2, parent: null };
function fakeWin() {
  return { isDestroyed: () => false, webContents: { mainFrame: main }, setBackgroundColor: vi.fn() };
}

test('isThemePref accepts only the three preferences', () => {
  expect(['system', 'dark', 'light'].every(isThemePref)).toBe(true);
  expect([undefined, null, 'sepia', 1, {}].some(isThemePref)).toBe(false);
});

test('windowBackground resolves system through the OS and uses the theme bg token', () => {
  expect(windowBackground('system', true)).toBe(THEMES.dark.bg);
  expect(windowBackground('system', false)).toBe(THEMES.light.bg);
  expect(windowBackground('light', true)).toBe(THEMES.light.bg);
  expect(windowBackground('dark', false)).toBe(THEMES.dark.bg);
});

test('readThemePref falls back to system for a missing, broken or invalid file and round-trips', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ad-theme-'));
  const file = path.join(dir, 'window-theme.json');
  expect(readThemePref(file)).toBe('system');
  writeFileSync(file, '{not json');
  expect(readThemePref(file)).toBe('system');
  writeFileSync(file, JSON.stringify({ theme: 'sepia' }));
  expect(readThemePref(file)).toBe('system');
  writeThemePref(file, 'light');
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ theme: 'light' });
  expect(readThemePref(file)).toBe('light');
  expect(() => writeThemePref(path.join(dir, 'missing', 'x.json'), 'dark')).not.toThrow();
});

test('set-theme syncs nativeTheme, the window background and the saved preference', () => {
  const win = fakeWin();
  const nativeTheme = { themeSource: 'system' as 'system' | 'dark' | 'light', shouldUseDarkColors: true };
  const save = vi.fn();
  expect(handleSetTheme({ senderFrame: main } as never, win as unknown as BrowserWindow, 'light', { nativeTheme, save })).toBe(true);
  expect(nativeTheme.themeSource).toBe('light');
  expect(win.setBackgroundColor).toHaveBeenLastCalledWith(THEMES.light.bg);
  expect(save).toHaveBeenLastCalledWith('light');
  nativeTheme.shouldUseDarkColors = true;
  handleSetTheme({ senderFrame: main } as never, win as unknown as BrowserWindow, 'system', { nativeTheme, save });
  expect(nativeTheme.themeSource).toBe('system');
  expect(win.setBackgroundColor).toHaveBeenLastCalledWith(THEMES.dark.bg);
});

test('set-theme refuses invalid values, child frames and a missing window', () => {
  const win = fakeWin();
  const nativeTheme = { themeSource: 'system' as 'system' | 'dark' | 'light', shouldUseDarkColors: true };
  const save = vi.fn();
  const child = { processId: 1, routingId: 3, parent: main };
  expect(handleSetTheme({ senderFrame: main } as never, win as unknown as BrowserWindow, 'sepia', { nativeTheme, save })).toBe(false);
  expect(handleSetTheme({ senderFrame: child } as never, win as unknown as BrowserWindow, 'dark', { nativeTheme, save })).toBe(false);
  expect(handleSetTheme({ senderFrame: main } as never, undefined, 'dark', { nativeTheme, save })).toBe(false);
  expect(nativeTheme.themeSource).toBe('system');
  expect(save).not.toHaveBeenCalled();
  expect(win.setBackgroundColor).not.toHaveBeenCalled();
});
