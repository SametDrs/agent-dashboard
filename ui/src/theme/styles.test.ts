import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { fontDeclarations, hexLiterals, rawColorLiterals, legacyVars, monoSelectors, outlineRemovals, rawColors, rawDurations, rawRadii } from './cssAudit';

const UI = fileURLToPath(new URL('..', import.meta.url));
const read = (rel: string) => readFileSync(join(UI, rel), 'utf8').replace(/\r\n/g, '\n');
const STYLES = read('styles.css');

/** The only selectors allowed to use the mono font: code, diffs, tool lines, paths, ids, kbd, tabular numbers. */
const MONO_SELECTORS = [
  '.mono', 'code', 'kbd', 'pre', '.diff', '.files', '.tool', '.cline',
  '.approval .asummary', '.approval-detail', '.ashell-cmd', '.ashell-meta',
  'table.tv', '.row span:last-child', '.stats b',
  // transcript body of the session viewer (raw CLI output)
  '.tbody',
];

const monoAllowed = (s: string) => MONO_SELECTORS.some((p) => s === p || s.endsWith(` ${p}`));

/**
 * Files that may hold raw colors:
 * - theme/tokens.ts: the one token source.
 * - mascots.ts: pixel mascot art, fixed per provider and theme-independent.
 * - office/render.ts, office/assets/: canvas art and atlas overlays; the office canvas renders the same in both themes.
 */
const HEX_ALLOW = ['mascots.ts', 'office/render.ts', 'office/assets/', 'theme/tokens.ts'];
/** The audit itself lists the CSS color names it looks for. */
const RAW_ALLOW = [...HEX_ALLOW, 'theme/cssAudit.ts'];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sources(full);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : [];
  });
}

describe('cssAudit', () => {
  it('rawColors finds hex and rgb but not transparent', () => {
    const css = 'a{color:#fff;background:rgba(0,0,0,.5);border-color:transparent}\nb{color:currentColor;fill:inherit;outline:1px solid red}';
    expect(rawColors(css).map((f) => f.value)).toEqual(['#fff', 'rgba(', 'red']);
    expect(rawColors(css)[2].line).toBe(2);
  });

  it('rawColors skips white-space, custom properties, ids and comments', () => {
    const css = '#add{white-space:nowrap;--x:#000}\n/* #fff */\nc{background:hsl(0 0% 0%);color:white}';
    expect(rawColors(css)).toEqual([{ line: 3, value: 'hsl(' }, { line: 3, value: 'white' }]);
  });

  it('fontDeclarations reads font-family and the family part of font', () => {
    const css = 'a{font:600 12px/1.5 var(--font-mono)}\nb{font-family:Inter,sans-serif}\nc{font:inherit}\nd{font:var(--text-md)/var(--leading-normal) var(--font-ui)}';
    expect(fontDeclarations(css)).toEqual([
      { line: 1, selector: 'a', value: 'var(--font-mono)' },
      { line: 2, selector: 'b', value: 'Inter,sans-serif' },
      { line: 3, selector: 'c', value: 'inherit' },
      { line: 4, selector: 'd', value: 'var(--font-ui)' },
    ]);
  });

  it('monoSelectors lists every selector of a rule that uses the mono font, inside media blocks too', () => {
    const css = 'a,.b c{font:11px var(--font-mono)}\n@media (max-width:9px){pre{font-family:var(--font-mono)}}\nd{font-family:var(--font-ui)}';
    expect(monoSelectors(css)).toEqual(['a', '.b c', 'pre']);
  });

  it('legacyVars finds alias names but not --color-* tokens', () => {
    expect(legacyVars('a{color:var(--muted);background:var(--color-bg);font-family:var(--mono)}')).toEqual(['muted', 'mono']);
  });

  it('outlineRemovals flags outline none/0 without a focus-visible replacement', () => {
    const css = 'a{outline:none}\nb:focus:not(:focus-visible){outline:none}\n.c:focus{outline:0}\n.c:focus-visible{outline:2px solid var(--color-focus)}\n.d{outline:2px solid var(--color-focus)}\n.e{outline:0;color:inherit}';
    expect(outlineRemovals(css)).toEqual([{ line: 1, selector: 'a' }, { line: 6, selector: '.e' }]);
  });

  it('outlineRemovals catches zero lengths, !important and transparent outlines', () => {
    const css = ['a{outline:0px}', 'b{outline:none!important}', 'c{outline:none !important}', 'd{outline:transparent}', 'e{outline-color:transparent}',
      'f{outline:2px solid transparent}', 'g{outline:2px solid var(--color-focus)}', 'h{outline-color:var(--color-focus)}', 'i{outline-width:0em}'].join(String.fromCharCode(10));
    expect(outlineRemovals(css).map((f) => f.selector)).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'i']);
  });

  it('rawRadii flags radius values that are not tokens, 50% or inherit', () => {
    const css = 'a{border-radius:var(--radius-md)}\nb{border-radius:50%}\nc{border-radius:8px}\nd{border-top-left-radius:inherit;border-radius:var(--radius-lg) var(--radius-lg) 0 0}\ne{border-radius:inherit}';
    expect(rawRadii(css)).toEqual([{ line: 3, value: '8px' }, { line: 4, value: '0' }, { line: 4, value: '0' }]);
  });

  it('rawDurations flags transition and animation times that are not motion tokens or 0s', () => {
    const css = 'a{transition:.15s}\nb{transition:opacity var(--motion-fast) var(--ease),color 0s}\nc{animation:p 1.4s infinite}\nd{animation:bob var(--motion-bob) steps(2) infinite;animation-duration:0s}\ne{transition-delay:200ms;--dv-x:.3s}\nf{animation:none;transition:none}';
    expect(rawDurations(css)).toEqual([{ line: 1, value: '.15s' }, { line: 3, value: '1.4s' }, { line: 5, value: '200ms' }]);
  });

  it('rawColors flags every CSS named color and color function', () => {
    const css = 'a{color:gray;background:orange}\nb{color:hwb(1 2% 3%);border-color:oklch(1 2 3)}\nc{color:lab(1 2 3);fill:lch(1 2 3)}\nd{color:color(srgb 1 0 0);stroke:oklab(1 2 3)}\ne{color:rebeccapurple;outline-color:CornflowerBlue}\nf{color:transparent;fill:currentColor;stroke:inherit;background:var(--color-bg)}';
    expect(rawColors(css).map((f) => `${f.line}:${f.value.toLowerCase()}`)).toEqual([
      '1:gray', '1:orange', '2:hwb(', '2:oklch(', '3:lab(', '3:lch(', '4:color(', '4:oklab(', '5:rebeccapurple', '5:cornflowerblue',
    ]);
  });

  it('rawColorLiterals finds raw colors inside ts/tsx string literals only', () => {
    const src = "const a = { color: 'rgb(1, 2, 3)' }; const b = \"hsl(1 2% 3%)\"; const c = `gray`; const red = 1; const d = 'tomato'; const e = 'var(--color-text)'; const f = 'deferred'; const g = { background: '#abc' };";
    expect(rawColorLiterals(src).map((v) => v.toLowerCase())).toEqual(['rgb(', 'hsl(', 'gray', 'tomato', '#abc']);
  });

  it('rawColorLiterals ignores words in ordinary strings, JSX text and comments', () => {
    const src = [
      "const plan = 'Gold plan'; const cls = 'btn red'; const id = '#add'; const blue = 'is blue now';",
      "// Don't use red here",
      "/* it's 'tomato' */",
      "export const X = () => <p className=\"note\">Don't pick red</p>;",
      "const y = 'ok';",
    ].join(String.fromCharCode(10));
    expect(rawColorLiterals(src)).toEqual([]);
  });

  it('rawColorLiterals finds raw colors in style contexts and whole color values', () => {
    const src = [
      "export const X = () => <div style={{ border: '1px solid red', boxShadow: `0 0 2px ${'black'}` }}><svg><path fill=\"#123456\" /></svg></div>;",
      "ctx.fillStyle = 'gold'; const c = '#a1b2c3'; const d = { borderColor: 'navy' };",
    ].join(String.fromCharCode(10));
    expect(rawColorLiterals(src)).toEqual(['red', 'black', '#123456', 'gold', '#a1b2c3', 'navy']);
  });

  it('hexLiterals finds hex colors but not entities', () => {
    expect(hexLiterals("const c = '#d97757'; const d = \"#fff\"; const e = '&#123;';")).toEqual(['#d97757', '#fff']);
  });
});

describe('terminal styles', () => {
  it('tab labels ellipsize with a max width and a hidden scrollbar', () => {
    expect(STYLES).toMatch(/\.pty-tab\{[^}]*max-width:[^}]*\}/);
    expect(STYLES).toMatch(/\.pty-tab-title\{[^}]*text-overflow:ellipsis[^}]*\}/);
    expect(STYLES).toMatch(/\.pty-tabs\{[^}]*scrollbar-width:none[^}]*\}/);
  });
  it('themes the xterm viewport background with the terminal token', () => {
    expect(STYLES).toMatch(/\.pty-host \.xterm-viewport\{[^}]*background-color:var\(--color-term-bg\)/);
  });
});

describe('styles.css', () => {
  it('styles.css has no raw colors', () => {
    expect(rawColors(STYLES)).toEqual([]);
  });

  it('styles.css uses no legacy token names', () => {
    expect(legacyVars(STYLES)).toEqual([]);
  });

  it('every font family comes from --font-ui or --font-mono', () => {
    const bad = fontDeclarations(STYLES).filter((f) => !['var(--font-ui)', 'var(--font-mono)', 'inherit'].includes(f.value));
    expect(bad).toEqual([]);
    expect(STYLES).toMatch(/body\{[^}]*font:var\(--text-md\)\/var\(--leading-normal\) var\(--font-ui\)/);
  });

  it('mono is used only by the pinned selectors', () => {
    const used = monoSelectors(STYLES);
    expect(used).toContain('.mono');
    expect(used.filter((s) => !monoAllowed(s))).toEqual([]);
    expect(STYLES).toMatch(/\.mono\{font-family:var\(--font-mono\);font-variant-numeric:tabular-nums\}/);
  });

  it('global focus-visible ring uses --color-focus', () => {
    expect(STYLES).toMatch(/(^|\n)\s*:focus-visible\{outline:2px solid var\(--color-focus\);outline-offset:2px\}/);
    // Ad-hoc focus colors are gone.
    expect(STYLES).not.toMatch(/outline:2px solid var\(--color-(?!focus\))/);
  });

  it('no outline removal without a focus-visible replacement', () => {
    expect(outlineRemovals(STYLES)).toEqual([]);
  });

  it('no raw transition or animation durations', () => {
    expect(rawDurations(STYLES)).toEqual([]);
  });

  it('reduced motion zeroes transitions', () => {
    const block = STYLES.match(/@media \(prefers-reduced-motion: ?reduce\)\{([\s\S]*?)\}\s*\}/);
    expect(block, 'reduced-motion block').not.toBeNull();
    expect(block![1]).toMatch(/\*,\s*\*::before,\s*\*::after\{[^}]*transition-duration:0s!important/);
    expect(block![1]).toMatch(/animation-duration:0s!important/);
  });

  it('micro-interactions use motion tokens', () => {
    for (const re of [/(^|\n)\s*\.btn\{[^}]*transition:[^};]*var\(--motion-fast\) var\(--ease\)/, /\.shade\{[^}]*transition:[^};]*var\(--motion-normal\)/,
      /\.toast\{[^}]*transition:[^};]*var\(--motion-normal\)/]) expect(STYLES).toMatch(re);
  });

  it('border radii come from tokens', () => {
    expect(rawRadii(STYLES)).toEqual([]);
  });

  it('button variants exist', () => {
    for (const re of [
      /(^|\n)\s*\.btn\{[^}]*min-height:var\(--control-h\)[^}]*border-radius:var\(--radius-md\)[^}]*font:var\(--text-sm\)\/1 var\(--font-ui\)/,
      /\.btn\.primary\{[^}]*background:var\(--color-accent\)[^}]*color:var\(--color-on-accent\)/,
      /\.btn-danger\{/, /\.btn\.ghost\{/, /\.btn\.sm\{[^}]*height:var\(--control-h-compact\)/,
      /\.btn:disabled,\.btn\[aria-disabled="true"\]\{[^}]*opacity/,
      /\.btn\.on,\.btn\[aria-pressed="true"\]\{/,
    ]) expect(STYLES).toMatch(re);
  });

  it('tokens.css has no legacy alias block', () => {
    const tokens = read('theme/tokens.css');
    expect(tokens).not.toContain('legacy');
    for (const name of ['bg', 'panel', 'line', 'muted', 'dim', 'warn', 'mono']) expect(tokens).not.toContain(`--${name}:`);
  });

  it('no hex literals in ui/src .tsx files outside the allowlist', () => {
    const found: string[] = [];
    for (const file of sources(UI)) {
      const rel = relative(UI, file).replace(/\\/g, '/');
      if (HEX_ALLOW.some((a) => rel === a || rel.startsWith(a))) continue;
      for (const hex of hexLiterals(readFileSync(file, 'utf8'))) found.push(`${rel}: ${hex}`);
    }
    expect(found).toEqual([]);
  });

  it('no raw colors in ui/src ts/tsx string literals outside the allowlist', () => {
    const found: string[] = [];
    for (const file of sources(UI)) {
      const rel = relative(UI, file).replace(/\\/g, '/');
      if (RAW_ALLOW.some((a) => rel === a || rel.startsWith(a)) || /\.test\.tsx?$/.test(rel)) continue;
      for (const raw of rawColorLiterals(readFileSync(file, 'utf8'))) found.push(`${rel}: ${raw}`);
    }
    expect(found).toEqual([]);
  });

  it('no legacy token names in ui/src sources', () => {
    const found: string[] = [];
    for (const file of sources(UI)) {
      const src = readFileSync(file, 'utf8');
      for (const name of legacyVars(src)) found.push(`${relative(UI, file)}: --${name}`);
      if (/var\(--\$\{/.test(src)) found.push(`${relative(UI, file)}: var(--\${…})`);
    }
    expect(found).toEqual([]);
  });
});
