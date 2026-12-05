import { describe, expect, it } from 'vitest';
import type { Provider } from '@shared/types';
import type { Rotation } from './atlas';
import { bundledCatalog, floorTemplate, type FloorMap } from './floor';
import { footprint } from './furniture';

const providers: Provider[] = ['codex', 'claude', 'agy'];
const roleIds = ['reviewer', 'builder'];
const input = { providers, roleIds };

function reachableFromDoor(floor: FloorMap): Set<number> {
  const reached = new Set<number>();
  const queue = [floor.door];

  for (let i = 0; i < queue.length; i++) {
    const { x, y } = queue[i];
    if (x < 0 || x >= floor.cols || y < 0 || y >= floor.rows) continue;

    const index = y * floor.cols + x;
    if (floor.tiles[index] !== 'floor' || reached.has(index)) continue;

    reached.add(index);
    queue.push({ x: x - 1, y }, { x: x + 1, y }, { x, y: y - 1 }, { x, y: y + 1 });
  }

  return reached;
}

describe('floorTemplate', () => {
  it('one main desk per provider, one per role, three spares', () => {
    const { desks, cols, tiles } = floorTemplate(input);

    expect(desks.filter(desk => desk.kind === 'main').map(desk => desk.provider)).toEqual(providers);
    expect(desks.filter(desk => desk.kind === 'role').map(desk => desk.roleId)).toEqual(roleIds);
    expect(desks.filter(desk => desk.kind === 'spare')).toHaveLength(3);
    expect(desks.map(({ x, y }) => [x, y])).toEqual([
      [2, 3], [6, 3], [10, 3], [14, 3], [2, 6], [6, 6], [10, 6], [14, 6],
    ]);
    for (const { x, y, seat } of desks) {
      expect(tiles.slice(y * cols + x, y * cols + x + 2)).toEqual(['blocked', 'blocked']);
      expect(seat.y).toBe(y + 1);
    }
    expect(floorTemplate({ ...input, spares: 0 }).desks).toHaveLength(5);
  });

  it('every seat and lounge tile is walkable and reachable from the door', () => {
    const floor = floorTemplate({ ...input, roleIds: Array.from({ length: 20 }, (_, i) => `role-${i}`) });
    const reached = reachableFromDoor(floor);

    expect(floor.door).toEqual({ x: Math.floor(floor.cols / 2), y: floor.rows - 1 });
    expect(floor.lounge.length).toBeGreaterThan(0);
    for (const { x, y } of [...floor.desks.map(desk => desk.seat), ...floor.lounge]) {
      expect(reached.has(y * floor.cols + x)).toBe(true);
    }
  });

  it('desk ids are stable for the same input', () => {
    const expected = [
      'main:codex', 'main:claude', 'main:agy', 'role:reviewer', 'role:builder',
      'spare:0', 'spare:1', 'spare:2',
    ];

    expect(floorTemplate(input).desks.map(desk => desk.id)).toEqual(expected);
    expect(floorTemplate(input).desks.map(desk => desk.id)).toEqual(expected);
  });

  it('creates one desk when a role id is repeated', () => {
    const { desks } = floorTemplate({ ...input, roleIds: ['reviewer', 'reviewer'] });
    expect(desks.filter(desk => desk.kind === 'role').map(desk => desk.id)).toEqual(['role:reviewer']);
  });

  it('grid is at least 24x14 and grows by rows for many roles', () => {
    const small = floorTemplate(input);
    const large = floorTemplate({ ...input, roleIds: Array.from({ length: 20 }, (_, i) => `role-${i}`) });

    expect([small.cols, small.rows]).toEqual([24, 14]);
    expect(large.cols).toBe(small.cols);
    expect(large.rows).toBe(3 + Math.ceil(large.desks.length / 4) * 3 + 3);
    expect(large.rows).toBeGreaterThan(small.rows);
    expect(large.tiles).toHaveLength(large.cols * large.rows);
  });

  it.each([
    { roles: roleIds },
    { roles: Array.from({ length: 25 }, (_, i) => `role-${i}`) },
  ])('provides enough distinct, reachable waiting spots for $roles.length roles', ({ roles }) => {
    const floor = floorTemplate({ providers, roleIds: roles });
    const reached = reachableFromDoor(floor);
    const seats = floor.desks.map(desk => desk.seat);

    expect(floor.waiting.length).toBeGreaterThanOrEqual(providers.length * 3 + roles.length);
    expect(new Set(floor.waiting.map(({ x, y }) => y * floor.cols + x)).size).toBe(floor.waiting.length);
    for (const spot of floor.waiting) {
      expect(reached.has(spot.y * floor.cols + spot.x)).toBe(true);
      expect(seats).not.toContainEqual(spot);
      expect(floor.lounge).not.toContainEqual(spot);
    }
  });

  it.each(['desk', 'sofa', 'table', 'plant'] as const)('blocks every solid tile in the %s footprint', kind => {
    const floor = floorTemplate(input);
    const def = bundledCatalog.furniture[kind];
    const rotations = Object.entries(def.sprites).map(([rot, sprite]) => [sprite, Number(rot) as Rotation] as const);
    const pieces = floor.furniture.filter(piece => rotations.some(([sprite]) => sprite === piece.sprite));
    expect(pieces.length).toBeGreaterThan(0);
    for (const piece of pieces) {
      const rot = rotations.find(([sprite]) => sprite === piece.sprite)![1];
      for (const { x, y } of footprint(def, { x: piece.x, y: piece.y, rot }).solid) {
        expect(floor.tiles[y * floor.cols + x]).toBe('blocked');
        expect(floor.lounge).not.toContainEqual({ x, y });
        expect(floor.waiting).not.toContainEqual({ x, y });
      }
    }
  });
});
