import type { AtlasDef, Rect } from './atlas';
import type { FloorMap } from './floor';
import type { ActorView } from './sim';

const tile = 16;
const bubbleLift = 29;
const bubbleBob = 2;

function body(actor: ActorView): Rect {
  return { x: Math.round(actor.x), y: Math.round(actor.y) - tile, w: tile, h: 2 * tile };
}

function bubble(actor: ActorView): Rect {
  return { x: Math.round(actor.x), y: Math.round(actor.y) - bubbleLift, w: tile, h: tile + bubbleBob };
}

function byDepth(a: ActorView, b: ActorView): number { return a.y - b.y; }

export function drawScene(ctx: CanvasRenderingContext2D, atlas: { image: CanvasImageSource; def: AtlasDef },
  floor: FloorMap, actors: ActorView[], opts: { scale: number; frame: number; hoverId: string | null }): void {
  const { scale, frame, hoverId } = opts;
  const { sprites, characters } = atlas.def;
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, floor.cols * tile * scale, floor.rows * tile * scale);

  function sprite(rect: Rect, x: number, y: number, flip = false) {
    if (flip) {
      ctx.save();
      ctx.translate((x + rect.w) * scale, 0);
      ctx.scale(-1, 1);
      x = 0;
    }
    ctx.drawImage(atlas.image, rect.x, rect.y, rect.w, rect.h, x * scale, y * scale, rect.w * scale, rect.h * scale);
    if (flip) ctx.restore();
  }

  floor.tiles.forEach((kind, i) => sprite(kind === 'wall' ? sprites.wall : sprites.floor,
    i % floor.cols * tile, Math.floor(i / floor.cols) * tile));
  for (const item of floor.furniture) sprite(sprites[item.sprite], item.x * tile, item.y * tile);
  const activeDesks = new Set(actors.filter(actor => actor.deskId && !actor.leaving &&
    (actor.mood === 'work' || actor.mood === 'approval')).map(actor => actor.deskId));
  for (const desk of floor.desks) sprite(activeDesks.has(desk.id) ? sprites.monitorOn : sprites.monitorOff,
    desk.x * tile + tile / 2, desk.y * tile - 3);

  const sorted = [...actors].sort(byDepth);
  for (const actor of sorted) {
    const { x, y } = body(actor);
    if (actor.id === hoverId) {
      ctx.fillStyle = '#fff0cd66';
      ctx.fillRect(x * scale, (y + 2 * tile - 3) * scale, tile * scale, 3 * scale);
    }
    sprite(characters[actor.appearance][actor.frame], x, y, actor.facing === 'left' && actor.frame.startsWith('walkSide'));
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
  const x = px / scale;
  const y = py / scale;
  const contains = (rect: Rect) => x >= rect.x && x < rect.x + rect.w && y >= rect.y && y < rect.y + rect.h;
  const frontFirst = actors.filter(actor => !actor.leaving).sort(byDepth).reverse();
  const approving = frontFirst.find(actor => actor.mood === 'approval' && contains(bubble(actor)));
  if (approving) return { actorId: approving.id, part: 'bubble' };
  const actor = frontFirst.find(actor => contains(body(actor)));
  if (actor) return { actorId: actor.id, part: 'body' };
  const desk = floor.desks.find(desk => contains({ x: desk.x * tile, y: desk.y * tile, w: 2 * tile, h: tile }));
  return desk ? { deskId: desk.id } : null;
}
