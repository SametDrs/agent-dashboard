// Pure CSS/source audits used by styles.test.ts: string in, findings out.
import ts from 'typescript';

/** Token names that Task 1 kept as aliases and Task 3 removed. */
export const LEGACY_NAMES = [
  'bg', 'panel', 'panel2', 'line', 'text', 'muted', 'dim',
  'claude', 'codex', 'agy', 'warn', 'err', 'run', 'done', 'mono',
] as const;

interface Decl { line: number; selector: string; prop: string; value: string }
interface Rule { line: number; selector: string; decls: Decl[] }

function lineAt(text: string, index: number): number {
  let n = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

/** Comments become spaces, so offsets and line numbers stay the same. */
function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
}

/** Splits on `sep` outside of parentheses and quotes. */
function splitTop(text: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === sep && depth === 0) { out.push(text.slice(start, i)); start = i + 1; }
  }
  out.push(text.slice(start));
  return out;
}

function rules(input: string): Rule[] {
  const css = stripComments(input);
  const out: Rule[] = [];
  let start = 0;
  for (let i = 0; i < css.length; i++) {
    const c = css[i];
    if (c === '{') {
      const head = css.slice(start, i).trim();
      if (head.startsWith('@')) { start = i + 1; continue; }
      const end = css.indexOf('}', i);
      if (end < 0) break;
      const body = css.slice(i + 1, end);
      const selector = head.replace(/\s+/g, ' ');
      const decls: Decl[] = [];
      let offset = i + 1;
      for (const part of splitTop(body, ';')) {
        const colon = part.indexOf(':');
        if (colon > 0) {
          const lead = part.length - part.trimStart().length;
          decls.push({
            line: lineAt(css, offset + lead),
            selector,
            prop: part.slice(0, colon).trim().toLowerCase(),
            value: part.slice(colon + 1).trim(),
          });
        }
        offset += part.length + 1;
      }
      out.push({ line: lineAt(css, start + (css.slice(start, i).length - css.slice(start, i).trimStart().length)), selector, decls });
      i = end;
      start = end + 1;
    } else if (c === '}' || c === ';') {
      start = i + 1;
    }
  }
  return out;
}

function decls(css: string): Decl[] {
  return rules(css).flatMap((r) => r.decls);
}

/** Every CSS named color (CSS Color 4). `transparent`, `currentColor` and `inherit` are not raw colors and stay allowed. */
export const NAMED_COLORS = [
  'aliceblue', 'antiquewhite', 'aqua', 'aquamarine', 'azure', 'beige', 'bisque', 'black', 'blanchedalmond', 'blue',
  'blueviolet', 'brown', 'burlywood', 'cadetblue', 'chartreuse', 'chocolate', 'coral', 'cornflowerblue', 'cornsilk',
  'crimson', 'cyan', 'darkblue', 'darkcyan', 'darkgoldenrod', 'darkgray', 'darkgreen', 'darkgrey', 'darkkhaki',
  'darkmagenta', 'darkolivegreen', 'darkorange', 'darkorchid', 'darkred', 'darksalmon', 'darkseagreen', 'darkslateblue',
  'darkslategray', 'darkslategrey', 'darkturquoise', 'darkviolet', 'deeppink', 'deepskyblue', 'dimgray', 'dimgrey',
  'dodgerblue', 'firebrick', 'floralwhite', 'forestgreen', 'fuchsia', 'gainsboro', 'ghostwhite', 'gold', 'goldenrod',
  'gray', 'green', 'greenyellow', 'grey', 'honeydew', 'hotpink', 'indianred', 'indigo', 'ivory', 'khaki', 'lavender',
  'lavenderblush', 'lawngreen', 'lemonchiffon', 'lightblue', 'lightcoral', 'lightcyan', 'lightgoldenrodyellow',
  'lightgray', 'lightgreen', 'lightgrey', 'lightpink', 'lightsalmon', 'lightseagreen', 'lightskyblue', 'lightslategray',
  'lightslategrey', 'lightsteelblue', 'lightyellow', 'lime', 'limegreen', 'linen', 'magenta', 'maroon',
  'mediumaquamarine', 'mediumblue', 'mediumorchid', 'mediumpurple', 'mediumseagreen', 'mediumslateblue',
  'mediumspringgreen', 'mediumturquoise', 'mediumvioletred', 'midnightblue', 'mintcream', 'mistyrose', 'moccasin',
  'navajowhite', 'navy', 'oldlace', 'olive', 'olivedrab', 'orange', 'orangered', 'orchid', 'palegoldenrod', 'palegreen',
  'paleturquoise', 'palevioletred', 'papayawhip', 'peachpuff', 'peru', 'pink', 'plum', 'powderblue', 'purple',
  'rebeccapurple', 'red', 'rosybrown', 'royalblue', 'saddlebrown', 'salmon', 'sandybrown', 'seagreen', 'seashell',
  'sienna', 'silver', 'skyblue', 'slateblue', 'slategray', 'slategrey', 'snow', 'springgreen', 'steelblue', 'tan',
  'teal', 'thistle', 'tomato', 'turquoise', 'violet', 'wheat', 'white', 'whitesmoke', 'yellow', 'yellowgreen',
] as const;

// color-mix() is allowed: it only blends tokens, and a raw color inside it is still caught.
const COLOR_FUNCTIONS = ['rgba?', 'hsla?', 'hwb', 'lab', 'lch', 'oklab', 'oklch', 'color'];
const RAW_COLOR = new RegExp(String.raw`#[0-9a-f]{3,8}\b|(?<![\w-])(?:${COLOR_FUNCTIONS.join('|')})\(|(?<![\w-])(?:${NAMED_COLORS.join('|')})(?![\w-])`, 'gi');

/** Object keys, JSX attributes and assigned properties whose string values are CSS colors or contain them. */
const STYLE_NAME = /^(?:style|color|fill|stroke|background|border|outline|stop-?color|flood-?color|lighting-?color)$|color$|^(?:background|border|outline)|shadow$|^(?:fill|stroke)style$|^--/i;
const WHOLE_FUNCTION = new RegExp(String.raw`^\s*(?:${COLOR_FUNCTIONS.join('|')})\(.*\)\s*$`, 'is');
const WHOLE_HEX = /^\s*#(?:[0-9a-f]{6}|[0-9a-f]{8})\s*$/i;
const WHOLE_NAMED = new RegExp(String.raw`^\s*(?:${NAMED_COLORS.join('|')})\s*$`, 'i');

function nameText(name: ts.Node | undefined): string {
  if (!name) return '';
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  if (ts.isJsxNamespacedName(name)) return name.name.text;
  return '';
}

/** True when a literal sits in a style context: a style/color-like object key, JSX attribute or assigned property. */
function inStyleContext(node: ts.Node): boolean {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (ts.isPropertyAssignment(at) && STYLE_NAME.test(nameText(at.name))) return true;
    if (ts.isJsxAttribute(at)) return STYLE_NAME.test(nameText(at.name));
    if (ts.isBinaryExpression(at) && at.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(at.left) && STYLE_NAME.test(at.left.name.text)) return true;
    if (ts.isBlock(at) || ts.isSourceFile(at)) return false;
  }
  return false;
}

/**
 * Raw colors in the real string literals of a ts/tsx source, parsed with the TypeScript compiler, so comments and JSX
 * text never count. Inside a style context (style objects, color/background/border/fill/stroke/shadow keys, `fill`
 * attributes, `ctx.fillStyle = ...`) every raw color counts. Elsewhere only a literal that is a whole color value counts
 * (`rgb(...)`, a named color, or a 6/8-digit hex; 3- or 4-digit hashes stay ids), so `'Gold plan'` or `'btn red'` pass.
 */
export function rawColorLiterals(source: string): string[] {
  const file = ts.createSourceFile('audit.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: string[] = [];
  const check = (node: ts.Node, text: string, whole: boolean) => {
    if (inStyleContext(node)) {
      for (const m of text.matchAll(RAW_COLOR)) out.push(m[0]);
    } else if (whole && (WHOLE_FUNCTION.test(text) || WHOLE_HEX.test(text) || WHOLE_NAMED.test(text))) {
      const first = text.match(RAW_COLOR);
      if (first) out.push(first[0]);
    }
  };
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) check(node, node.text, true);
    else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) check(node, node.text, false);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

export function rawColors(css: string): { line: number; value: string }[] {
  const out: { line: number; value: string }[] = [];
  for (const d of decls(css)) {
    if (d.prop.startsWith('--')) continue;
    for (const m of d.value.matchAll(RAW_COLOR)) out.push({ line: d.line, value: m[0] });
  }
  return out;
}

const SIZE = /^(?:[\d.]+(?:px|em|rem|%)|var\(--text-[\w-]+\))(?:\/\S+)?$/;

export function fontDeclarations(css: string): { line: number; selector: string; value: string }[] {
  const out: { line: number; selector: string; value: string }[] = [];
  for (const d of decls(css)) {
    if (d.prop === 'font-family') out.push({ line: d.line, selector: d.selector, value: d.value });
    else if (d.prop === 'font') {
      const parts = splitTop(d.value, ' ').filter(Boolean);
      let last = -1;
      parts.forEach((p, i) => { if (SIZE.test(p)) last = i; });
      out.push({ line: d.line, selector: d.selector, value: last < 0 ? d.value : parts.slice(last + 1).join(' ') });
    }
  }
  return out;
}

export function monoSelectors(css: string): string[] {
  const out: string[] = [];
  for (const r of rules(css)) {
    if (!r.decls.some((d) => d.value.includes('var(--font-mono)'))) continue;
    for (const s of splitTop(r.selector, ',')) out.push(s.trim());
  }
  return out;
}

const LEGACY = new RegExp(`var\\(--(${LEGACY_NAMES.join('|')})\\)`, 'g');

export function legacyVars(css: string): string[] {
  return [...css.matchAll(LEGACY)].map((m) => m[1]);
}

export function hexLiterals(source: string): string[] {
  return [...source.matchAll(/(?<![\w&])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b/gi)].map((m) => m[0]);
}

const OUTLINE_PROPS = new Set(['outline', 'outline-style', 'outline-width', 'outline-color']);
/** `none`, `0` or a zero length (`0px`, `0em`, …), with or without `!important`. */
const OUTLINE_OFF = /^(?:none|0(?:\.0+)?(?:px|em|rem|%)?)(?=\s|!|$)/i;
/** A transparent outline (`outline: transparent`, `outline: 2px solid transparent`, `outline-color: transparent`). */
const OUTLINE_CLEAR = /(?:^|\s)transparent(?=\s|!|$)/i;

/** `outline: none|0|0px|transparent` (also `!important` and `outline-color: transparent`) in a rule that is neither `:focus:not(:focus-visible)` nor has a `:focus-visible` sibling rule. */
export function outlineRemovals(css: string): { line: number; selector: string }[] {
  const all = rules(css);
  const selectors = new Set(all.flatMap((r) => splitTop(r.selector, ',').map((s) => s.trim())));
  const out: { line: number; selector: string }[] = [];
  for (const r of all) {
    const removes = r.decls.some((d) => OUTLINE_PROPS.has(d.prop) && (OUTLINE_OFF.test(d.value) || OUTLINE_CLEAR.test(d.value)));
    if (!removes) continue;
    const ok = splitTop(r.selector, ',').map((s) => s.trim()).every((s) => {
      if (s.includes(':focus:not(:focus-visible)')) return true;
      const base = s.replace(/:focus(?![-\w])/g, '');
      return selectors.has(`${base}:focus-visible`);
    });
    if (!ok) out.push({ line: r.line, selector: r.selector });
  }
  return out;
}

const RADIUS_OK = /^(?:var\(--radius-[\w-]+\)|50%|inherit)$/;

/** `border-radius` (and longhand) values other than `var(--radius-*)`, `50%` and `inherit`. */
export function rawRadii(css: string): { line: number; value: string }[] {
  const out: { line: number; value: string }[] = [];
  for (const d of decls(css)) {
    if (!/^border(?:-[a-z]+)*-radius$/.test(d.prop)) continue;
    for (const part of splitTop(d.value.replace(/\s*\/\s*/g, ' '), ' ').filter(Boolean)) {
      if (!RADIUS_OK.test(part)) out.push({ line: d.line, value: part });
    }
  }
  return out;
}

const TIME = /^[+-]?(?:\d+\.?\d*|\.\d+)m?s$/i;

/** `transition` / `animation` (and their `-duration` / `-delay` longhands) times other than `var(--motion-*)` or `0s`. */
export function rawDurations(css: string): { line: number; value: string }[] {
  const out: { line: number; value: string }[] = [];
  for (const d of decls(css)) {
    if (!/^(?:transition|animation)(?:-duration|-delay)?$/.test(d.prop)) continue;
    for (const layer of splitTop(d.value, ',')) {
      for (const part of splitTop(layer.trim(), ' ').filter(Boolean)) {
        if (TIME.test(part) && !/^[+-]?0+(?:\.0+)?m?s$/i.test(part)) out.push({ line: d.line, value: part });
      }
    }
  }
  return out;
}
