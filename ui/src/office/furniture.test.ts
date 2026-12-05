import { describe, expect, it } from 'vitest';
import { furnitureCatalog, type FurnitureDef } from './atlas';
import atlasJson from './assets/atlas.json';
import { footprint, nextRotation, rotationsOf } from './furniture';

const { furniture } = furnitureCatalog(atlasJson);
const desk = furniture.desk;

function sorted(points: { x: number; y: number }[]) {
  return [...points].sort((a, b) => a.y - b.y || a.x - b.x);
}

describe('footprint', () => {
  it('rot 0 desk has seat below and faces up', () => {
    const placed = footprint(desk, { x: 3, y: 2, rot: 0 });

    expect(placed).toMatchObject({
      seat: { x: 3, y: 3 }, facing: 'up', monitor: { x: 3, y: 2 }, sprite: 'desk0', w: 2, h: 2,
    });
    expect(sorted(placed.tiles)).toEqual([{ x: 3, y: 2 }, { x: 4, y: 2 }, { x: 3, y: 3 }, { x: 4, y: 3 }]);
    expect(sorted(placed.solid)).toEqual([{ x: 3, y: 2 }, { x: 4, y: 2 }]);
  });

  it('each rotation moves seat and solid clockwise', () => {
    const expected = [
      { rot: 90, seat: { x: 0, y: 0 }, facing: 'right', solid: [{ x: 1, y: 0 }, { x: 1, y: 1 }] },
      { rot: 180, seat: { x: 1, y: 0 }, facing: 'down', solid: [{ x: 0, y: 1 }, { x: 1, y: 1 }] },
      { rot: 270, seat: { x: 1, y: 1 }, facing: 'left', solid: [{ x: 0, y: 0 }, { x: 0, y: 1 }] },
    ] as const;
    for (const { rot, seat, facing, solid } of expected) {
      const placed = footprint(desk, { x: 0, y: 0, rot });
      expect(placed.seat, `seat at ${rot}`).toEqual(seat);
      expect(placed.facing, `facing at ${rot}`).toBe(facing);
      expect(sorted(placed.solid), `solid at ${rot}`).toEqual(solid);
      expect(placed.sprite).toBe(`desk${rot}`);
      const step = { up: [0, -1], right: [1, 0], down: [0, 1], left: [-1, 0] }[facing];
      expect(placed.monitor).toEqual({ x: seat.x + step[0], y: seat.y + step[1] });
    }
  });

  it('non-square footprint swaps w and h at 90 and 270', () => {
    const sofa = furniture.sofa;
    expect(footprint(sofa, { x: 5, y: 5, rot: 0 })).toMatchObject({ w: 2, h: 1, seat: null, facing: null, monitor: null });
    for (const rot of [90, 270] as const) {
      const placed = footprint(sofa, { x: 5, y: 5, rot });
      expect(placed).toMatchObject({ w: 1, h: 2 });
      expect(sorted(placed.tiles)).toEqual([{ x: 5, y: 5 }, { x: 5, y: 6 }]);
      expect(sorted(placed.solid)).toEqual([{ x: 5, y: 5 }, { x: 5, y: 6 }]);
    }
    expect(footprint(sofa, { x: 5, y: 5, rot: 180 })).toMatchObject({ w: 2, h: 1 });
  });

  it('facing stays rotation-invariant when the seat touches two solid tiles', () => {
    const corner: FurnitureDef = {
      names: { en: 'Corner desk' }, w: 2, h: 2, layer: 'object', seat: [0, 1],
      solid: [[0, 0], [1, 0], [1, 1]], sprites: { 0: 'a', 90: 'b', 180: 'c', 270: 'd' },
    };
    const expected = { 0: 'up', 90: 'right', 180: 'down', 270: 'left' } as const;
    for (const rot of [0, 90, 180, 270] as const) {
      const placed = footprint(corner, { x: 4, y: 7, rot });
      expect(placed.facing, `facing at ${rot}`).toBe(expected[rot]);
      const step = { up: [0, -1], right: [1, 0], down: [0, 1], left: [-1, 0] }[expected[rot]];
      expect(placed.monitor).toEqual({ x: placed.seat!.x + step[0], y: placed.seat!.y + step[1] });
    }
  });

  it('a 3×2 item with an asymmetric solid and seat turns clockwise at an offset', () => {
    // Rot 0 (origin 10,20):  S . .   S = solid, s = seat
    //                        s S S
    const item: FurnitureDef = {
      names: { en: 'Bench desk' }, w: 3, h: 2, layer: 'object', seat: [0, 1],
      solid: [[0, 0], [1, 1], [2, 1]], sprites: { 0: 'a', 90: 'b', 180: 'c', 270: 'd' },
    };
    const cases = [
      { rot: 0, w: 3, h: 2, seat: { x: 10, y: 21 }, facing: 'up',
        solid: [{ x: 10, y: 20 }, { x: 11, y: 21 }, { x: 12, y: 21 }] },
      { rot: 90, w: 2, h: 3, seat: { x: 10, y: 20 }, facing: 'right',
        solid: [{ x: 11, y: 20 }, { x: 10, y: 21 }, { x: 10, y: 22 }] },
      { rot: 180, w: 3, h: 2, seat: { x: 12, y: 20 }, facing: 'down',
        solid: [{ x: 10, y: 20 }, { x: 11, y: 20 }, { x: 12, y: 21 }] },
      { rot: 270, w: 2, h: 3, seat: { x: 11, y: 22 }, facing: 'left',
        solid: [{ x: 11, y: 20 }, { x: 11, y: 21 }, { x: 10, y: 22 }] },
    ] as const;
    for (const { rot, w, h, seat, facing, solid } of cases) {
      const placed = footprint(item, { x: 10, y: 20, rot });
      expect(placed, `rot ${rot}`).toMatchObject({ w, h, seat, facing });
      expect(sorted(placed.solid), `solid at ${rot}`).toEqual(solid);
      expect(placed.tiles).toHaveLength(6);
      for (const tile of placed.tiles) {
        expect(tile.x >= 10 && tile.x < 10 + w && tile.y >= 20 && tile.y < 20 + h, `tile at ${rot}`).toBe(true);
      }
    }
  });

  it('sofa and bookshelf at 180 keep their tiles in place', () => {
    for (const kind of ['sofa', 'bookshelf'] as const) {
      expect(sorted(footprint(furniture[kind], { x: 3, y: 4, rot: 180 }).tiles)).toEqual([{ x: 3, y: 4 }, { x: 4, y: 4 }]);
    }
  });

  it('a non-solid item reports no solid tiles', () => {
    const placed = footprint(furniture.rug, { x: 1, y: 1, rot: 0 });
    expect(placed.tiles).toHaveLength(20);
    expect(placed.solid).toEqual([]);
  });

  it('refuses a rotation the pack has no sprite for', () => {
    expect(() => footprint(furniture.table, { x: 0, y: 0, rot: 90 })).toThrow(/rotation 90/);
  });
});

describe('rotations', () => {
  it('nextRotation skips rotations without a sprite', () => {
    const shelf = furniture.bookshelf;
    expect(rotationsOf(shelf)).toEqual([0, 180]);
    expect(nextRotation(shelf, 0)).toBe(180);
    expect(nextRotation(shelf, 180)).toBe(0);
    expect(rotationsOf(desk)).toEqual([0, 90, 180, 270]);
    expect(nextRotation(desk, 270)).toBe(0);
    expect(nextRotation(furniture.table, 0)).toBe(0);
  });
});
