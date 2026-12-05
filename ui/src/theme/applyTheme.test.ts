// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ThemePref } from '@shared/types';
import { applyTheme, cachedTheme, resolveTheme, useAppliedTheme } from './applyTheme';

type Listener = () => void;

function fakeMatchMedia(initial: boolean) {
  const listeners = new Set<Listener>();
  const list = {
    matches: initial,
    media: '(prefers-color-scheme: dark)',
    addEventListener: (_: string, fn: Listener) => { listeners.add(fn); },
    removeEventListener: (_: string, fn: Listener) => { listeners.delete(fn); },
  };
  vi.stubGlobal('matchMedia', vi.fn(() => list));
  return {
    set(value: boolean) { list.matches = value; for (const fn of listeners) fn(); },
    listeners,
  };
}

let store: Map<string, string>;
function memoryStorage() {
  store = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
  });
}
function brokenStorage() {
  const fail = () => { throw new Error('denied'); };
  vi.stubGlobal('localStorage', { getItem: fail, setItem: fail, removeItem: fail });
}

beforeEach(() => {
  memoryStorage();
  delete document.documentElement.dataset.theme;
  document.documentElement.style.colorScheme = '';
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('theme', () => {
  it('resolveTheme maps system by preference and keeps manual choices', () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
    expect(resolveTheme('light', true)).toBe('light');
  });

  it('applyTheme sets data-theme, color-scheme and the cache', () => {
    applyTheme('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.documentElement.style.colorScheme).toBe('light');
    expect(store.get('ad.theme')).toBe('light');
    const el = document.createElement('div');
    applyTheme('dark', el);
    expect(el.getAttribute('data-theme')).toBe('dark');
    expect(el.style.colorScheme).toBe('dark');
    expect(store.get('ad.theme')).toBe('dark');
  });

  it('cached theme is applied before the first render', () => {
    expect(cachedTheme()).toBe('dark');
    localStorage.setItem('ad.theme', 'light');
    expect(cachedTheme()).toBe('light');
    localStorage.setItem('ad.theme', 'sepia');
    expect(cachedTheme()).toBe('dark');
    brokenStorage();
    expect(cachedTheme()).toBe('dark');
    expect(() => applyTheme('light')).not.toThrow();
    expect(document.documentElement.dataset.theme).toBe('light');
    memoryStorage();
    // Before settings arrive the hook keeps the cached theme.
    localStorage.setItem('ad.theme', 'light');
    fakeMatchMedia(true);
    const { result } = renderHook(() => useAppliedTheme(undefined));
    expect(result.current).toBe('light');
    expect(document.documentElement.dataset.theme).toBe('light');
  });

  it('system follows prefers-color-scheme changes', () => {
    const media = fakeMatchMedia(true);
    const { result, unmount } = renderHook(() => useAppliedTheme('system'));
    expect(result.current).toBe('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    act(() => media.set(false));
    expect(result.current).toBe('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(store.get('ad.theme')).toBe('light');
    act(() => media.set(true));
    expect(result.current).toBe('dark');
    unmount();
    expect(media.listeners.size).toBe(0);
  });

  it('manual theme ignores the OS preference', () => {
    const media = fakeMatchMedia(true);
    const { result, rerender } = renderHook(({ pref }: { pref: ThemePref }) => useAppliedTheme(pref), { initialProps: { pref: 'light' as ThemePref } });
    expect(result.current).toBe('light');
    act(() => media.set(false));
    act(() => media.set(true));
    expect(result.current).toBe('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    rerender({ pref: 'dark' });
    act(() => media.set(false));
    expect(result.current).toBe('dark');
  });

  it('useMediaQuery returns false without matchMedia', () => {
    vi.stubGlobal('matchMedia', undefined);
    const { result } = renderHook(() => useAppliedTheme('system'));
    expect(result.current).toBe('light');
  });
});
