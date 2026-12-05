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

function runFor(sim: OfficeSim, ms: number) {
  let moving = false;
  for (let elapsed = 0; elapsed < ms; elapsed += 50) moving = sim.tick(Math.min(50, ms - elapsed));
  return moving;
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
  it('drops catch-up beyond one second and gives a new actor only time since its update', () => {
    const sim = new OfficeSim(floor, 1);
    const first = actor('first', { mood: 'error' });
    const second = actor('second', { mood: 'error' });
    const reference = new OfficeSim(floor, 1);
    sim.update([first]);
    reference.update([first]);
    sim.tick(300_000);
    reference.tick(1_000);
    expect(sim.view()).toEqual(reference.view());
    sim.tick(0);
    expect(sim.view()).toEqual(reference.view());

    sim.tick(40);
    sim.update([first, second]);
    sim.tick(10);
    expect(distance(sim.view()[1], pixels(floor.door))).toBeCloseTo(0.48);
    sim.tick(0);
    expect(distance(sim.view()[1], pixels(floor.door))).toBeCloseTo(0.48);
  });

  it('faces the first route step before ticking', () => {
    const corridor: FloorMap = {
      cols: 2, rows: 1, tiles: ['floor', 'floor'], desks: [], furniture: [], paint: [],
      door: { x: 0, y: 0 }, waiting: [{ x: 1, y: 0 }], lounge: [],
    };
    const sim = new OfficeSim(corridor, 1);
    sim.update([actor('standing')]);
    expect(sim.view()[0]).toMatchObject({ facing: 'right', frame: 'walkSide0' });
  });

  it('reports the next lounge trip and wander while the floor is still', () => {
    const corridor: FloorMap = {
      cols: 4, rows: 1, tiles: ['floor', 'floor', 'floor', 'floor'], desks: [], furniture: [], paint: [],
      door: { x: 0, y: 0 }, waiting: [{ x: 1, y: 0 }], lounge: [{ x: 2, y: 0 }, { x: 3, y: 0 }],
    };
    const sim = new OfficeSim(corridor, 1);
    expect(sim.nextEventIn()).toBeNull();
    sim.update([actor('idle', { mood: 'idle' })]);
    expect(runFor(sim, 2_025)).toBe(false);
    expect(sim.nextEventIn()).toBe(975);
    expect(sim.tick(975)).toBe(true);
    expect(runFor(sim, 1_000)).toBe(false);
    const delay = sim.nextEventIn()!;
    expect(delay).toBeGreaterThanOrEqual(3_000);
    expect(delay).toBeLessThanOrEqual(8_000);
    expect(sim.tickWhileStill(delay - 1)).toBe(false);
    expect(sim.nextEventIn()).toBe(1);
    expect(sim.tickWhileStill(1)).toBe(true);
  });

  it.each([5, 6])('keeps %i native actors on their tiles when a newcomer wants the same spot', count => {
    const corridor: FloorMap = {
      cols: 5, rows: 2,
      tiles: ['floor', 'floor', 'blocked', 'blocked', 'floor', 'floor', 'floor', 'floor', 'floor', 'floor'],
      desks: [{ ...desk, x: 2, y: 0, seat: { x: 2, y: 1 }, monitor: { x: 2, y: 0 } }], furniture: [], paint: [],
      door: { x: 0, y: 0 }, waiting: [{ x: 3, y: 1 }], lounge: [],
    };
    const sim = new OfficeSim(corridor, 1);
    const parent = actor('parent');
    const children = ['a', 'b', 'c', 'd', 'e', 'f'].slice(0, count)
      .map(id => actor(id, { kind: 'native', parentId: parent.id }));
    sim.update([parent, ...children]);
    runFor(sim, 4_000);
    const before = sim.view();
    expect(before.find(view => view.id === 'a')).toMatchObject({ x: 48, y: 16, leaving: false });

    sim.update([parent, ...children, actor('new')]);
    runFor(sim, 4_000);
    expect(sim.view().filter(view => view.id !== 'new')).toEqual(before);
    const newcomer = sim.view().find(view => view.id === 'new');
    if (count === 5) expect(newcomer).toMatchObject({ x: 0, y: 16, leaving: false });
    else expect(newcomer).toBeUndefined();
  });

  it('bounds departures during update churn without ticks', () => {
    const sim = new OfficeSim(floor, 1);
    sim.update(Array.from({ length: 40 }, (_, i) => actor(`original-${i}`)));
    runFor(sim, 10_000);
    for (let i = 0; i < 1_000; i++) sim.update([actor(`new-${i}`)]);
    expect(sim.view().filter(view => !view.leaving).map(view => view.id)).toEqual(['new-999']);
    expect(sim.view().filter(view => view.leaving).map(view => view.id)).toEqual(
      Array.from({ length: 16 }, (_, i) => `original-${i + 24}`));
  });

  it('new actor walks from door to its desk and sits', () => {
    const sim = new OfficeSim(floor, 1);
    sim.update([actor('root')]);
    expect(sim.view()).toEqual([expect.objectContaining({ id: 'root', ...pixels(floor.door), appearance: 'p-claude' })]);

    expect(sim.tick(100)).toBe(true);
    expect(distance(sim.view()[0], pixels(floor.door))).toBeCloseTo(3 * 16 / 10);
    expect(sim.view()[0]).toMatchObject({ facing: 'up', frame: 'walkUp0' });

    const travelMs = Math.ceil((findPath(floor, floor.door, desk.seat)!.length - 1) / 3 * 20) * 50;
    expect(runFor(sim, travelMs - 100)).toBe(true);
    expect(sim.view()[0]).toMatchObject({ ...pixels(desk.seat), deskId: desk.id, frame: 'type0' });
    expect(sim.tick(250)).toBe(true);
    expect(sim.view()[0].frame).toBe('type1');
  });

  it('a desk reassigned by setDesks sends its role actor to the new role desk', () => {
    const roleFloor = floorTemplate({ providers: ['claude'], roleIds: ['coder'], spares: 1 });
    const sim = new OfficeSim(roleFloor, 1);
    const child = actor('child', { kind: 'role', roleId: 'coder', provider: 'agy' });
    sim.update([child]);
    runFor(sim, 30_000);
    expect(sim.view()[0].deskId).toBe('role:coder');

    // The editor turns the role desk into a spare and gives the role spare:0 instead (same geometry).
    sim.setDesks(roleFloor.desks.map(entry => entry.id === 'role:coder' ? { ...entry, kind: 'spare' as const, roleId: undefined }
      : entry.id === 'spare:0' ? { ...entry, kind: 'role' as const, roleId: 'coder' } : entry));
    sim.update([child]);
    runFor(sim, 30_000);
    expect(sim.view()[0].deskId).toBe('spare:0');
  });

  it('idle actor goes to the lounge after 3 s', () => {
    const sim = new OfficeSim(floor, 1);
    sim.update([actor('root')]);
    runFor(sim, 10_000);

    const idle = actor('root', { mood: 'idle' });
    sim.update([idle]);
    expect(runFor(sim, 2_000)).toBe(false);
    sim.update([idle]);
    expect(sim.tick(950)).toBe(false);
    expect(sim.view()[0]).toMatchObject({ ...pixels(desk.seat), frame: 'type0' });
    expect(sim.tick(100)).toBe(true);
    runFor(sim, 10_000);
    const { x, y } = sim.view()[0];
    expect(floor.lounge.map(pixels)).toContainEqual({ x, y });
  });

  it('removed actor walks to the door and disappears', () => {
    const sim = new OfficeSim(floor, 1);
    sim.update([actor('root', { mood: 'error' })]);
    runFor(sim, 10_000);
    sim.update([]);

    expect(sim.view()[0]).toMatchObject({ ...pixels(desk.seat), leaving: true });
    expect(sim.tick(100)).toBe(true);
    expect(distance(sim.view()[0], pixels(desk.seat))).toBeCloseTo(3 * 16 / 10);
    runFor(sim, 10_000);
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
    runFor(sim, 10_000);
    sim.update([]);
    sim.tick(500);
    const position = sim.view()[0];

    sim.update([actor('root', { mood: 'error' })]);
    expect(sim.view()).toEqual([expect.objectContaining({ id: 'root', x: position.x, y: position.y, leaving: false })]);
    sim.tick(100);
    expect(distance(position, sim.view()[0])).toBeLessThanOrEqual(16);
    runFor(sim, 10_000);
    expect(sim.view()[0]).toMatchObject({ ...pixels(desk.seat), frame: 'type0' });
  });

  it('standing actors never share a tile, including when the waiting area overflows', () => {
    const crowded = { ...floor, waiting: floor.waiting.slice(0, 2) };
    const sim = new OfficeSim(crowded, 1);
    const actors = Array.from({ length: 8 }, (_, i) => actor(`root-${i}`, { mood: 'error' }));
    sim.update(actors);
    runFor(sim, 20_000);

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
    runFor(repeat, 20_000);
    expect(repeat.view()).toEqual(views);
  });

  it('assigns a newly available tile to an actor whose index exceeds capacity', () => {
    const corridor: FloorMap = {
      cols: 4, rows: 1, tiles: ['floor', 'floor', 'floor', 'floor'], desks: [], furniture: [], paint: [],
      door: { x: 0, y: 0 }, waiting: [{ x: 1, y: 0 }], lounge: [],
    };
    const sim = new OfficeSim(corridor, 1);
    const actors = Array.from({ length: 4 }, (_, i) => actor(`root-${i}`, { mood: 'error' }));
    sim.update(actors);
    runFor(sim, 2_000);
    expect(sim.view()).toHaveLength(3);

    sim.update(actors.slice(1));
    runFor(sim, 2_000);
    expect(sim.view().map(({ id, x }) => [id, x])).toEqual([['root-1', 32], ['root-2', 48], ['root-3', 16]]);
  });

  it('native subagents settle on distinct tiles beside their parent desk', () => {
    const sim = new OfficeSim(floor, 1);
    sim.update([
      actor('parent'),
      actor('native-a', { kind: 'native', parentId: 'parent' }),
      actor('native-b', { kind: 'native', parentId: 'parent' }),
    ]);
    runFor(sim, 10_000);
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
    runFor(sim, 10_000);
    expect(sim.tick(50)).toBe(false);
    expect(sim.view()[0]).toMatchObject({ ...pixels(desk.seat), frame: 'type0' });

    sim.update([actor('root', { mood: 'approval' })]);
    expect(sim.tick(50)).toBe(true);
    expect(sim.view()[0]).toMatchObject({ ...pixels(desk.seat), mood: 'approval', frame: 'type0' });
  });

  it('seated actor faces the desk and uses matching typing frames', () => {
    // Row 0: door + corridor; row 1: a seat for each facing with its solid desk tile beside it.
    const tiles: TileKind[] = [
      'floor', 'floor', 'floor', 'floor', 'floor', 'floor', 'floor', 'floor',
      'floor', 'floor', 'floor', 'floor', 'floor', 'floor', 'floor', 'floor',
      'floor', 'blocked', 'floor', 'blocked', 'blocked', 'floor', 'floor', 'floor',
    ];
    const seated = (id: string, seat: { x: number; y: number }, facing: 'up' | 'down' | 'left' | 'right',
      monitor: { x: number; y: number }) => ({ id, kind: 'spare' as const, x: monitor.x, y: monitor.y, seat, facing, monitor });
    const room: FloorMap = {
      cols: 8, rows: 3, tiles, paint: [], furniture: [], lounge: [], waiting: [{ x: 7, y: 0 }], door: { x: 0, y: 0 },
      desks: [
        seated('down', { x: 1, y: 1 }, 'down', { x: 1, y: 2 }),
        seated('right', { x: 2, y: 2 }, 'right', { x: 3, y: 2 }),
        seated('left', { x: 5, y: 2 }, 'left', { x: 4, y: 2 }),
        seated('up', { x: 6, y: 1 }, 'up', { x: 6, y: 0 }),
      ],
    };
    const sim = new OfficeSim(room, 1);
    sim.update(['a', 'b', 'c', 'd'].map(id => actor(id, { kind: 'role', roleId: id })));
    runFor(sim, 10_000);
    const byDesk = new Map(sim.view().map(view => [view.deskId, view]));
    expect(byDesk.get('down')).toMatchObject({ facing: 'down', frame: expect.stringMatching(/^typeDown[01]$/) });
    expect(byDesk.get('right')).toMatchObject({ facing: 'right', frame: expect.stringMatching(/^typeSide[01]$/) });
    expect(byDesk.get('left')).toMatchObject({ facing: 'left', frame: expect.stringMatching(/^typeSide[01]$/) });
    expect(byDesk.get('up')).toMatchObject({ facing: 'up', frame: expect.stringMatching(/^type[01]$/) });

    sim.update(['a', 'b', 'c', 'd'].map(id => actor(id, { kind: 'role', roleId: id, mood: 'error' })));
    runFor(sim, 1_000);
    const still = new Map(sim.view().map(view => [view.deskId, view.frame]));
    expect([still.get('down'), still.get('right'), still.get('left'), still.get('up')])
      .toEqual(['typeDown0', 'typeSide0', 'typeSide0', 'type0']);
  });

  it('empty lounge keeps idle actors seated', () => {
    const noLounge: FloorMap = { ...floor, lounge: [] };
    const sim = new OfficeSim(noLounge, 1);
    sim.update([actor('root')]);
    runFor(sim, 10_000);
    sim.update([actor('root', { mood: 'idle' })]);
    runFor(sim, 20_000);
    expect(sim.view()[0]).toMatchObject({ ...pixels(desk.seat), facing: 'up', frame: 'type0' });
    expect(sim.nextEventIn()).toBeNull();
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
