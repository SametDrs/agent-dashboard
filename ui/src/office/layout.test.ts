import { describe, expect, it } from 'vitest';
import type { OfficeFurniture, OfficeLayout, Provider } from '@shared/types';
import { furnitureCatalog } from './atlas';
import atlasJson from './assets/atlas.json';
import { buildFloor, templateLayout, validateLayout, type LayoutIssue } from './layout';

const catalog = furnitureCatalog(atlasJson);
const providers: Provider[] = ['codex', 'claude', 'agy'];
const roleIds = ['reviewer', 'builder'];
const ctx = { providers, roleIds };

/** A 16×12 room: wall ring, floor inside, one door at the bottom middle. */
function room(furniture: OfficeFurniture[] = []): OfficeLayout {
  const cols = 16;
  const rows = 12;
  const ring = (i: number) => {
    const x = i % cols;
    const y = Math.floor(i / cols);
    return x === 0 || y === 0 || x === cols - 1 || y === rows - 1;
  };
  const tiles = Array.from({ length: cols * rows }, (_, i) => ring(i) ? 'w' : 'f').join('');
  return {
    v: 1, cols, rows, tiles, palette: ['woodWarm', 'wallCream'],
    paint: Array.from(tiles, kind => kind === 'w' ? 1 : 0),
    furniture: [{ id: 'door', kind: 'door', x: 8, y: rows - 1, rot: 0 }, ...furniture], appearances: {},
  };
}

function codes(issues: LayoutIssue[]) {
  return issues.map(issue => issue.code);
}

describe('templateLayout and buildFloor', () => {
  it('template layout builds the phase 7 floor', () => {
    const floor = buildFloor(templateLayout(ctx, catalog), catalog, ctx);

    expect([floor.cols, floor.rows]).toEqual([24, 14]);
    expect(floor.desks.map(desk => desk.id)).toEqual([
      'main:codex', 'main:claude', 'main:agy', 'role:reviewer', 'role:builder', 'spare:0', 'spare:1', 'spare:2',
    ]);
    expect(floor.desks.map(({ x, y }) => [x, y])).toEqual([
      [2, 3], [6, 3], [10, 3], [14, 3], [2, 6], [6, 6], [10, 6], [14, 6],
    ]);
    expect(floor.desks.map(desk => desk.kind)).toEqual(['main', 'main', 'main', 'role', 'role', 'spare', 'spare', 'spare']);
    for (const desk of floor.desks) {
      expect(desk.seat).toEqual({ x: desk.x, y: desk.y + 1 });
      expect(desk.facing).toBe('up');
      expect(desk.monitor).toEqual({ x: desk.x, y: desk.y });
    }
    expect(floor.door).toEqual({ x: 12, y: 13 });
    expect(floor.tiles[13 * 24 + 12]).toBe('floor');
    const lounge: { x: number; y: number }[] = [];
    for (let y = 8; y < 12; y++) for (let x = 18; x < 23; x++) lounge.push({ x, y });
    const blocked = new Set(['18,8', '19,8', '22,8', '20,10']);
    expect(floor.lounge).toEqual(lounge.filter(({ x, y }) => !blocked.has(`${x},${y}`)));
    expect(floor.paint[0]).toBe('paint:wallCream');
    expect(floor.paint[24 + 1]).toBe('paint:woodWarm');
  });

  it('template desks carry a matching use', () => {
    const layout = templateLayout(ctx, catalog);
    const desks = layout.furniture.filter(item => item.kind === 'desk');
    expect(desks.map(item => [item.id, item.use])).toEqual([
      ['main:codex', 'main:codex'], ['main:claude', 'main:claude'], ['main:agy', 'main:agy'],
      ['role:reviewer', 'role:reviewer'], ['role:builder', 'role:builder'],
      ['spare:0', undefined], ['spare:1', undefined], ['spare:2', undefined],
    ]);
    expect(validateLayout(layout, catalog)).toEqual([]);
  });

  it('solid footprint tiles are blocked, rug tiles stay walkable', () => {
    const floor = buildFloor(room([
      { id: 'rug', kind: 'rug', x: 2, y: 2, rot: 0 },
      { id: 'sofa', kind: 'sofa', x: 9, y: 2, rot: 0 },
      { id: 'desk', kind: 'desk', x: 2, y: 7, rot: 0 },
    ]), catalog, ctx);
    const at = (x: number, y: number) => floor.tiles[y * floor.cols + x];

    expect([at(9, 2), at(10, 2)]).toEqual(['blocked', 'blocked']);
    expect([at(2, 7), at(3, 7), at(2, 8), at(3, 8)]).toEqual(['blocked', 'blocked', 'floor', 'floor']);
    for (let y = 2; y < 6; y++) for (let x = 2; x < 7; x++) expect(at(x, y)).toBe('floor');
    expect(floor.lounge).toHaveLength(20);
  });

  it('rotated desk gives a seat on the rotated side', () => {
    const floor = buildFloor(room([{ id: 'main:claude', kind: 'desk', x: 4, y: 4, rot: 90, use: 'main:claude' }]),
      catalog, ctx);
    expect(floor.desks).toEqual([expect.objectContaining({
      id: 'main:claude', kind: 'main', provider: 'claude', seat: { x: 4, y: 4 }, facing: 'right', monitor: { x: 5, y: 4 },
    })]);
    expect(floor.tiles[4 * floor.cols + 5]).toBe('blocked');
    expect(floor.furniture).toContainEqual({ id: 'main:claude', sprite: 'desk90', x: 4, y: 4, layer: 'object' });
  });

  it('desk of a deleted role acts as a spare', () => {
    const floor = buildFloor(room([{ id: 'role:gone', kind: 'desk', x: 4, y: 4, rot: 0, use: 'role:gone' }]), catalog, ctx);
    expect(floor.desks).toEqual([expect.objectContaining({ id: 'role:gone', kind: 'spare' })]);
    expect(floor.desks[0].roleId).toBeUndefined();
  });

  it('main desk of a disabled provider acts as a spare', () => {
    const layout = room([{ id: 'main:agy', kind: 'desk', x: 4, y: 4, rot: 0, use: 'main:agy' }]);
    const floor = buildFloor(layout, catalog, { providers: ['claude'], roleIds });
    expect(floor.desks).toEqual([expect.objectContaining({ id: 'main:agy', kind: 'spare' })]);
    expect(floor.desks[0].provider).toBeUndefined();
  });

  it('unknown furniture kind is skipped and reported', () => {
    const layout = room([
      { id: 'ghost', kind: 'hotTub', x: 4, y: 4, rot: 0 },
      { id: 'proto', kind: 'constructor', x: 6, y: 4, rot: 0 },
    ]);
    const floor = buildFloor(layout, catalog, ctx);
    expect(floor.furniture.map(item => item.id)).toEqual(['door']);
    expect(floor.tiles.filter(kind => kind === 'blocked')).toEqual([]);
    const issues = validateLayout(layout, catalog);
    expect(issues).toEqual([
      { code: 'unknown-kind', furnitureId: 'ghost', blocking: false },
      { code: 'unknown-kind', furnitureId: 'proto', blocking: false },
    ]);
  });

  it('unknown paint falls back to the tile kind and is reported once', () => {
    const layout = { ...room(), palette: ['woodWarm', 'wallCream', 'marble'] };
    layout.paint = layout.paint.map((index, i) => i === 20 || i === 21 ? 2 : index);
    const floor = buildFloor(layout, catalog, ctx);
    expect(floor.paint[20]).toBe('paint:woodWarm');
    expect(validateLayout(layout, catalog)).toEqual([{ code: 'unknown-paint', x: 4, y: 1, blocking: false }]);
  });

  it('waiting spots fall back to the door without a lounge', () => {
    const floor = buildFloor(room([{ id: 'spare:0', kind: 'desk', x: 2, y: 2, rot: 0 }]), catalog, ctx);
    expect(floor.lounge).toEqual([]);
    expect(floor.waiting).toHaveLength(4);
    expect(floor.waiting[0]).toEqual({ x: 8, y: 10 });
    for (const spot of floor.waiting) {
      expect(Math.abs(spot.x - 8) + Math.abs(spot.y - 11)).toBeLessThanOrEqual(2);
      expect(spot).not.toEqual(floor.desks[0].seat);
    }
  });

  it('waiting spots start next to the lounge', () => {
    const floor = buildFloor(room([{ id: 'rug', kind: 'rug', x: 2, y: 2, rot: 0 }]), catalog, ctx);
    const loungeKeys = new Set(floor.lounge.map(({ x, y }) => `${x},${y}`));
    expect(floor.waiting.length).toBeGreaterThanOrEqual(4);
    for (const spot of floor.waiting) {
      expect(loungeKeys.has(`${spot.x},${spot.y}`)).toBe(false);
      const adjacent = [[0, 1], [1, 0], [0, -1], [-1, 0]].some(([dx, dy]) => loungeKeys.has(`${spot.x + dx},${spot.y + dy}`));
      expect(adjacent).toBe(true);
    }
  });
});

describe('validateLayout', () => {
  it('a clean room has no issues', () => {
    expect(validateLayout(room([{ id: 'd', kind: 'desk', x: 3, y: 3, rot: 0 }]), catalog)).toEqual([]);
  });

  it('seat-unreachable is blocking', () => {
    // A desk in the top-left corner facing down; a plant closes the seat pocket.
    const layout = room([
      { id: 'd', kind: 'desk', x: 1, y: 1, rot: 180 },
      { id: 'p1', kind: 'plant', x: 3, y: 1, rot: 0 },
    ]);
    expect(buildFloor(layout, catalog, ctx).desks[0].seat).toEqual({ x: 2, y: 1 });
    expect(validateLayout(layout, catalog)).toEqual([{ code: 'seat-unreachable', furnitureId: 'd', x: 2, y: 1, blocking: true }]);
  });

  it('door must be one, on the outer ring', () => {
    const none = { ...room(), furniture: [] };
    expect(validateLayout(none, catalog)).toEqual([{ code: 'no-door', blocking: true }]);

    const two = room([{ id: 'door2', kind: 'door', x: 0, y: 5, rot: 0 }]);
    expect(validateLayout(two, catalog)).toEqual([{ code: 'many-doors', furnitureId: 'door2', blocking: true }]);

    const inner = { ...room(), furniture: [{ id: 'door', kind: 'door', x: 5, y: 5, rot: 0 as const }] };
    inner.tiles = inner.tiles.slice(0, 5 * 16 + 5) + 'w' + inner.tiles.slice(5 * 16 + 6);
    inner.paint = inner.paint.map((index, i) => i === 5 * 16 + 5 ? 1 : index);
    expect(codes(validateLayout(inner, catalog))).toContain('door-off-edge');

    const corner = { ...room(), furniture: [{ id: 'door', kind: 'door', x: 0, y: 0, rot: 0 as const }] };
    expect(codes(validateLayout(corner, catalog))).toEqual(['door-off-edge']);
  });

  it('window off the wall is wall-mount', () => {
    expect(validateLayout(room([{ id: 'w', kind: 'window', x: 4, y: 4, rot: 0 }]), catalog))
      .toEqual([{ code: 'wall-mount', furnitureId: 'w', x: 4, y: 4, blocking: true }]);
    expect(validateLayout(room([{ id: 'w', kind: 'window', x: 4, y: 0, rot: 0 }]), catalog)).toEqual([]);
  });

  it('furniture on a wall tile is on-wall', () => {
    expect(validateLayout(room([{ id: 'p', kind: 'plant', x: 0, y: 4, rot: 0 }]), catalog))
      .toEqual([{ code: 'on-wall', furnitureId: 'p', x: 0, y: 4, blocking: true }]);
  });

  it('out-of-bounds and overlap block', () => {
    expect(validateLayout(room([{ id: 's', kind: 'sofa', x: 15, y: 4, rot: 0 }]), catalog))
      .toEqual([{ code: 'out-of-bounds', furnitureId: 's', blocking: true }]);
    expect(validateLayout(room([
      { id: 'a', kind: 'sofa', x: 4, y: 4, rot: 0 },
      { id: 'b', kind: 'plant', x: 5, y: 4, rot: 0 },
    ]), catalog)).toEqual([{ code: 'overlap', furnitureId: 'b', x: 5, y: 4, blocking: true }]);
    // A floor-layer rug under an object is fine.
    expect(validateLayout(room([
      { id: 'r', kind: 'rug', x: 2, y: 2, rot: 0 },
      { id: 'b', kind: 'plant', x: 3, y: 3, rot: 0 },
    ]), catalog)).toEqual([]);
  });

  it('floor paint on a wall tile is paint-kind', () => {
    const layout = room();
    layout.paint = layout.paint.map((index, i) => i === 3 ? 0 : index);
    expect(validateLayout(layout, catalog)).toEqual([{ code: 'paint-kind', x: 3, y: 0, blocking: true }]);
  });
});

describe('review fixes', () => {
  it('template waiting spots follow the phase 7 count and start next to the lounge', () => {
    const floor = buildFloor(templateLayout(ctx, catalog), catalog, ctx);
    // Phase 7: max(4, mains * 3 + roles) spots, the first ones touching the lounge, all distinct and reachable.
    expect(floor.waiting.length).toBeGreaterThanOrEqual(Math.max(4, providers.length * 3 + roleIds.length));
    const lounge = new Set(floor.lounge.map(({ x, y }) => `${x},${y}`));
    for (const spot of floor.waiting.slice(0, 4)) {
      expect([[0, 1], [1, 0], [0, -1], [-1, 0]].some(([dx, dy]) => lounge.has(`${spot.x + dx},${spot.y + dy}`))).toBe(true);
    }
    expect(new Set(floor.waiting.map(({ x, y }) => `${x},${y}`)).size).toBe(floor.waiting.length);
  });

  it('a role or provider added after save stays deskless and keeps the saved desks', () => {
    const layout = room([{ id: 'main:claude', kind: 'desk', x: 3, y: 3, rot: 0, use: 'main:claude' }]);
    const floor = buildFloor(layout, catalog, { providers: ['claude', 'codex'], roleIds: ['newRole'] });
    expect(floor.desks.map(desk => [desk.id, desk.kind])).toEqual([['main:claude', 'main']]);
    expect(validateLayout(layout, catalog)).toEqual([]);
  });

  it('a saved rotation the pack lacks is a blocking unsupported-rotation', () => {
    const layout = room([{ id: 'p', kind: 'plant', x: 3, y: 3, rot: 90 }]);
    expect(validateLayout(layout, catalog)).toEqual([{ code: 'unsupported-rotation', furnitureId: 'p', blocking: true }]);
    expect(buildFloor(layout, catalog, ctx).furniture.map(item => item.id)).toEqual(['door']);
  });

  it('paint-kind is reported once per palette index', () => {
    const layout = room();
    layout.paint = layout.paint.map(() => 0);
    expect(validateLayout(layout, catalog)).toEqual([{ code: 'paint-kind', x: 0, y: 0, blocking: true }]);
  });

  it('a blocked door inner tile is door-blocked even without desks', () => {
    const layout = room([{ id: 'p', kind: 'plant', x: 8, y: 10, rot: 0 }]);
    expect(codes(validateLayout(layout, catalog))).toEqual(['door-blocked']);
  });

  it('an enclosed lounge is lounge-unreachable', () => {
    // Plants wall off the top-left corner pocket holding a rug.
    const layout = room([
      { id: 'rug', kind: 'rug', x: 1, y: 1, rot: 0 },
      ...[[1, 5], [2, 5], [3, 5], [4, 5], [5, 5], [6, 1], [6, 2], [6, 3], [6, 4], [6, 5]]
        .map(([x, y], i): OfficeFurniture => ({ id: `p${i}`, kind: 'plant', x, y, rot: 0 })),
    ]);
    expect(validateLayout(layout, catalog)).toContainEqual(expect.objectContaining({ code: 'lounge-unreachable', blocking: true }));
  });

  it('a pack whose door kind has another name still gets a template door', () => {
    const json = structuredClone(atlasJson) as unknown as { furniture: Record<string, unknown> };
    json.furniture.gate = json.furniture.door;
    delete json.furniture.door;
    const renamed = furnitureCatalog(json);
    const layout = templateLayout(ctx, renamed);
    expect(layout.furniture).toContainEqual({ id: 'door', kind: 'gate', x: 12, y: 13, rot: 0 });
    expect(validateLayout(layout, renamed)).toEqual([]);
    const floor = buildFloor(layout, renamed, ctx);
    expect(floor.door).toEqual({ x: 12, y: 13 });
    expect(floor.furniture).toContainEqual(expect.objectContaining({ id: 'door', x: 12, y: 13 }));
  });
});
