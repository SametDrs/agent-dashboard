import { createElement } from 'react';
import type { Provider } from '@shared/types';

export const MASCOTS: Record<Provider, { c: Record<string, string>; g: string[] }> = {
  claude:{c:{X:'#d97757',E:'#1a1a1a'},g:[
    '............',
    '..XXXXXXXX..',
    '..XXXXXXXX..',
    '..XEXXXXEX..',
    'XXXEXXXXEXXX',
    'XXXXXXXXXXXX',
    '..XXXXXXXX..',
    '..XXXXXXXX..',
    '..X.X..X.X..',
    '..X.X..X.X..',
    '............']},
  codex:{c:{X:'#6d8cff',L:'#a5b8ff',D:'#0d1533',W:'#dbe3ff'},g:[
    '.....LL.....',
    '.....XX.....',
    '..XXXXXXXX..',
    '..XDDDDDDX..',
    '..XDWDDWDX..',
    'XXXDDDDDDXXX',
    'XXXDDWWDDXXX',
    '..XDDDDDDX..',
    '..XXXXXXXX..',
    '..XXXXXXXX..',
    '............']},
  agy:{c:{W:'#fff7e6',G:'#b8a47c',B:'#3b3020',L:'#fff1c9',X:'#e6d3a8'},g:[
    '............',
    '...WWWWWW...',
    '..WWWWWWWW..',
    '..WBBBBBBW..',
    '..WBLBBBBW..',
    'GGWBBBBBBWGG',
    'GGWWWWWWWWGG',
    '..WWWXXWWW..',
    '..WWWWWWWW..',
    '..WWWWWWWW..',
    '............']}
};

export function Mascot({ provider, size }: { provider: Provider; size?: number }) {
  const { c, g } = MASCOTS[provider];
  const pixels = g.flatMap((row, y) =>
    [...row].flatMap((pixel, x) => c[pixel] ? [
      createElement('rect', { key: `${x},${y}`, x, y, width: 1.02, height: 1.02, fill: c[pixel] }),
    ] : []),
  );
  return createElement('div', {
    className: 'mascot',
    'data-m': provider,
    style: size === undefined ? undefined : { width: size, height: size },
  }, createElement('svg', { viewBox: `0 0 ${g[0].length} ${g.length}`, shapeRendering: 'crispEdges', 'aria-hidden': true }, pixels));
}
