import type { OfficeLayout } from '@shared/types';
import type { AtlasDef, FurnitureCatalog, Rect } from './atlas';
import type { FloorMap } from './floor';
import { footprint, type Point } from './furniture';
import type { ActorView } from './sim';

const tile = 16;
const bubbleLift = 29;
const bubbleBob = 2;

function body(actor: ActorView): Rect {
  return { x: actor.x, y: actor.y - tile, w: tile, h: 2 * tile };
}

function bubble(actor: ActorView): Rect {
  return { x: actor.x, y: actor.y - bubbleLift, w: tile, h: tile + bubbleBob };
}

function monitor(desk: FloorMap['desks'][number]): Rect {
  return { x: desk.monitor.x * tile, y: desk.monitor.y * tile + (desk.facing === 'up' ? 1 : 0), w: tile, h: tile };
}

function tileRect({ x, y }: { x: number; y: number }): Rect {
  return { x: x * tile, y: y * tile, w: tile, h: tile };
}

function backingRect({ x, y, w, h }: Rect, scale: number): Rect {
  const left = Math.round(x * scale);
  const top = Math.round(y * scale);
  return { x: left, y: top, w: Math.round((x + w) * scale) - left, h: Math.round((y + h) * scale) - top };
}

function byDepth(a: ActorView, b: ActorView): number { return a.y - b.y; }

export interface EditOverlay {
  grid: boolean;
  selectedId: string | null;
  ghost: { sprite: string; x: number; y: number; ok: boolean } | null;
  issueTiles: Point[];
  /** Keyboard cursor tile, outlined. */
  cursor?: Point | null;
}

export function drawScene(ctx: CanvasRenderingContext2D, atlas: { image: CanvasImageSource; def: AtlasDef },
  floor: FloorMap, actors: ActorView[], opts: { scale: number; frame: number; hoverId: string | null; edit?: EditOverlay }): void {
  const { scale, frame, hoverId, edit } = opts;
  const { sprites, characters } = atlas.def;
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, Math.round(floor.cols * tile * scale), Math.round(floor.rows * tile * scale));

  function sprite(rect: Rect, x: number, y: number, flip = false) {
    const dest = backingRect({ x, y, w: rect.w, h: rect.h }, scale);
    if (flip) {
      ctx.save();
      ctx.translate(dest.x + dest.w, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(atlas.image, rect.x, rect.y, rect.w, rect.h, flip ? 0 : dest.x, dest.y, dest.w, dest.h);
    if (flip) ctx.restore();
  }

  floor.tiles.forEach((kind, i) => {
    const painted = Object.hasOwn(sprites, floor.paint[i] ?? '') ? sprites[floor.paint[i]] : undefined;
    sprite(painted ?? (kind === 'wall' ? sprites.wall : sprites.floor), i % floor.cols * tile, Math.floor(i / floor.cols) * tile);
  });
  for (const layer of ['floor', 'object'] as const) {
    for (const item of floor.furniture) {
      if (item.layer === layer && Object.hasOwn(sprites, item.sprite)) sprite(sprites[item.sprite], item.x * tile, item.y * tile);
    }
  }
  if (edit) {
    // Edit mode: no actors; overlays sit above the furniture.
    for (const desk of floor.desks) sprite(sprites.monitorOff, monitor(desk).x, monitor(desk).y);
    drawEdit(edit);
    return;
  }
  const activeDesks = new Set(actors.filter(actor => actor.deskId && !actor.leaving &&
    (actor.mood === 'work' || actor.mood === 'approval')).map(actor => actor.deskId));
  for (const desk of floor.desks) {
    const { x, y } = monitor(desk);
    sprite(activeDesks.has(desk.id) ? sprites.monitorOn : sprites.monitorOff, x, y);
  }

  function fill(rect: Rect, color: string) {
    const dest = backingRect(rect, scale);
    ctx.fillStyle = color;
    ctx.fillRect(dest.x, dest.y, Math.max(1, dest.w), Math.max(1, dest.h));
  }

  function drawEdit({ grid, selectedId, ghost, issueTiles, cursor }: EditOverlay) {
    const width = floor.cols * tile;
    const height = floor.rows * tile;
    const line = 1 / scale;
    if (grid) {
      for (let x = 0; x <= floor.cols; x++) fill({ x: Math.min(x * tile, width - line), y: 0, w: line, h: height }, '#fff0cd22');
      for (let y = 0; y <= floor.rows; y++) fill({ x: 0, y: Math.min(y * tile, height - line), w: width, h: line }, '#fff0cd22');
    }
    for (const point of issueTiles) fill(tileRect(point), '#e0483866');
    const selected = floor.furniture.find(item => item.id === selectedId);
    const box = selected && Object.hasOwn(sprites, selected.sprite) ? sprites[selected.sprite] : undefined;
    if (selected && box) {
      const x = selected.x * tile;
      const y = selected.y * tile;
      const edge = 2 / scale;
      fill({ x, y, w: box.w, h: edge }, '#ffd36b');
      fill({ x, y: y + box.h - edge, w: box.w, h: edge }, '#ffd36b');
      fill({ x, y, w: edge, h: box.h }, '#ffd36b');
      fill({ x: x + box.w - edge, y, w: edge, h: box.h }, '#ffd36b');
    }
    if (ghost && Object.hasOwn(sprites, ghost.sprite)) {
      const rect = sprites[ghost.sprite];
      ctx.save();
      ctx.globalAlpha = 0.6;
      sprite(rect, ghost.x * tile, ghost.y * tile);
      ctx.restore();
      if (!ghost.ok) fill({ x: ghost.x * tile, y: ghost.y * tile, w: rect.w, h: rect.h }, '#e0483880');
    }
    if (cursor) {
      const x = cursor.x * tile;
      const y = cursor.y * tile;
      const edge = 1 / scale;
      fill({ x, y, w: tile, h: edge }, '#7fd6ff');
      fill({ x, y: y + tile - edge, w: tile, h: edge }, '#7fd6ff');
      fill({ x, y, w: edge, h: tile }, '#7fd6ff');
      fill({ x: x + tile - edge, y, w: edge, h: tile }, '#7fd6ff');
    }
  }

  const sorted = [...actors].sort(byDepth);
  for (const actor of sorted) {
    const { x, y } = body(actor);
    if (actor.id === hoverId) {
      ctx.fillStyle = '#fff0cd66';
      const highlight = backingRect({ x, y: y + 2 * tile - 3, w: tile, h: 3 }, scale);
      ctx.fillRect(highlight.x, highlight.y, highlight.w, highlight.h);
    }
    const side = actor.frame.startsWith('walkSide') || actor.frame.startsWith('typeSide');
    sprite(characters[actor.appearance][actor.frame], x, y, actor.facing === 'left' && side);
  }
  for (const actor of sorted) {
    if (actor.leaving) continue;
    const { x, y } = bubble(actor);
    if (actor.mood === 'approval') sprite(sprites.bubble, x, y + Math.floor(frame / 16) % 2 * bubbleBob);
    if (actor.mood === 'error') sprite(sprites.markError, x, y);
  }
}

export function hitTest(floor: FloorMap, actors: ActorView[], px: number, py: number, scale: number):
  { actorId: string; part: 'body' | 'bubble' } | { deskId: string } | null {
  const contains = (rect: Rect) => {
    const { x, y, w, h } = backingRect(rect, scale);
    return px >= x && px < x + w && py >= y && py < y + h;
  };
  const frontFirst = actors.filter(actor => !actor.leaving).sort(byDepth).reverse();
  const approving = frontFirst.find(actor => actor.mood === 'approval' && contains(bubble(actor)));
  if (approving) return { actorId: approving.id, part: 'bubble' };
  const actor = frontFirst.find(actor => contains(body(actor)));
  if (actor) return { actorId: actor.id, part: 'body' };
  // Every desk tile, the visible monitor and the seat (the chair is part of the desk sprite).
  const desk = floor.desks.find(desk => contains(tileRect(desk.monitor)) || contains(monitor(desk)) ||
    contains(tileRect(desk.seat)) || (desk.tiles ?? []).some(point => contains(tileRect(point))));
  return desk ? { deskId: desk.id } : null;
}

/** The tile under a backing-store pixel, or null outside the floor. */
export function tileAt(floor: FloorMap, px: number, py: number, scale: number): Point | null {
  const x = Math.floor(px / (tile * scale));
  const y = Math.floor(py / (tile * scale));
  return x >= 0 && y >= 0 && x < floor.cols && y < floor.rows ? { x, y } : null;
}

/** The top-most furniture on a tile: the last object-layer item, else the last floor-layer item. */
export function furnitureAt(floor: FloorMap, layout: OfficeLayout, catalog: FurnitureCatalog, point: Point): string | null {
  if (!tileAt(floor, point.x * tile, point.y * tile, 1)) return null;
  let below: string | null = null;
  for (let i = layout.furniture.length - 1; i >= 0; i--) {
    const item = layout.furniture[i];
    const def = Object.hasOwn(catalog.furniture, item.kind) ? catalog.furniture[item.kind] : undefined;
    if (!def || def.sprites[item.rot] === undefined) continue;
    if (!footprint(def, item).tiles.some(({ x, y }) => x === point.x && y === point.y)) continue;
    if (def.layer === 'object') return item.id;
    below ??= item.id;
  }
  return below;
}
