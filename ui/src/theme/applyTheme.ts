import { useEffect, useLayoutEffect, useState } from 'react';
import type { ThemePref } from '@shared/types';
import type { ThemeName } from './tokens';
import { useMediaQuery } from './useMediaQuery';

// `ad.theme` (pre-phase) held the resolved theme, not the preference; a new key avoids reading it as one.
const CACHE_KEY = 'ad.themePref';

export function resolveTheme(pref: ThemePref, prefersDark: boolean): ThemeName {
  if (pref === 'system') return prefersDark ? 'dark' : 'light';
  return pref;
}

/** Sets `data-theme` and `color-scheme` on the root. */
export function applyTheme(theme: ThemeName, root: HTMLElement = document.documentElement): void {
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
}

function isThemePref(value: unknown): value is ThemePref {
  return value === 'system' || value === 'dark' || value === 'light';
}

/** The preference cached by the last settings, else 'system'. */
export function cachedThemePref(): ThemePref {
  try {
    const value = localStorage.getItem(CACHE_KEY);
    return isThemePref(value) ? value : 'system';
  } catch {
    return 'system';
  }
}

function cacheThemePref(pref: ThemePref): void {
  try {
    localStorage.setItem(CACHE_KEY, pref);
  } catch {
    // Storage may be unavailable; the theme still applies for this session.
  }
}

/** The theme for the first paint: the cached preference, `system` resolved through matchMedia (dark without it). */
export function cachedTheme(): ThemeName {
  const pref = cachedThemePref();
  const media = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)') : undefined;
  return resolveTheme(pref, media ? media.matches : true);
}

/** Resolves and applies the theme. Uses the cached preference until settings arrive, then caches and sends the new one. */
export function useAppliedTheme(pref: ThemePref | undefined): ThemeName {
  const prefersDark = useMediaQuery('(prefers-color-scheme: dark)');
  const [cached] = useState(cachedTheme);
  const [cachedPref] = useState(cachedThemePref);
  // Before useMediaQuery has run once, keep the startup resolution.
  const theme = pref === undefined
    ? (cachedPref === 'system' && typeof window.matchMedia === 'function' ? resolveTheme('system', prefersDark) : cached)
    : resolveTheme(pref, prefersDark);
  useLayoutEffect(() => { applyTheme(theme); }, [theme]);
  useEffect(() => {
    if (pref === undefined) return;
    cacheThemePref(pref);
    window.core?.setTheme?.(pref);
  }, [pref]);
  return theme;
}
