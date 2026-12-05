import type { Provider } from '@shared/types';

type Point = { x: number; y: number };

export type TileKind = 'floor' | 'wall' | 'blocked';

export interface Desk {
  id: string;
  kind: 'main' | 'role' | 'spare';
  provider?: Provider;
  roleId?: string;
  x: number;
  y: number;
  seat: Point;
}

export interface FloorMap {
  cols: number;
  rows: number;
  tiles: TileKind[];
  desks: Desk[];
  lounge: Point[];
  waiting: Point[];
  door: Point;
  furniture: { sprite: string; x: number; y: number }[];
}

export function floorTemplate({ providers, roleIds, spares = 3 }: {
  providers: Provider[];
  roleIds: string[];
  spares?: number;
}): FloorMap {
  const mainProviders = new Set(providers);
  const roles = new Set(roleIds);
  const deskSpecs: Omit<Desk, 'x' | 'y' | 'seat'>[] = [
    ...Array.from(mainProviders, provider => ({ id: `main:${provider}`, kind: 'main' as const, provider })),
    ...Array.from(roles, roleId => ({ id: `role:${roleId}`, kind: 'role' as const, roleId })),
    ...Array.from({ length: spares }, (_, i) => ({ id: `spare:${i}`, kind: 'spare' as const })),
  ];
  const cols = 24;
  const desksPerRow = 4;
  const deskRows = Math.ceil(deskSpecs.length / desksPerRow);
  const rows = Math.max(14, 3 + deskRows * 3 + 3);
  const tiles: TileKind[] = Array.from({ length: cols * rows }, (_, i) => {
    const x = i % cols;
    const y = Math.floor(i / cols);
    return x === 0 || x === cols - 1 || y === 0 || y === rows - 1 ? 'wall' : 'floor';
  });
  const door = { x: Math.floor(cols / 2), y: rows - 1 };
  tiles[door.y * cols + door.x] = 'floor';

  const furniture: FloorMap['furniture'] = [];
  for (let x = 6; x < cols - 1; x += 6) {
    furniture.push({ sprite: 'window', x, y: 0 });
  }
  furniture.push({ sprite: 'door', ...door });

  const loungeStart = { x: cols - 6, y: rows - 6 };
  const loungeFurniture = [
    { sprite: 'sofa', x: loungeStart.x, y: loungeStart.y, width: 2 },
    { sprite: 'plant', x: loungeStart.x + 4, y: loungeStart.y, width: 1 },
    { sprite: 'table', x: loungeStart.x + 2, y: loungeStart.y + 2, width: 1 },
  ];
  furniture.push({ sprite: 'rug', ...loungeStart });
  for (const { sprite, x, y, width } of loungeFurniture) {
    furniture.push({ sprite, x, y });
    tiles.fill('blocked', y * cols + x, y * cols + x + width);
  }

  const lounge: Point[] = [];
  for (let y = loungeStart.y; y < loungeStart.y + 4; y++) {
    for (let x = loungeStart.x; x < loungeStart.x + 5; x++) {
      if (tiles[y * cols + x] === 'floor') lounge.push({ x, y });
    }
  }

  const desks = deskSpecs.map((desk, i): Desk => {
    const x = 2 + (i % desksPerRow) * 4;
    const y = 3 + Math.floor(i / desksPerRow) * 3;
    const seat = { x, y: y + 1 };
    tiles.fill('blocked', y * cols + x, y * cols + x + 2);
    furniture.push({ sprite: 'desk', x, y }, { sprite: 'chair', ...seat });
    return { ...desk, x, y, seat };
  });

  // The two columns between the desks and lounge are clear on every interior row.
  const waitingCount = Math.max(4, mainProviders.size * 3 + roles.size);
  const waiting = Array.from({ length: rows - 2 }, (_, i) => [
    { x: loungeStart.x - 1, y: i + 1 },
    { x: loungeStart.x - 2, y: i + 1 },
  ]).flat();
  const distanceToLounge = ({ x, y }: Point) => loungeStart.x - x +
    Math.max(loungeStart.y - y, y - (loungeStart.y + 3), 0);
  waiting.sort((a, b) => distanceToLounge(a) - distanceToLounge(b));

  return { cols, rows, tiles, desks, lounge, waiting: waiting.slice(0, waitingCount), door, furniture };
}
