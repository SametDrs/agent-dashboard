import { expect, test } from 'vitest';
import { xtermTheme } from './xtermTheme';

test('maps every term token to the xterm theme', () => {
  const expected: Record<string, string> = { background: 'bg', foreground: 'fg', cursor: 'cursor', selectionBackground: 'selection' };
  for (const color of ['black','red','green','yellow','blue','magenta','cyan','white']) {
    expected[color] = color;
    expected['bright' + color[0].toUpperCase() + color.slice(1)] = 'bright-' + color;
  }
  expect(xtermTheme(key => key)).toEqual(Object.fromEntries(Object.entries(expected).map(([k,v]) => [k, '--color-term-' + v])));
});
