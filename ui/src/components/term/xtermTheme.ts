import type { ITheme } from '@xterm/xterm';

export function xtermTheme(read: (cssVar: string) => string): ITheme {
  return {
    background: read('--color-term-bg'),
    foreground: read('--color-term-fg'),
    cursor: read('--color-term-cursor'),
    selectionBackground: read('--color-term-selection'),
    black: read('--color-term-black'),
    red: read('--color-term-red'),
    green: read('--color-term-green'),
    yellow: read('--color-term-yellow'),
    blue: read('--color-term-blue'),
    magenta: read('--color-term-magenta'),
    cyan: read('--color-term-cyan'),
    white: read('--color-term-white'),
    brightBlack: read('--color-term-bright-black'),
    brightRed: read('--color-term-bright-red'),
    brightGreen: read('--color-term-bright-green'),
    brightYellow: read('--color-term-bright-yellow'),
    brightBlue: read('--color-term-bright-blue'),
    brightMagenta: read('--color-term-bright-magenta'),
    brightCyan: read('--color-term-bright-cyan'),
    brightWhite: read('--color-term-bright-white'),
  };
}
