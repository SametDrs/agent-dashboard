import type { FurnitureDef, Rotation } from './atlas';

export interface Point { x: number; y: number }
export type Facing = 'up' | 'down' | 'left' | 'right';

export interface Placed {
  tiles: Point[];
  solid: Point[];
  seat: Point | null;
  facing: Facing | null;
  monitor: Point | null;
  sprite: string;
  w: number;
  h: number;
}

const allRotations: readonly Rotation[] = [0, 90, 180, 270];
const directions: readonly (readonly [Facing, number, number])[] = [
  ['up', 0, -1], ['right', 1, 0], ['down', 0, 1], ['left', -1, 0],
];

function byRow(a: Point, b: Point): number { return a.y - b.y || a.x - b.x; }

export function rotationsOf(def: FurnitureDef): Rotation[] {
  return allRotations.filter(rot => def.sprites[rot] !== undefined);
}

export function nextRotation(def: FurnitureDef, rot: Rotation): Rotation {
  const available = rotationsOf(def);
  const start = allRotations.indexOf(rot);
  for (let step = 1; step <= allRotations.length; step++) {
    const candidate = allRotations[(start + step) % allRotations.length];
    if (available.includes(candidate)) return candidate;
  }
  return rot;
}

/** Clockwise turns of a rot-0 relative tile; (x, y) becomes (h - 1 - y, x) and w/h swap per quarter turn. */
function turn(tile: readonly [number, number], def: FurnitureDef, rot: Rotation): Point {
  let [x, y] = tile;
  let h = def.h;
  let w = def.w;
  for (let quarter = 0; quarter < rot / 90; quarter++) {
    [x, y] = [h - 1 - y, x];
    [w, h] = [h, w];
  }
  return { x, y };
}

export function footprint(def: FurnitureDef, item: { x: number; y: number; rot: Rotation }): Placed {
  const sprite = def.sprites[item.rot];
  if (sprite === undefined) throw new RangeError(`This furniture has no sprite for rotation ${item.rot}`);
  const turned = item.rot % 180 !== 0;
  const at = (tile: readonly [number, number]): Point => {
    const { x, y } = turn(tile, def, item.rot);
    return { x: item.x + x, y: item.y + y };
  };

  const rel: [number, number][] = [];
  for (let y = 0; y < def.h; y++) for (let x = 0; x < def.w; x++) rel.push([x, y]);
  const tiles = rel.map(at).sort(byRow);
  const solid = (def.solid === 'all' ? rel : def.solid).map(at).sort(byRow);
  const seat = def.seat ? at(def.seat) : null;

  let facing: Facing | null = null;
  let monitor: Point | null = null;
  if (seat) {
    const hit = directions.find(([, dx, dy]) => solid.some(tile => tile.x === seat.x + dx && tile.y === seat.y + dy));
    if (hit) {
      facing = hit[0];
      monitor = { x: seat.x + hit[1], y: seat.y + hit[2] };
    }
  }
  return { tiles, solid, seat, facing, monitor, sprite, w: turned ? def.h : def.w, h: turned ? def.w : def.h };
}
