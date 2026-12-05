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
    for (const pair of CONTRAST_PAIRS.filter((p) => p.min === min)) {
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

  it('tokensCss keeps the legacy aliases', () => {
    const css = tokensCss();
    for (const [legacy, token] of [
      ['bg', 'color-bg'], ['panel', 'color-surface'], ['panel2', 'color-surface-2'], ['line', 'color-border'],
      ['text', 'color-text'], ['muted', 'color-text-muted'], ['dim', 'color-text-subtle'], ['claude', 'color-claude'],
      ['codex', 'color-codex'], ['agy', 'color-agy'], ['warn', 'color-warning'], ['err', 'color-danger'],
      ['run', 'color-success'], ['done', 'color-info'], ['mono', 'font-mono'],
    ]) {
      expect(css).toContain(`--${legacy}:var(--${token});`);
    }
    expect(css).toContain(':root[data-theme="light"]{');
    expect(css).toContain('color-scheme:dark');
    expect(css).toContain('color-scheme:light');
    expect(tokensCss()).toBe(css);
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
