import { describe, expect, it } from 'vitest';
import type { OfficeActor } from './actors';
import { floorTemplate, type FloorMap, type TileKind } from './floor';
import { findPath, OfficeSim } from './sim';

const floor = floorTemplate({ providers: ['claude'], roleIds: [], spares: 0 });
const desk = floor.desks[0];

function actor(id: string, patch: Partial<OfficeActor> = {}): OfficeActor {
  return {
    id, kind: 'main', provider: 'claude', workspaceId: 'floor', roleId: null, parentId: null,
    label: id, mood: 'work', sessionId: id, agentId: null, approval: null, appearance: 'p-claude', ...patch,
  };
}

function pixels({ x, y }: { x: number; y: number }) {
  return { x: x * 16, y: y * 16 };
}

function distance(a: { x: number; y: number }, b: { x: number; y: number }) {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

describe('findPath', () => {
  it('returns the shortest path and null when walled off', () => {
    const tiles: TileKind[] = [
      'floor', 'floor', 'floor', 'floor', 'floor',
      'floor', 'wall', 'blocked', 'wall', 'floor',
      'floor', 'floor', 'floor', 'floor', 'floor',
    ];
    const map: FloorMap = { ...floor, cols: 5, rows: 3, tiles };
    const from = { x: 0, y: 1 };
    const to = { x: 4, y: 1 };
    const path = findPath(map, from, to, new Set(['0,0']));

    expect(path).toEqual([from, { x: 0, y: 2 }, { x: 1, y: 2 }, { x: 2, y: 2 }, { x: 3, y: 2 }, { x: 4, y: 2 }, to]);
    expect(findPath(map, from, to, new Set(['0,0', '0,2']))).toBeNull();
    expect(findPath(map, from, to, new Set(['4,1']))).toBeNull();
    expect(findPath(map, from, from)).toEqual([from]);
    expect(findPath(map, from, { x: 5, y: 0 })).toBeNull();
    expect(findPath(map, { x: 1, y: 1 }, to)).toBeNull();
  });
});

describe('OfficeSim', () => {
  it('new actor walks from door to its desk and sits', () => {
    const sim = new OfficeSim(floor, 1);
    sim.update([actor('root')]);
    expect(sim.view()).toEqual([expect.objectContaining({ id: 'root', ...pixels(floor.door), appearance: 'p-claude' })]);

    expect(sim.tick(100)).toBe(true);
    expect(distance(sim.view()[0], pixels(floor.door))).toBeCloseTo(3 * 16 / 10);
    expect(sim.view()[0]).toMatchObject({ facing: 'up', frame: 'walkUp0' });

    const travelMs = Math.ceil((findPath(floor, floor.door, desk.seat)!.length - 1) / 3 * 20) * 50;
    expect(sim.tick(travelMs - 100)).toBe(true);
    expect(sim.view()[0]).toMatchObject({ ...pixels(desk.seat), deskId: desk.id, frame: 'type0' });
    expect(sim.tick(250)).toBe(true);
    expect(sim.view()[0].frame).toBe('type1');
  });

  it('idle actor goes to the lounge after 3 s', () => {
    const sim = new OfficeSim(floor, 1);
    sim.update([actor('root')]);
    sim.tick(10_000);

    const idle = actor('root', { mood: 'idle' });
    sim.update([idle]);
    expect(sim.tick(2_000)).toBe(false);
    sim.update([idle]);
    expect(sim.tick(950)).toBe(false);
    expect(sim.view()[0]).toMatchObject({ ...pixels(desk.seat), frame: 'idle' });
    expect(sim.tick(100)).toBe(true);
    sim.tick(10_000);
    const { x, y } = sim.view()[0];
    expect(floor.lounge.map(pixels)).toContainEqual({ x, y });
  });

  it('removed actor walks to the door and disappears', () => {
    const sim = new OfficeSim(floor, 1);
    sim.update([actor('root', { mood: 'error' })]);
    sim.tick(10_000);
    sim.update([]);

    expect(sim.view()[0]).toMatchObject({ ...pixels(desk.seat), leaving: true });
    expect(sim.tick(100)).toBe(true);
    expect(distance(sim.view()[0], pixels(desk.seat))).toBeCloseTo(3 * 16 / 10);
    sim.tick(10_000);
    expect(sim.view()).toEqual([]);
    expect(sim.tick(50)).toBe(false);
  });

  it('rapid state changes keep one actor', () => {
    const sim = new OfficeSim(floor, 1);
    for (const mood of ['work', 'idle', 'work'] as const) {
      sim.update([actor('root', { mood })]);
      const before = sim.view()[0];
      sim.tick(100);
      expect(sim.view()).toHaveLength(1);
      expect(sim.view()[0]).toMatchObject({ id: 'root', mood, leaving: false });
      expect(distance(before, sim.view()[0])).toBeLessThanOrEqual(16);
    }
  });

  it('returning id reuses the leaving actor', () => {
    const sim = new OfficeSim(floor, 1);
    sim.update([actor('root')]);
    sim.tick(10_000);
    sim.update([]);
    sim.tick(500);
    const position = sim.view()[0];

    sim.update([actor('root', { mood: 'error' })]);
    expect(sim.view()).toEqual([expect.objectContaining({ id: 'root', x: position.x, y: position.y, leaving: false })]);
    sim.tick(100);
    expect(distance(position, sim.view()[0])).toBeLessThanOrEqual(16);
    sim.tick(10_000);
    expect(sim.view()[0]).toMatchObject({ ...pixels(desk.seat), frame: 'idle' });
  });

  it('standing actors never share a tile, including when the waiting area overflows', () => {
    const crowded = { ...floor, waiting: floor.waiting.slice(0, 2) };
    const sim = new OfficeSim(crowded, 1);
    const actors = Array.from({ length: 8 }, (_, i) => actor(`root-${i}`, { mood: 'error' }));
    sim.update(actors);
    sim.tick(20_000);

    const views = sim.view();
    expect(views).toHaveLength(actors.length);
    expect(views[0]).toMatchObject({ ...pixels(desk.seat), deskId: desk.id });
    expect(views[1]).toMatchObject(pixels(crowded.waiting[0]));
    expect(views[2]).toMatchObject(pixels(crowded.waiting[1]));
    expect(new Set(views.map(({ x, y }) => `${x},${y}`)).size).toBe(views.length);
    for (const { x, y, deskId, frame } of views.slice(1)) {
      expect(x % 16).toBe(0);
      expect(y % 16).toBe(0);
      expect(crowded.tiles[y / 16 * crowded.cols + x / 16]).toBe('floor');
      expect(Math.min(...crowded.waiting.map(spot => distance({ x, y }, pixels(spot))))).toBeLessThanOrEqual(32);
      expect(deskId).toBeNull();
      expect(frame).toBe('idle');
    }

    const repeat = new OfficeSim(crowded, 999);
    repeat.update(actors);
    repeat.tick(20_000);
    expect(repeat.view()).toEqual(views);
  });

  it('assigns a newly available tile to an actor whose index exceeds capacity', () => {
    const corridor: FloorMap = {
      cols: 4, rows: 1, tiles: ['floor', 'floor', 'floor', 'floor'], desks: [], furniture: [],
      door: { x: 0, y: 0 }, waiting: [{ x: 1, y: 0 }], lounge: [],
    };
    const sim = new OfficeSim(corridor, 1);
    const actors = Array.from({ length: 4 }, (_, i) => actor(`root-${i}`, { mood: 'error' }));
    sim.update(actors);
    sim.tick(2000);
    expect(sim.view()).toHaveLength(3);

    sim.update(actors.slice(1));
    sim.tick(2000);
    expect(sim.view().map(({ id, x }) => [id, x])).toEqual([['root-1', 32], ['root-2', 48], ['root-3', 16]]);
  });

  it('native subagents settle on distinct tiles beside their parent desk', () => {
    const sim = new OfficeSim(floor, 1);
    sim.update([
      actor('parent'),
      actor('native-a', { kind: 'native', parentId: 'parent' }),
      actor('native-b', { kind: 'native', parentId: 'parent' }),
    ]);
    sim.tick(10_000);
    const [parent, ...children] = sim.view();
    expect(parent).toMatchObject(pixels(desk.seat));
    for (const child of children) {
      expect(child.deskId).toBe(desk.id);
      expect(distance(child, parent)).toBe(16);
    }
    expect(distance(children[0], children[1])).toBe(32);
  });

  it('tick returns false once everyone is seated and still for typing-free moods', () => {
    const sim = new OfficeSim(floor, 1);
    expect(sim.tick(50)).toBe(false);
    sim.update([actor('root', { mood: 'error' })]);
    sim.tick(10_000);
    expect(sim.tick(50)).toBe(false);
    expect(sim.view()[0]).toMatchObject({ ...pixels(desk.seat), frame: 'idle' });

    sim.update([actor('root', { mood: 'approval' })]);
    expect(sim.tick(50)).toBe(true);
    expect(sim.view()[0]).toMatchObject({ ...pixels(desk.seat), mood: 'approval', frame: 'idle' });
  });

  it('same seed gives the same wander path with different tick batches', () => {
    const first = new OfficeSim(floor, 42);
    const second = new OfficeSim(floor, 42);
    const input = [actor('root', { mood: 'idle' }), actor('waiting', { mood: 'idle' })];
    first.update(input);
    second.update(input);

    const positions = new Set<string>();
    for (let i = 0; i < 240; i++) {
      first.tick(125);
      second.tick(25);
      second.tick(100);
      const views = first.view();
      expect(second.view()).toEqual(views);
      for (const view of views) {
        if (floor.lounge.some(spot => distance(view, pixels(spot)) === 0)) positions.add(`${view.x},${view.y}`);
      }
      if (views.every(view => floor.lounge.some(spot => distance(view, pixels(spot)) === 0))) {
        expect(distance(views[0], views[1])).toBeGreaterThan(0);
      }
    }
    expect(positions.size).toBeGreaterThan(2);
  });
});
