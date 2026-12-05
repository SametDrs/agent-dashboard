import type { AtlasDef, Rect } from './atlas';
import type { FloorMap } from './floor';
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

export function drawScene(ctx: CanvasRenderingContext2D, atlas: { image: CanvasImageSource; def: AtlasDef },
  floor: FloorMap, actors: ActorView[], opts: { scale: number; frame: number; hoverId: string | null }): void {
  const { scale, frame, hoverId } = opts;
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
  const activeDesks = new Set(actors.filter(actor => actor.deskId && !actor.leaving &&
    (actor.mood === 'work' || actor.mood === 'approval')).map(actor => actor.deskId));
  for (const desk of floor.desks) {
    const { x, y } = monitor(desk);
    sprite(activeDesks.has(desk.id) ? sprites.monitorOn : sprites.monitorOff, x, y);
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
  // The monitor tile, the visible monitor and the seat (the chair is part of the desk sprite).
  const desk = floor.desks.find(desk => contains(tileRect(desk.monitor)) || contains(monitor(desk)) ||
    contains(tileRect(desk.seat)));
  return desk ? { deskId: desk.id } : null;
}
