import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { parseAtlas } from './atlas';
import atlasJson from './assets/atlas.json';
import { floorTemplate } from './floor';
import { drawScene, furnitureAt, hitTest, tileAt } from './render';
import { bundledCatalog } from './floor';
import { templateLayout } from './layout';
import type { OfficeActor } from './actors';
import { OfficeSim, type ActorView } from './sim';

const floor = floorTemplate({ providers: ['claude', 'codex'], roleIds: [] });
const png = readFileSync('ui/src/office/assets/atlas.png');
const def = parseAtlas(atlasJson, { width: png.readUInt32BE(16), height: png.readUInt32BE(20) });
const atlas = { image: {} as CanvasImageSource, def };

function actor(id: string, options: Partial<ActorView> = {}): ActorView {
  return { id, x: 32, y: 64, mood: 'work', facing: 'right', frame: 'idle', leaving: false,
    appearance: 'p-claude', deskId: 'main:claude', ...options };
}

function record(actors: ActorView[], scale = 2) {
  const drawImage = vi.fn();
  const ctx = { drawImage, clearRect: vi.fn(), imageSmoothingEnabled: true } as unknown as CanvasRenderingContext2D;
  drawScene(ctx, atlas, floor, actors, { scale, frame: 0, hoverId: null });
  return { ctx, calls: drawImage.mock.calls, sources: drawImage.mock.calls.map(([, x, y]) => [x, y]) };
}

describe('office renderer', () => {
  it('draws Claude typing and Codex awaiting approval on their chairs, lined up with their monitors', () => {
    const sim = new OfficeSim(floor, 1);
    sim.update((['claude', 'codex'] as const).map((provider): OfficeActor => ({
      id: provider, provider, kind: 'main', workspaceId: 'floor', roleId: null,
      parentId: null, label: provider, mood: provider === 'claude' ? 'work' : 'approval',
      sessionId: provider, agentId: null, approval: null, appearance: `p-${provider}`,
    })));
    for (let i = 0; i < 160; i++) sim.tick(50);
    const seated = sim.view();
    const { calls } = record(seated);
    const draws = ({ x, y }: { x: number; y: number }) => calls.filter(([, sx, sy]) => sx === x && sy === y);

    for (const view of seated) {
      const desk = floor.desks.find(desk => desk.id === view.deskId)!;
      const x = desk.seat.x * 16;
      const y = desk.seat.y * 16;
      expect(view).toMatchObject({ x, y, facing: 'up' });
      expect(draws(def.sprites.desk0).some(call => call[5] === desk.x * 32 && call[6] === desk.y * 32)).toBe(true);
      const monitor = draws(def.sprites.monitorOn).find(call => call[5] === x * 2);
      expect(monitor?.[6]).toBeGreaterThanOrEqual(desk.y * 32);
      const frames = def.characters[view.appearance];
      const type0 = draws(frames.type0);
      const type1 = draws(frames.type1);
      expect([...type0, ...type1].map(call => call.slice(5))).toEqual([[x * 2, (y - 16) * 2, 32, 64]]);
      if (view.mood === 'approval') {
        expect(type0).toHaveLength(1);
        expect(draws(def.sprites.bubble).map(call => call.slice(5, 7))).toEqual([[x * 2, (y - 29) * 2]]);
      }
    }
    sim.tick(250);
    expect(sim.view()[0].frame).not.toBe(seated[0].frame);
    expect(sim.view()[1].frame).toBe('type0');
  });

  it('snaps sub-tile sprite positions and hit bounds to backing pixels at fractional scale', () => {
    const scale = 1.75 * 1.25;
    const walking = actor('walking', { x: 32.6, y: 64.9, frame: 'walkSide0' });
    const { calls } = record([walking], scale);
    expect(calls.at(-1)?.slice(5)).toEqual([71, 107, 35, 70]);
    expect(hitTest(floor, [walking], 71, 107, scale)).toEqual({ actorId: walking.id, part: 'body' });
  });

  it('draws floor before furniture before actors, actors sorted by y', () => {
    const { ctx, calls, sources } = record([actor('front', { y: 80 }), actor('back', { y: 64 })]);
    const source = ({ x, y }: { x: number; y: number }) => [x, y];
    expect(sources.slice(0, floor.cols * floor.rows)).toContainEqual(source(def.sprites['paint:woodWarm']));
    expect(sources.findIndex(rect => rect.toString() === source(def.sprites.desk0).toString())).toBeGreaterThanOrEqual(floor.cols * floor.rows);
    expect(sources.slice(-2)).toEqual([source(def.characters['p-claude'].idle), source(def.characters['p-claude'].idle)]);
    expect(calls.at(-2)?.[6]).toBeLessThan(calls.at(-1)?.[6]);
    expect(calls.at(-1)?.slice(7)).toEqual([32, 64]);
    expect(ctx.imageSmoothingEnabled).toBe(false);
  });

  it('tiles are drawn with their paint sprite', () => {
    const paint = floor.paint.map((sprite, i) => i === floor.cols + 1 ? 'paint:carpetGreen' : i === 1 ? 'paint:wallBrick' : sprite);
    const drawImage = vi.fn();
    const ctx = { drawImage, clearRect: vi.fn() } as unknown as CanvasRenderingContext2D;
    drawScene(ctx, atlas, { ...floor, paint }, [], { scale: 1, frame: 0, hoverId: null });
    const tiles = drawImage.mock.calls.slice(0, floor.cols * floor.rows);
    const at = (i: number) => tiles.find(call => call[5] === i % floor.cols * 16 && call[6] === Math.floor(i / floor.cols) * 16)!;
    expect(at(floor.cols + 1).slice(1, 3)).toEqual([def.sprites['paint:carpetGreen'].x, def.sprites['paint:carpetGreen'].y]);
    expect(at(1).slice(1, 3)).toEqual([def.sprites['paint:wallBrick'].x, def.sprites['paint:wallBrick'].y]);
    expect(at(0).slice(1, 3)).toEqual([def.sprites['paint:wallCream'].x, def.sprites['paint:wallCream'].y]);
  });

  it('floor-layer furniture is drawn before object-layer', () => {
    const furniture = [
      { id: 'plant', sprite: 'plant', x: 3, y: 3, layer: 'object' as const },
      { id: 'rug', sprite: 'rug', x: 2, y: 2, layer: 'floor' as const },
    ];
    const drawImage = vi.fn();
    const ctx = { drawImage, clearRect: vi.fn() } as unknown as CanvasRenderingContext2D;
    drawScene(ctx, atlas, { ...floor, furniture, desks: [] }, [], { scale: 1, frame: 0, hoverId: null });
    const order = drawImage.mock.calls.slice(floor.cols * floor.rows).map(([, x, y]) => `${x},${y}`);
    expect(order).toEqual([`${def.sprites.rug.x},${def.sprites.rug.y}`, `${def.sprites.plant.x},${def.sprites.plant.y}`]);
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

  it('hits the visible monitor wherever it extends beyond the desk', () => {
    const desk = floor.desks[0];
    const monitor = record([]).calls.find(([, sx, sy, , , x]) =>
      sx === def.sprites.monitorOff.x && sy === def.sprites.monitorOff.y && x === desk.seat.x * 32)!;
    expect(hitTest(floor, [], monitor[5], monitor[6] + monitor[8] - 1, 2)).toEqual({ deskId: desk.id });
  });

  it('every desk tile hits the desk, including the second solid tile', () => {
    const desk = floor.desks[0];
    for (const { x, y } of [{ x: desk.x + 1, y: desk.y }, { x: desk.x + 1, y: desk.y + 1 }]) {
      expect(hitTest(floor, [], x * 32 + 8, y * 32 + 8, 2)).toEqual({ deskId: desk.id });
    }
  });

  it('edit mode draws grid, ghost and selection after furniture and no actors', () => {
    const log: string[] = [];
    const ctx = {
      drawImage: vi.fn((_image, sx: number, sy: number) => log.push(`img:${sx},${sy}`)),
      fillRect: vi.fn(() => log.push('rect')), clearRect: vi.fn(), save: vi.fn(), restore: vi.fn(),
      globalAlpha: 1, fillStyle: '',
    } as unknown as CanvasRenderingContext2D;
    const plant = def.sprites.plant;
    drawScene(ctx, atlas, floor, [actor('hidden')], { scale: 1, frame: 0, hoverId: null,
      edit: { grid: true, selectedId: 'main:claude', ghost: { sprite: 'plant', x: 5, y: 5, ok: false }, issueTiles: [{ x: 1, y: 1 }] } });
    const lastFurniture = log.lastIndexOf(`img:${def.sprites.desk0.x},${def.sprites.desk0.y}`);
    const ghost = log.lastIndexOf(`img:${plant.x},${plant.y}`);
    expect(lastFurniture).toBeGreaterThan(0);
    expect(log.indexOf('rect')).toBeGreaterThan(lastFurniture);
    expect(ghost).toBeGreaterThan(log.indexOf('rect'));
    // Grid lines (cols + 1 + rows + 1), the issue tile, four selection edges and the red ghost tint.
    expect(log.filter(entry => entry === 'rect').length).toBe(floor.cols + 1 + floor.rows + 1 + 1 + 4 + 1);
    expect(log.some(entry => entry === `img:${def.characters['p-claude'].idle.x},${def.characters['p-claude'].idle.y}`)).toBe(false);
  });

  it('tileAt and furnitureAt pick the top object', () => {
    expect(tileAt(floor, 3 * 32 + 5, 4 * 32 + 31, 2)).toEqual({ x: 3, y: 4 });
    expect(tileAt(floor, -1, 0, 2)).toBeNull();
    expect(tileAt(floor, floor.cols * 32, 0, 2)).toBeNull();
    const layout = templateLayout({ providers: ['claude', 'codex'], roleIds: [] }, bundledCatalog);
    const sofa = layout.furniture.find(item => item.kind === 'sofa')!;
    const rug = layout.furniture.find(item => item.kind === 'rug')!;
    expect(furnitureAt(floor, layout, bundledCatalog, { x: sofa.x, y: sofa.y })).toBe('sofa');
    expect(furnitureAt(floor, layout, bundledCatalog, { x: rug.x + 1, y: rug.y + 3 })).toBe('rug');
    expect(furnitureAt(floor, layout, bundledCatalog, { x: 1, y: 1 })).toBeNull();
  });
});
