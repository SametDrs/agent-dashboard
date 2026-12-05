import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import { afterEach, expect, test, vi } from 'vitest';
import { THEMES } from '../../ui/src/theme/tokens';
import { createThemeSaver, handleSetTheme, isAppUrl, isThemePref, readThemePref, watchSystemTheme, windowBackground, writeThemePref } from './theme';

const main = { processId: 1, routingId: 2, parent: null, url: 'file:///app/index.html' };
const isAppUrl0 = (u: string) => u.startsWith('file:');
afterEach(() => { vi.useRealTimers(); });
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

test('readThemePref falls back to system for a missing, broken or invalid file and round-trips', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ad-theme-'));
  const file = path.join(dir, 'window-theme.json');
  expect(readThemePref(file)).toBe('system');
  writeFileSync(file, '{not json');
  expect(readThemePref(file)).toBe('system');
  writeFileSync(file, JSON.stringify({ theme: 'sepia' }));
  expect(readThemePref(file)).toBe('system');
  await writeThemePref(file, 'light');
  expect(existsSync(`${file}.tmp`)).toBe(false);
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ theme: 'light' });
  expect(readThemePref(file)).toBe('light');
  await expect(writeThemePref(path.join(dir, 'missing', 'x.json'), 'dark')).resolves.toBeUndefined();
});

test('set-theme syncs nativeTheme, the window background and the saved preference', () => {
  const win = fakeWin();
  const nativeTheme = { themeSource: 'system' as 'system' | 'dark' | 'light', shouldUseDarkColors: true };
  const save = vi.fn();
  expect(handleSetTheme({ senderFrame: main } as never, win as unknown as BrowserWindow, 'light', { nativeTheme, save, isAppUrl: isAppUrl0 })).toBe(true);
  expect(nativeTheme.themeSource).toBe('light');
  expect(win.setBackgroundColor).toHaveBeenLastCalledWith(THEMES.light.bg);
  expect(save).toHaveBeenLastCalledWith('light');
  nativeTheme.shouldUseDarkColors = true;
  handleSetTheme({ senderFrame: main } as never, win as unknown as BrowserWindow, 'system', { nativeTheme, save, isAppUrl: isAppUrl0 });
  expect(nativeTheme.themeSource).toBe('system');
  expect(win.setBackgroundColor).toHaveBeenLastCalledWith(THEMES.dark.bg);
});

test('set-theme refuses invalid values, child frames and a missing window', () => {
  const win = fakeWin();
  const nativeTheme = { themeSource: 'system' as 'system' | 'dark' | 'light', shouldUseDarkColors: true };
  const save = vi.fn();
  const child = { processId: 1, routingId: 3, parent: main };
  expect(handleSetTheme({ senderFrame: main } as never, win as unknown as BrowserWindow, 'sepia', { nativeTheme, save, isAppUrl: isAppUrl0 })).toBe(false);
  expect(handleSetTheme({ senderFrame: child } as never, win as unknown as BrowserWindow, 'dark', { nativeTheme, save, isAppUrl: isAppUrl0 })).toBe(false);
  expect(handleSetTheme({ senderFrame: main } as never, undefined, 'dark', { nativeTheme, save, isAppUrl: isAppUrl0 })).toBe(false);
  expect(nativeTheme.themeSource).toBe('system');
  expect(save).not.toHaveBeenCalled();
  expect(win.setBackgroundColor).not.toHaveBeenCalled();
});

test('set-theme ignores an unchanged value and refuses a foreign origin', () => {
  const win = fakeWin();
  const nativeTheme = { themeSource: 'light' as 'system' | 'dark' | 'light', shouldUseDarkColors: false };
  const save = vi.fn();
  const deps = { nativeTheme, save, isAppUrl: isAppUrl0 };
  expect(handleSetTheme({ senderFrame: main } as never, win as unknown as BrowserWindow, 'light', deps)).toBe(true);
  expect(save).not.toHaveBeenCalled();
  expect(win.setBackgroundColor).not.toHaveBeenCalled();
  const foreign = { ...main, url: 'https://evil.example/' };
  expect(handleSetTheme({ senderFrame: foreign } as never, win as unknown as BrowserWindow, 'dark', deps)).toBe(false);
  expect(nativeTheme.themeSource).toBe('light');
});

test('isAppUrl accepts file: and the dev server origin only', () => {
  expect(isAppUrl('file:///x/index.html', undefined)).toBe(true);
  expect(isAppUrl('http://localhost:5173/a', 'http://localhost:5173/')).toBe(true);
  expect(isAppUrl('http://localhost:5174/', 'http://localhost:5173/')).toBe(false);
  expect(isAppUrl('http://localhost:5173/', undefined)).toBe(false);
  expect(isAppUrl('https://evil.example/', 'http://localhost:5173/')).toBe(false);
  expect(isAppUrl('not a url', undefined)).toBe(false);
});

test('theme saver debounces, last value wins, and flush writes a pending value', async () => {
  vi.useFakeTimers();
  const write = vi.fn().mockResolvedValue(undefined);
  const saver = createThemeSaver('f.json', 250, write);
  saver.save('dark'); saver.save('light');
  vi.advanceTimersByTime(249);
  expect(write).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(write).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledWith('f.json', 'light');
  saver.save('dark');
  await saver.flush();
  expect(write).toHaveBeenLastCalledWith('f.json', 'dark');
  await saver.flush();
  expect(write).toHaveBeenCalledTimes(2);
});

test('watchSystemTheme updates the background only for system and unsubscribes on close', () => {
  const handlers = new Map<string, () => void>();
  const nativeTheme = {
    themeSource: 'system' as 'system' | 'dark' | 'light', shouldUseDarkColors: true,
    on: vi.fn((e: string, h: () => void) => { handlers.set(e, h); }),
    removeListener: vi.fn((e: string, h: () => void) => { if (handlers.get(e) === h) handlers.delete(e); }),
  };
  const win = { ...fakeWin(), once: vi.fn((e: string, h: () => void) => { handlers.set(`win:${e}`, h); }) };
  watchSystemTheme(win as unknown as BrowserWindow, nativeTheme);
  handlers.get('updated')!();
  expect(win.setBackgroundColor).toHaveBeenLastCalledWith(THEMES.dark.bg);
  nativeTheme.themeSource = 'light';
  win.setBackgroundColor.mockClear();
  handlers.get('updated')!();
  expect(win.setBackgroundColor).not.toHaveBeenCalled();
  handlers.get('win:closed')!();
  expect(handlers.has('updated')).toBe(false);
});
