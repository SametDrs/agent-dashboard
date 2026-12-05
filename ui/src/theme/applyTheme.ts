import { useLayoutEffect, useState } from 'react';
import type { ThemePref } from '@shared/types';
import type { ThemeName } from './tokens';
import { useMediaQuery } from './useMediaQuery';

const CACHE_KEY = 'ad.theme';

export function resolveTheme(pref: ThemePref, prefersDark: boolean): ThemeName {
  if (pref === 'system') return prefersDark ? 'dark' : 'light';
  return pref;
}

/** Sets `data-theme` and `color-scheme` on the root and caches the theme for the next first paint. */
export function applyTheme(theme: ThemeName, root: HTMLElement = document.documentElement): void {
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
  try {
    localStorage.setItem(CACHE_KEY, theme);
  } catch {
    // Storage may be unavailable; the theme still applies for this session.
  }
}

/** The theme cached by the last `applyTheme`, else 'dark'. */
export function cachedTheme(): ThemeName {
  try {
    const value = localStorage.getItem(CACHE_KEY);
    return value === 'light' || value === 'dark' ? value : 'dark';
  } catch {
    return 'dark';
  }
}

/** Resolves and applies the theme. Keeps the cached theme until settings arrive. */
export function useAppliedTheme(pref: ThemePref | undefined): ThemeName {
  const prefersDark = useMediaQuery('(prefers-color-scheme: dark)');
  const [cached] = useState(cachedTheme);
  const theme = pref === undefined ? cached : resolveTheme(pref, prefersDark);
  useLayoutEffect(() => { applyTheme(theme); }, [theme]);
  return theme;
}
