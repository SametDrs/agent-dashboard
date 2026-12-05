// The only place where design token values live. `npm run tokens` writes tokens.css from here.

export type ThemeName = 'dark' | 'light';
export const THEME_NAMES: readonly ThemeName[] = ['dark', 'light'];

export const COLOR_KEYS = [
  'bg', 'surface', 'surface-2', 'surface-3', 'sunken',
  'border', 'border-strong',
  'text', 'text-muted', 'text-subtle',
  'accent', 'on-accent', 'focus',
  'success', 'warning', 'danger', 'info',
  'success-bg', 'warning-bg', 'danger-bg', 'info-bg', 'on-warning',
  'claude', 'codex', 'agy',
  'diff-add', 'diff-del', 'diff-hunk',
  'overlay',
  'term-bg', 'term-fg', 'term-cursor', 'term-selection', 'term-black',
  'term-red', 'term-green', 'term-yellow', 'term-blue', 'term-magenta',
  'term-cyan', 'term-white', 'term-bright-black', 'term-bright-red', 'term-bright-green',
  'term-bright-yellow', 'term-bright-blue', 'term-bright-magenta', 'term-bright-cyan', 'term-bright-white',
  'office-bg', 'office-surface', 'office-surface-2', 'office-border', 'office-text', 'office-text-muted',
  'office-accent', 'office-notice-bg', 'office-notice-text',
] as const;
export type ColorKey = typeof COLOR_KEYS[number];

export const THEMES: Record<ThemeName, Record<ColorKey, string>> = {
  dark: {
    bg: '#0b0d12',
    surface: '#12151c',
    'surface-2': '#171b24',
    'surface-3': '#222836',
    sunken: '#07090c',
    border: '#232836',
    'border-strong': '#687083',
    text: '#e6e8ee',
    'text-muted': '#a3aabb',
    'text-subtle': '#888fa2',
    accent: '#38bdf8',
    'on-accent': '#0b0d12',
    focus: '#38bdf8',
    success: '#22c55e',
    warning: '#f5a524',
    danger: '#f25c6a',
    info: '#38bdf8',
    'success-bg': '#22c55e22',
    'warning-bg': '#f5a52422',
    'danger-bg': '#f04c5c22',
    'info-bg': '#38bdf822',
    'on-warning': '#0b0d12',
    claude: '#d97757',
    codex: '#6d8cff',
    agy: '#e6d3a8',
    'diff-add': '#4ade80',
    'diff-del': '#f87171',
    'diff-hunk': '#7aa2f7',
    overlay: '#000000cc',
    'term-bg': '#07090c',
    'term-fg': '#e6e8ee',
    'term-cursor': '#38bdf8',
    'term-selection': '#38bdf855',
    'term-black': '#7b8296',
    'term-red': '#f25c6a',
    'term-green': '#22c55e',
    'term-yellow': '#f5a524',
    'term-blue': '#6d8cff',
    'term-magenta': '#c291eb',
    'term-cyan': '#38bdf8',
    'term-white': '#c8cbd4',
    'term-bright-black': '#888fa2',
    'term-bright-red': '#f87171',
    'term-bright-green': '#4ade80',
    'term-bright-yellow': '#ffd36b',
    'term-bright-blue': '#7aa2f7',
    'term-bright-magenta': '#e2b6ff',
    'term-bright-cyan': '#75dcf7',
    'term-bright-white': '#ffffff',
    'office-bg': '#151310',
    'office-surface': '#211b17',
    'office-surface-2': '#2a231d',
    'office-border': '#5f4d3e',
    'office-text': '#f2e7d6',
    'office-text-muted': '#c8b6a3',
    'office-accent': '#ffd36b',
    'office-notice-bg': '#5a2f2bee',
    'office-notice-text': '#fff0cd',
  },
  light: {
    bg: '#f5f6f8',
    surface: '#ffffff',
    'surface-2': '#eef0f3',
    'surface-3': '#e2e5ea',
    sunken: '#fafbfc',
    border: '#d5d9e0',
    'border-strong': '#7a8293',
    text: '#161a22',
    'text-muted': '#474e5e',
    'text-subtle': '#5a6172',
    accent: '#1d64c8',
    'on-accent': '#ffffff',
    focus: '#1d64c8',
    success: '#13733a',
    warning: '#8a5300',
    danger: '#b8233a',
    info: '#0b67a0',
    'success-bg': '#13733a1a',
    'warning-bg': '#c27a001f',
    'danger-bg': '#b8233a1a',
    'info-bg': '#0b67a01a',
    'on-warning': '#ffffff',
    claude: '#a84a26',
    codex: '#3a58d0',
    agy: '#6e5a2e',
    'diff-add': '#13733a',
    'diff-del': '#b42318',
    'diff-hunk': '#3552bf',
    overlay: '#0f121880',
    'term-bg': '#fafbfc',
    'term-fg': '#161a22',
    'term-cursor': '#1d64c8',
    'term-selection': '#1d64c840',
    'term-black': '#161a22',
    'term-red': '#b42318',
    'term-green': '#13733a',
    'term-yellow': '#8a5300',
    'term-blue': '#3552bf',
    'term-magenta': '#843c98',
    'term-cyan': '#096f78',
    'term-white': '#4a5163',
    'term-bright-black': '#5a6172',
    'term-bright-red': '#b8233a',
    'term-bright-green': '#188048',
    'term-bright-yellow': '#956200',
    'term-bright-blue': '#1d64c8',
    'term-bright-magenta': '#964aa5',
    'term-bright-cyan': '#0b7990',
    'term-bright-white': '#2b303b',
    'office-bg': '#ede4d8',
    'office-surface': '#faf5ee',
    'office-surface-2': '#efe6da',
    'office-border': '#a8927c',
    'office-text': '#2e2620',
    'office-text-muted': '#5f4d3e',
    'office-accent': '#8a5c00',
    'office-notice-bg': '#fbe1d9ee',
    'office-notice-text': '#5a2f2b',
  },
};

export const SHADOWS: Record<ThemeName, Record<'1' | '2' | '3', string>> = {
  dark: {
    '1': '0 1px 2px #00000066',
    '2': '0 4px 16px #00000077',
    '3': '0 12px 40px #000000aa',
  },
  light: {
    '1': '0 1px 2px #1018281a',
    '2': '0 4px 16px #10182824',
    '3': '0 12px 40px #10182833',
  },
};

export const SCALE = {
  font: {
    ui: '"Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif',
    mono: '"Cascadia Mono", Consolas, ui-monospace, monospace',
  },
  text: { xs: '11px', sm: '12px', md: '13px', lg: '15px', xl: '18px', '2xl': '22px' },
  leading: { tight: 1.25, normal: 1.45, relaxed: 1.6 },
  weight: { regular: 400, medium: 500, semibold: 600 },
  space: { 0: '0', 1: '2px', 2: '4px', 3: '6px', 4: '8px', 5: '12px', 6: '16px', 7: '20px', 8: '24px' },
  radius: { sm: '4px', md: '6px', lg: '8px', xl: '12px', pill: '999px' },
  control: { h: '32px', hCompact: '28px' },
  motion: { fast: '120ms', normal: '200ms', ease: 'cubic-bezier(.2,0,0,1)', pulse: '1.4s', blink: '1s', bob: '1.2s', float: '2.4s' },
  z: { dock: 10, popover: 20, toast: 30, modal: 35 },
} as const;

export interface ContrastPair {
  fg: ColorKey;
  bg: ColorKey;
  /** Base under a translucent `bg`. */
  over?: ColorKey;
  min: 4.5 | 3;
  theme?: ThemeName;
}

function pairs(fgs: ColorKey[], bgs: ColorKey[], min: 4.5 | 3): ContrastPair[] {
  return fgs.flatMap((fg) => bgs.map((bg) => ({ fg, bg, min })));
}

export const CONTRAST_PAIRS: ContrastPair[] = [
  ...pairs(['term-fg'], ['term-bg'], 4.5),
  ...pairs(['term-red', 'term-green', 'term-yellow', 'term-blue', 'term-magenta', 'term-cyan', 'term-bright-black',
    'term-bright-red', 'term-bright-green', 'term-bright-yellow', 'term-bright-blue', 'term-bright-magenta', 'term-bright-cyan'], ['term-bg'], 3),
  { fg: 'term-black', bg: 'term-bg', min: 3, theme: 'light' },
  { fg: 'term-white', bg: 'term-bg', min: 3, theme: 'dark' },
  { fg: 'term-bright-white', bg: 'term-bg', min: 3, theme: 'dark' },
  ...pairs(['text', 'text-muted', 'text-subtle'], ['bg', 'surface', 'surface-2', 'sunken'], 4.5),
  ...pairs(['text', 'text-muted', 'text-subtle'], ['surface-3'], 4.5),
  ...pairs(['accent'], ['bg', 'surface', 'surface-2'], 4.5),
  ...pairs(['success', 'warning', 'danger', 'info', 'claude', 'codex', 'agy'], ['bg', 'surface', 'surface-2'], 4.5),
  ...(['success', 'warning', 'danger', 'info'] as const).map((s): ContrastPair => (
    { fg: s, bg: `${s}-bg`, over: 'surface', min: 4.5 })),
  { fg: 'on-accent', bg: 'accent', min: 4.5 },
  { fg: 'on-warning', bg: 'warning', min: 4.5 },
  ...pairs(['diff-add', 'diff-del', 'diff-hunk'], ['sunken'], 4.5),
  ...pairs(['office-text', 'office-text-muted', 'office-accent'], ['office-bg', 'office-surface', 'office-surface-2'], 4.5),
  ...pairs(['danger'], ['office-surface', 'office-surface-2'], 4.5),
  { fg: 'office-notice-text', bg: 'office-notice-bg', over: 'office-bg', min: 4.5 },
  ...pairs(['focus'], ['bg', 'surface', 'surface-2', 'office-surface'], 3),
  ...pairs(['border-strong'], ['surface', 'surface-2'], 3),
];

type Rgba = [number, number, number, number];

function parseHex(hex: string): Rgba {
  const m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(hex);
  if (!m) throw new Error(`not a #rrggbb[aa] color: ${hex}`);
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255, m[2] ? parseInt(m[2], 16) / 255 : 1];
}

function over(top: Rgba, base: Rgba): Rgba {
  const a = top[3];
  return [top[0] * a + base[0] * (1 - a), top[1] * a + base[1] * (1 - a), top[2] * a + base[2] * (1 - a), 1];
}

function luminance([r, g, b]: Rgba): number {
  const ch = (v: number) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
}

/** WCAG contrast ratio. A translucent `bg` is composited over `over` (default: opaque black),
 *  then a translucent `fg` is composited over the result. */
export function contrastRatio(fg: string, bg: string, overBase?: string): number {
  let b = parseHex(bg);
  if (b[3] < 1) b = over(b, overBase ? parseHex(overBase) : [0, 0, 0, 1]);
  let f = parseHex(fg);
  if (f[3] < 1) f = over(f, b);
  const l1 = luminance(f);
  const l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function block(selector: string, decls: [string, string | number][]): string {
  return `${selector}{\n${decls.map(([k, v]) => `  --${k}:${v};`).join('\n')}\n`;
}

function themeBlock(selector: string, theme: ThemeName): string {
  const decls: [string, string][] = [
    ...COLOR_KEYS.map((k): [string, string] => [`color-${k}`, THEMES[theme][k]]),
    ...(['1', '2', '3'] as const).map((k): [string, string] => [`shadow-${k}`, SHADOWS[theme][k]]),
  ];
  return `${block(selector, decls)}  color-scheme:${theme};\n}\n`;
}

export function tokensCss(): string {
  const s = SCALE;
  const scale: [string, string | number][] = [
    ['font-ui', s.font.ui],
    ['font-mono', s.font.mono],
    ...Object.entries(s.text).map(([k, v]): [string, string] => [`text-${k}`, v]),
    ...Object.entries(s.leading).map(([k, v]): [string, number] => [`leading-${k}`, v]),
    ...Object.entries(s.weight).map(([k, v]): [string, number] => [`weight-${k}`, v]),
    ...Object.entries(s.space).map(([k, v]): [string, string] => [`space-${k}`, v]),
    ...Object.entries(s.radius).map(([k, v]): [string, string] => [`radius-${k}`, v]),
    ['control-h', s.control.h],
    ['control-h-compact', s.control.hCompact],
    ['motion-fast', s.motion.fast],
    ['motion-normal', s.motion.normal],
    ['ease', s.motion.ease],
    ['motion-pulse', s.motion.pulse],
    ['motion-blink', s.motion.blink],
    ['motion-bob', s.motion.bob],
    ['motion-float', s.motion.float],
    ...Object.entries(s.z).map(([k, v]): [string, number] => [`z-${k}`, v]),
  ];
  return [
    '/* generated by npm run tokens; edit tokens.ts */\n',
    `${block(':root', scale)}}\n`,
    themeBlock(':root,:root[data-theme="dark"]', 'dark'),
    themeBlock(':root[data-theme="light"]', 'light'),
  ].join('\n');
}
