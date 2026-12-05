import { describe, expect, it, vi } from 'vitest';
import { parseAtlas } from './atlas';
import atlasJson from './assets/atlas.json';
import { floorTemplate } from './floor';
import { drawScene, hitTest } from './render';
import type { ActorView } from './sim';

const floor = floorTemplate({ providers: ['claude'], roleIds: [] });
const def = parseAtlas(atlasJson);
const atlas = { image: {} as CanvasImageSource, def };

function actor(id: string, options: Partial<ActorView> = {}): ActorView {
  return { id, x: 32, y: 64, mood: 'work', facing: 'right', frame: 'idle', leaving: false,
    appearance: 'p-claude', deskId: 'main:claude', ...options };
}

function record(actors: ActorView[]) {
  const drawImage = vi.fn();
  const ctx = { drawImage, clearRect: vi.fn(), imageSmoothingEnabled: true } as unknown as CanvasRenderingContext2D;
  drawScene(ctx, atlas, floor, actors, { scale: 2, frame: 0, hoverId: null });
  return { ctx, calls: drawImage.mock.calls, sources: drawImage.mock.calls.map(([, x, y]) => [x, y]) };
}

describe('office renderer', () => {
  it('draws floor before furniture before actors, actors sorted by y', () => {
    const { ctx, calls, sources } = record([actor('front', { y: 80 }), actor('back', { y: 64 })]);
    const source = ({ x, y }: { x: number; y: number }) => [x, y];
    expect(sources.slice(0, floor.cols * floor.rows)).toContainEqual(source(def.sprites.floor));
    expect(sources.findIndex(rect => rect.toString() === source(def.sprites.desk).toString())).toBeGreaterThanOrEqual(floor.cols * floor.rows);
    expect(sources.slice(-2)).toEqual([source(def.characters['p-claude'].idle), source(def.characters['p-claude'].idle)]);
    expect(calls.at(-2)?.[6]).toBeLessThan(calls.at(-1)?.[6]);
    expect(calls.at(-1)?.slice(7)).toEqual([32, 64]);
    expect(ctx.imageSmoothingEnabled).toBe(false);
  });

  it('draws a bubble only for an active approval', () => {
    const { sources } = record([actor('work'), actor('idle', { mood: 'idle' }), actor('err', { mood: 'error' }),
      actor('approval', { mood: 'approval' }), actor('leaving', { mood: 'approval', leaving: true })]);
    const { x, y } = def.sprites.bubble;
    expect(sources.filter(([sx, sy]) => sx === x && sy === y)).toHaveLength(1);
  });

  it('hitTest prefers the bubble over the body and the body over the desk', () => {
    const approving = actor('approval', { mood: 'approval' });
    const front = actor('front', { y: 48 });
    expect(hitTest(floor, [approving, front], 38 * 2, 46 * 2, 2)).toEqual({ actorId: 'approval', part: 'bubble' });
    expect(hitTest(floor, [approving], 38 * 2, 56 * 2, 2)).toEqual({ actorId: 'approval', part: 'body' });
    expect(hitTest(floor, [], 38 * 2, 56 * 2, 2)).toEqual({ deskId: 'main:claude' });
  });
});
