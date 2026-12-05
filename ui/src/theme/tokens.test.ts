import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  COLOR_KEYS,
  CONTRAST_PAIRS,
  SCALE,
  SHADOWS,
  THEME_NAMES,
  THEMES,
  contrastRatio,
  tokensCss,
  type ContrastPair,
  type ThemeName,
} from './tokens';

const HEX = /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/i;

function failures(min: 4.5 | 3): string[] {
  const out: string[] = [];
  for (const theme of THEME_NAMES) {
    for (const pair of CONTRAST_PAIRS.filter(p => p.min === min && (!p.theme || p.theme === theme))) {
      const ratio = ratioOf(theme, pair);
      if (ratio < pair.min) {
        out.push(`${theme}: ${pair.fg} on ${pair.bg}${pair.over ? ` over ${pair.over}` : ''} = ${ratio.toFixed(2)} (< ${pair.min})`);
      }
    }
  }
  return out;
}

function ratioOf(theme: ThemeName, pair: ContrastPair): number {
  const c = THEMES[theme];
  return contrastRatio(c[pair.fg], c[pair.bg], pair.over ? c[pair.over] : undefined);
}

it('terminal colors exist in both themes and meet their pairs', () => {
  const colors = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
  for (const theme of THEME_NAMES) {
    const palette: Record<string, string> = THEMES[theme];
    for (const key of ['bg', 'fg', 'cursor', 'selection', ...colors, ...colors.map(c => 'bright-' + c)]) {
      expect(palette['term-' + key]).toMatch(HEX);
      if (['bg', 'cursor', 'selection', ...(theme === 'dark' ? ['black'] : ['white', 'bright-white'])].includes(key)) continue;
      expect(contrastRatio(palette['term-' + key], palette['term-bg'])).toBeGreaterThanOrEqual(key === 'fg' ? 4.5 : 3);
    }
  }
});

describe('design tokens', () => {
  it('contrastRatio of black on white is 21 and of a color on itself is 1', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#ffffff', '#000000')).toBeCloseTo(21, 5);
    expect(contrastRatio('#6d8cff', '#6d8cff')).toBeCloseTo(1, 5);
  });

  it('contrastRatio composites a translucent background', () => {
    // 128/255 black over white is exactly #7f7f7f (sRGB blend).
    const composite = contrastRatio('#000000', '#00000080', '#ffffff');
    const grey = contrastRatio('#000000', '#7f7f7f');
    expect(composite).toBeCloseTo(grey, 5);
    // A fully transparent background shows the base.
    expect(contrastRatio('#000000', '#00000000', '#ffffff')).toBeCloseTo(21, 5);
    // A translucent foreground blends into the background.
    expect(contrastRatio('#ffffff00', '#000000')).toBeCloseTo(1, 5);
  });

  it('every theme defines every color key as hex', () => {
    for (const theme of THEME_NAMES) {
      expect(Object.keys(THEMES[theme]).sort()).toEqual([...COLOR_KEYS].sort());
      for (const key of COLOR_KEYS) {
        expect(THEMES[theme][key], `${theme}.${key}`).toMatch(HEX);
      }
    }
  });

  it('text-muted stands out from text-subtle in both themes', () => {
    for (const theme of THEME_NAMES) {
      const c = THEMES[theme];
      const muted = contrastRatio(c['text-muted'], c.surface);
      const subtle = contrastRatio(c['text-subtle'], c.surface);
      expect(muted / subtle, theme).toBeGreaterThan(1.2);
    }
  });

  it('every text pair meets 4.5:1 in both themes', () => {
    expect(CONTRAST_PAIRS.some((p) => p.min === 4.5)).toBe(true);
    expect(failures(4.5)).toEqual([]);
  });

  it('every non-text pair meets 3:1 in both themes', () => {
    expect(CONTRAST_PAIRS.some((p) => p.min === 3)).toBe(true);
    expect(failures(3)).toEqual([]);
  });

  it('tokens.css matches tokensCss()', () => {
    const file = readFileSync(fileURLToPath(new URL('./tokens.css', import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
    expect(file, 'tokens.css is stale: run npm run tokens').toBe(tokensCss());
  });

  it('tokensCss has theme blocks and no legacy aliases', () => {
    const css = tokensCss();
    expect(css).not.toContain('legacy');
    expect(css).not.toMatch(/--(?:panel|panel2|line|muted|dim|warn|err|run|done|mono):/);
    expect(css).toContain(':root[data-theme="light"]{');
    expect(css).toContain('color-scheme:dark');
    expect(css).toContain('color-scheme:light');
    expect(tokensCss()).toBe(css);
  });

  it('every pair with a translucent bg names its base', () => {
    const missing: string[] = [];
    for (const theme of THEME_NAMES) {
      for (const pair of CONTRAST_PAIRS) {
        if (THEMES[theme][pair.bg].length === 9 && !pair.over) missing.push(`${theme}: ${pair.fg} on ${pair.bg}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('pairs cover real text uses: accent, status on bg, subtle on surface-3, office accent', () => {
    const has = (fg: string, bg: string) => CONTRAST_PAIRS.some((p) => p.fg === fg && p.bg === bg);
    for (const [fg, bg] of [
      ['accent', 'bg'], ['accent', 'surface'], ['text-subtle', 'surface-3'],
      ['office-accent', 'office-bg'], ['office-accent', 'office-surface'], ['office-accent', 'office-surface-2'],
      ['office-text', 'office-surface-2'], ['danger', 'office-surface'],
      ['success', 'bg'], ['warning', 'bg'], ['danger', 'bg'], ['info', 'bg'],
    ]) expect(has(fg, bg), `${fg} on ${bg}`).toBe(true);
  });

  it('scale and shadows cover both themes', () => {
    for (const theme of THEME_NAMES) {
      expect(Object.keys(SHADOWS[theme]).sort()).toEqual(['1', '2', '3']);
    }
    expect(SCALE.font.ui).toContain('Segoe UI Variable Text');
    expect(SCALE.font.mono).toContain('Cascadia Mono');
    const css = tokensCss();
    for (const name of ['--font-ui', '--font-mono', '--text-2xl', '--leading-relaxed', '--weight-semibold', '--space-0', '--space-8',
      '--radius-pill', '--control-h', '--control-h-compact', '--motion-fast', '--motion-normal', '--ease', '--z-modal', '--shadow-3']) {
      expect(css).toContain(`${name}:`);
    }
  });
});
