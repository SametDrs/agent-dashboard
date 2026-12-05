import type { OfficeFurniture, OfficeLayout, Provider } from '@shared/types';
import type { FurnitureCatalog, FurnitureDef, PaintDef } from './atlas';
import type { Desk, FloorMap, TileKind } from './floor';
import { footprint, type Placed, type Point } from './furniture';
import { reachable } from './sim';

export interface LayoutIssue {
  code: 'no-door' | 'many-doors' | 'door-off-edge' | 'out-of-bounds' | 'overlap' | 'wall-mount' | 'on-wall'
    | 'seat-unreachable' | 'door-blocked' | 'lounge-unreachable' | 'unknown-kind' | 'unsupported-rotation' | 'unknown-paint'
    | 'paint-kind';
  furnitureId?: string;
  x?: number;
  y?: number;
  blocking: boolean;
}

const providerIds: readonly Provider[] = ['claude', 'codex', 'agy'];

function own<T>(map: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

function key({ x, y }: Point): string {
  return `${x},${y}`;
}

function onRing(layout: { cols: number; rows: number }, { x, y }: Point): boolean {
  return x === 0 || y === 0 || x === layout.cols - 1 || y === layout.rows - 1;
}

function inside(layout: { cols: number; rows: number }, { x, y }: Point): boolean {
  return x >= 0 && y >= 0 && x < layout.cols && y < layout.rows;
}

/** The placed footprint, or null when the kind or rotation is unknown to the pack. */
function place(catalog: FurnitureCatalog, item: OfficeFurniture): { def: FurnitureDef; placed: Placed } | null {
  const def = own(catalog.furniture, item.kind);
  if (!def || def.sprites[item.rot] === undefined) return null;
  return { def, placed: footprint(def, item) };
}

function firstPaint(catalog: FurnitureCatalog, kind: PaintDef['kind']): string | undefined {
  return Object.keys(catalog.paints).find(id => catalog.paints[id].kind === kind);
}

/** The phase 7 floor as a layout. Kinds the pack lacks are left out; validateLayout then reports a missing door. */
export function templateLayout({ providers, roleIds, spares = 3 }: {
  providers: Provider[];
  roleIds: string[];
  spares?: number;
}, catalog: FurnitureCatalog): OfficeLayout {
  const desks: { id: string; use?: OfficeFurniture['use'] }[] = [
    ...Array.from(new Set(providers), provider => ({ id: `main:${provider}`, use: `main:${provider}` as const })),
    ...Array.from(new Set(roleIds), roleId => ({ id: `role:${roleId}`, use: `role:${roleId}` as const })),
    ...Array.from({ length: spares }, (_, i) => ({ id: `spare:${i}` })),
  ];
  const cols = 24;
  const desksPerRow = 4;
  const rows = Math.max(14, 3 + Math.ceil(desks.length / desksPerRow) * 3 + 3);
  let tiles = '';
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) tiles += onRing({ cols, rows }, { x, y }) ? 'w' : 'f';
  }
  const floorPaint = firstPaint(catalog, 'floor');
  const wallPaint = firstPaint(catalog, 'wall');
  const palette = [floorPaint ?? 'floor', wallPaint ?? 'wall'];

  const furniture: OfficeFurniture[] = [];
  const add = (item: OfficeFurniture) => {
    if (own(catalog.furniture, item.kind)) furniture.push(item);
  };
  for (let x = 6, n = 0; x < cols - 1; x += 6, n++) add({ id: `window:${n}`, kind: 'window', x, y: 0, rot: 0 });
  // The pack's door kind, whatever it is called (the atlas has exactly one), so the template never lacks a door.
  const doorKind = Object.keys(catalog.furniture).find(kind => catalog.furniture[kind].door) ?? 'door';
  add({ id: 'door', kind: doorKind, x: Math.floor(cols / 2), y: rows - 1, rot: 0 });
  const lounge = { x: cols - 6, y: rows - 6 };
  add({ id: 'rug', kind: 'rug', ...lounge, rot: 0 });
  add({ id: 'sofa', kind: 'sofa', ...lounge, rot: 0 });
  add({ id: 'plant', kind: 'plant', x: lounge.x + 4, y: lounge.y, rot: 0 });
  add({ id: 'table', kind: 'table', x: lounge.x + 2, y: lounge.y + 2, rot: 0 });
  desks.forEach(({ id, use }, i) => {
    const item: OfficeFurniture = { id, kind: 'desk', x: 2 + (i % desksPerRow) * 4, y: 3 + Math.floor(i / desksPerRow) * 3, rot: 0 };
    add(use ? { ...item, use } : item);
  });

  return {
    v: 1, cols, rows, tiles, palette, paint: Array.from(tiles, kind => kind === 'w' ? 1 : 0), furniture, appearances: {},
  };
}

function deskKind(use: OfficeFurniture['use'], ctx: { providers: Provider[]; roleIds: string[] }, taken: Set<string>):
  Pick<Desk, 'kind' | 'provider' | 'roleId'> {
  if (!use || use === 'spare' || taken.has(use)) return { kind: 'spare' };
  if (use.startsWith('main:')) {
    const provider = providerIds.find(id => `main:${id}` === use);
    if (provider && ctx.providers.includes(provider)) {
      taken.add(use);
      return { kind: 'main', provider };
    }
  } else if (use.startsWith('role:')) {
    const roleId = use.slice('role:'.length);
    if (ctx.roleIds.includes(roleId)) {
      taken.add(use);
      return { kind: 'role', roleId };
    }
  }
  return { kind: 'spare' };
}

/** Whether buildFloor keeps the item: a known kind whose footprint is fully inside the grid. */
export function placedInside(layout: OfficeLayout, catalog: FurnitureCatalog, item: OfficeFurniture): boolean {
  const found = place(catalog, item);
  return !!found && found.placed.tiles.every(tile => inside(layout, tile));
}

export function buildFloor(layout: OfficeLayout, catalog: FurnitureCatalog,
  ctx: { providers: Provider[]; roleIds: string[] }): FloorMap {
  const { cols, rows } = layout;
  const tiles: TileKind[] = Array.from(layout.tiles, kind => kind === 'w' ? 'wall' : 'floor');
  const fallback = { floor: firstPaint(catalog, 'floor'), wall: firstPaint(catalog, 'wall') };
  const paint = tiles.map((kind, i) => {
    const id = layout.palette[layout.paint[i]];
    const def = id === undefined ? undefined : own(catalog.paints, id);
    const paintId = def ? id : kind === 'wall' ? fallback.wall : fallback.floor;
    return paintId === undefined ? kind : catalog.paints[paintId].sprite;
  });

  const furniture: FloorMap['furniture'] = [];
  const desks: Desk[] = [];
  const loungeKeys = new Set<string>();
  const lounge: Point[] = [];
  const taken = new Set<string>();
  let door: Point | undefined;
  const solids: Point[] = [];
  for (const item of layout.furniture) {
    // Unknown kinds and footprints past the edge are skipped; validateLayout reports them.
    if (!placedInside(layout, catalog, item)) continue;
    const { def, placed } = place(catalog, item)!;
    furniture.push({ id: item.id, sprite: placed.sprite, x: item.x, y: item.y, layer: def.layer });
    solids.push(...placed.solid);
    if (def.door && !door) door = { x: item.x, y: item.y };
    if (def.area === 'lounge') {
      for (const tile of placed.tiles) {
        if (!loungeKeys.has(key(tile))) {
          loungeKeys.add(key(tile));
          lounge.push(tile);
        }
      }
    }
    if (placed.seat) {
      const facing = placed.facing ?? 'up';
      const monitor = placed.monitor ?? placed.seat;
      desks.push({ id: item.id, ...deskKind(item.use, ctx, taken), x: item.x, y: item.y, seat: placed.seat, facing, monitor,
        tiles: placed.tiles });
    }
  }
  for (const { x, y } of solids) {
    if (tiles[y * cols + x] === 'floor') tiles[y * cols + x] = 'blocked';
  }
  door ??= { x: Math.floor(cols / 2), y: rows - 1 };
  tiles[door.y * cols + door.x] = 'floor';

  const walkable = (tile: Point) => tiles[tile.y * cols + tile.x] === 'floor';
  const loungeTiles = lounge.filter(walkable);
  const floor: FloorMap = { cols, rows, tiles, paint, desks, lounge: loungeTiles, waiting: [], door, furniture };

  // Waiting spots: walkable tiles nearest the lounge (the door without one), never a seat, lounge or door tile.
  const fromDoor = new Set(reachable(floor, door).map(key));
  const anchors = loungeTiles.filter(tile => fromDoor.has(key(tile)));
  const excluded = new Set([...loungeTiles.map(key), ...desks.map(desk => key(desk.seat)), key(door)]);
  const mains = desks.filter(desk => desk.kind === 'main').length;
  const roles = desks.filter(desk => desk.kind === 'role').length;
  // Each main agent may bring two waiting subagents, as on the phase 7 floor.
  const count = Math.max(4, desks.length, mains * 3 + roles);
  floor.waiting = reachable(floor, anchors.length ? anchors : [door])
    .filter(tile => !excluded.has(key(tile))).slice(0, count);
  return floor;
}

export function validateLayout(layout: OfficeLayout, catalog: FurnitureCatalog): LayoutIssue[] {
  const issues: LayoutIssue[] = [];
  const tileAt = ({ x, y }: Point) => layout.tiles[y * layout.cols + x];
  const occupied = { floor: new Map<string, string>(), object: new Map<string, string>() };
  let doors = 0;

  for (const item of layout.furniture) {
    const found = place(catalog, item);
    if (!found) {
      // A known kind without the saved rotation would drop a desk silently; that blocks.
      const known = own(catalog.furniture, item.kind) !== undefined;
      issues.push(known ? { code: 'unsupported-rotation', furnitureId: item.id, blocking: true }
        : { code: 'unknown-kind', furnitureId: item.id, blocking: false });
      continue;
    }
    const { def, placed } = found;
    if (!placed.tiles.every(tile => inside(layout, tile))) {
      issues.push({ code: 'out-of-bounds', furnitureId: item.id, blocking: true });
      continue;
    }
    if (def.door) {
      doors++;
      if (doors > 1) issues.push({ code: 'many-doors', furnitureId: item.id, blocking: true });
      const corner = (item.x === 0 || item.x === layout.cols - 1) && (item.y === 0 || item.y === layout.rows - 1);
      if (!onRing(layout, item) || corner) {
        issues.push({ code: 'door-off-edge', furnitureId: item.id, x: item.x, y: item.y, blocking: true });
      }
    }
    if (def.mount === 'wall') {
      const off = placed.tiles.find(tile => tileAt(tile) !== 'w');
      if (off) issues.push({ code: 'wall-mount', furnitureId: item.id, ...off, blocking: true });
    } else {
      const wall = placed.tiles.find(tile => tileAt(tile) === 'w');
      if (wall) issues.push({ code: 'on-wall', furnitureId: item.id, ...wall, blocking: true });
    }
    const layer = occupied[def.layer];
    const clash = placed.tiles.find(tile => layer.has(key(tile)));
    if (clash) issues.push({ code: 'overlap', furnitureId: item.id, ...clash, blocking: true });
    for (const tile of placed.tiles) if (!layer.has(key(tile))) layer.set(key(tile), item.id);
  }
  if (doors === 0) issues.push({ code: 'no-door', blocking: true });

  const reported = new Set<number>();
  for (let i = 0; i < layout.paint.length; i++) {
    const index = layout.paint[i];
    const id = layout.palette[index];
    const def = id === undefined ? undefined : own(catalog.paints, id);
    const at = { x: i % layout.cols, y: Math.floor(i / layout.cols) };
    if (!def) {
      if (!reported.has(index)) issues.push({ code: 'unknown-paint', ...at, blocking: false });
      reported.add(index);
    } else if ((def.kind === 'wall') !== (layout.tiles[i] === 'w')) {
      if (!reported.has(index)) issues.push({ code: 'paint-kind', ...at, blocking: true });
      reported.add(index);
    }
  }

  if (doors > 0) {
    const floor = buildFloor(layout, catalog, { providers: [], roleIds: [] });
    const fromDoor = new Set(reachable(floor, floor.door).map(key));
    const doorOff = issues.some(issue => issue.code === 'door-off-edge');
    if (fromDoor.size < 2 && !doorOff) issues.push({ code: 'door-blocked', ...floor.door, blocking: true });
    else if (floor.lounge.length && !floor.lounge.some(tile => fromDoor.has(key(tile)))) {
      issues.push({ code: 'lounge-unreachable', ...floor.lounge[0], blocking: true });
    }
    for (const desk of floor.desks) {
      if (!fromDoor.has(key(desk.seat))) {
        issues.push({ code: 'seat-unreachable', furnitureId: desk.id, ...desk.seat, blocking: true });
      }
    }
  }
  return issues;
}
