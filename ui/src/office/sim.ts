import type { Mood, OfficeActor } from './actors';
import type { CharFrame } from './atlas';
import type { FloorMap } from './floor';
import { assignSeats, type Seat } from './seats';

export type Point = { x: number; y: number };

export interface ActorView {
  id: string;
  x: number;
  y: number;
  facing: 'down' | 'up' | 'left' | 'right';
  frame: CharFrame;
  mood: Mood;
  leaving: boolean;
  appearance: string;
  deskId: string | null;
}

const tileSize = 16;
const stepMs = 50;
const stepPixels = 3 * tileSize * stepMs / 1000;
const walkFrames = {
  down: ['walkDown0', 'walkDown1'], up: ['walkUp0', 'walkUp1'],
  left: ['walkSide0', 'walkSide1'], right: ['walkSide0', 'walkSide1'],
} as const;

function key({ x, y }: Point): string {
  return `${x},${y}`;
}

function same(a: Point | undefined, b: Point | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined && a.x === b.x && a.y === b.y);
}

function neighbors({ x, y }: Point): Point[] {
  return [{ x, y: y - 1 }, { x: x + 1, y }, { x, y: y + 1 }, { x: x - 1, y }];
}

function walkable(floor: FloorMap, { x, y }: Point): boolean {
  return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && x < floor.cols &&
    y >= 0 && y < floor.rows && floor.tiles[y * floor.cols + x] === 'floor';
}

function search(floor: FloorMap, starts: Point[], blocked?: Set<string>, goal?: Point) {
  const previous = new Map<string, Point | null>();
  const points = starts.filter(point => walkable(floor, point));
  for (const point of points) previous.set(key(point), null);

  for (const point of points) {
    if (same(point, goal)) break;
    for (const next of neighbors(point)) {
      const nextKey = key(next);
      if (previous.has(nextKey) || blocked?.has(nextKey) || !walkable(floor, next)) continue;
      previous.set(nextKey, point);
      points.push(next);
    }
  }
  return { points, previous };
}

/** Includes both endpoints. A blocked tile can be left if it is the starting tile. */
export function findPath(floor: FloorMap, from: Point, to: Point, blocked?: Set<string>): Point[] | null {
  if (!walkable(floor, to)) return null;
  const { previous } = search(floor, [from], blocked, to);
  if (!previous.has(key(to))) return null;

  const path = [to];
  for (let point = previous.get(key(to)); point; point = previous.get(key(point))) path.push(point);
  return path.reverse();
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

interface SimActor {
  actor: OfficeActor;
  tile: Point;
  x: number;
  y: number;
  facing: ActorView['facing'];
  leaving: boolean;
  deskId: string | null;
  home: Point | undefined;
  lounge: Point | undefined;
  idleSince: number;
  wanderAt: number | undefined;
  target: Point | undefined;
  next: Point | undefined;
  path: Point[];
  walkMs: number;
  typingMs: number;
}

function moving(state: SimActor): boolean {
  return state.next !== undefined || state.path.length > 0;
}

function typing(state: SimActor): boolean {
  return state.actor.mood === 'work' && !state.leaving && state.deskId !== null && same(state.tile, state.home);
}

function frameFor(state: SimActor): CharFrame {
  if (moving(state)) return walkFrames[state.facing][Math.floor(state.walkMs / 150) % 2];
  if (typing(state)) return Math.floor(state.typingMs / 250) % 2 === 0 ? 'type0' : 'type1';
  return 'idle';
}

export class OfficeSim {
  private readonly actors = new Map<string, SimActor>();
  private readonly desks;
  private readonly standingTiles: (Point | undefined)[];
  private readonly restingTiles: Set<string>;
  private readonly loungeTiles: Point[];
  private readonly outsideLounge: Set<string>;
  private readonly random: () => number;
  private seats = new Map<string, Seat>();
  private now = 0;
  private remainder = 0;

  constructor(private readonly floor: FloorMap, seed: number) {
    this.random = mulberry32(seed);
    this.desks = new Map(floor.desks.map(desk => [desk.id, desk]));

    const reachable = search(floor, [floor.door]).previous;
    this.loungeTiles = floor.lounge.filter(tile => reachable.has(key(tile)));
    const loungeKeys = new Set(this.loungeTiles.map(key));
    this.outsideLounge = new Set([...reachable.keys()].filter(tile => !loungeKeys.has(tile)));
    this.restingTiles = new Set(this.outsideLounge);
    this.restingTiles.delete(key(floor.door));
    for (const desk of floor.desks) this.restingTiles.delete(key(desk.seat));

    const waitingKeys = new Set<string>();
    const waiting = floor.waiting.map(tile => {
      const tileKey = key(tile);
      if (!this.restingTiles.has(tileKey) || waitingKeys.has(tileKey)) return undefined;
      waitingKeys.add(tileKey);
      return tile;
    });
    const anchors = floor.waiting.filter(tile => reachable.has(key(tile)));
    if (anchors.length === 0) anchors.push(...this.loungeTiles);
    if (anchors.length === 0) anchors.push(floor.door);
    this.standingTiles = [
      ...waiting,
      ...search(floor, anchors).points.filter(tile => this.restingTiles.has(key(tile)) && !waitingKeys.has(key(tile))),
    ];
  }

  update(actors: OfficeActor[]): void {
    const active = new Map(actors.map(actor => [actor.id, actor]));
    this.seats = assignSeats(this.floor, [...active.values()], this.seats);
    const homes = new Map<string, Point>();
    const reserved = new Set<string>();
    const free = (tile: Point | undefined): tile is Point =>
      tile !== undefined && this.restingTiles.has(key(tile)) && !reserved.has(key(tile));
    const reserve = (id: string, tile: Point) => {
      homes.set(id, tile);
      reserved.add(key(tile));
    };

    const unplaced: string[] = [];
    for (const [id, seat] of this.seats) {
      if (seat.kind !== 'standing') continue;
      const tile = this.standingTiles[seat.index];
      if (free(tile)) reserve(id, tile);
      else unplaced.push(id);
    }
    if (unplaced.length > 0) {
      const vacancies = this.standingTiles.filter(free);
      for (const [index, id] of unplaced.entries()) {
        const tile = vacancies[index];
        if (tile) reserve(id, tile);
      }
    }
    for (const [id, seat] of this.seats) {
      if (seat.kind === 'standing') continue;
      const desk = this.desks.get(seat.deskId)!;
      const home = seat.kind === 'desk' ? desk.seat : neighbors(desk.seat).find(free) ?? this.standingTiles.find(free);
      if (home) reserve(id, home);
    }

    for (const [id, state] of this.actors) {
      if (homes.has(id)) continue;
      state.leaving = true;
      state.lounge = undefined;
      this.route(state, this.floor.door);
    }
    for (const [id, actor] of active) {
      // On a full floor, wait for a destination before admitting another actor.
      const home = homes.get(id);
      if (!home) continue;
      let state = this.actors.get(id);
      if (!state) {
        const tile = this.floor.door;
        state = {
          actor, tile, x: tile.x * tileSize, y: tile.y * tileSize, facing: 'up', leaving: false,
          deskId: null, home, lounge: undefined, idleSince: this.now, wanderAt: undefined,
          target: undefined, next: undefined, path: [], walkMs: 0, typingMs: 0,
        };
        this.actors.set(id, state);
      }
      if (state.leaving || actor.mood !== state.actor.mood) {
        state.idleSince = this.now;
        state.wanderAt = undefined;
        state.lounge = undefined;
        state.typingMs = 0;
      }
      const seat = this.seats.get(id);
      state.deskId = seat && seat.kind !== 'standing' ? seat.deskId : null;
      state.actor = actor;
      state.home = home;
      state.leaving = false;
      this.route(state, state.lounge ?? home);
    }
  }

  tick(ms: number): boolean {
    if (Number.isFinite(ms) && ms > 0) this.remainder += ms;
    let changed = false;
    while (this.remainder >= stepMs) {
      this.remainder -= stepMs;
      this.now += stepMs;
      changed = this.step() || changed;
    }
    return changed || [...this.actors.values()].some(state => moving(state) ||
      (!state.leaving && (state.actor.mood === 'approval' || typing(state))));
  }

  view(): ActorView[] {
    return [...this.actors.values()].map(state => ({
      id: state.actor.id, x: state.x, y: state.y, facing: state.facing,
      frame: frameFor(state),
      mood: state.actor.mood, leaving: state.leaving, appearance: state.actor.appearance, deskId: state.deskId,
    }));
  }

  private route(state: SimActor, target: Point, blocked?: Set<string>): void {
    if (same(state.target, target)) return;
    // Finish the current tile step before following a new route.
    state.path = findPath(this.floor, state.next ?? state.tile, target, blocked)?.slice(1) ?? [];
    state.target = target;
  }

  private step(): boolean {
    let changed = false;
    const loungeTaken = new Set<string>();
    for (const state of this.actors.values()) {
      if (state.lounge) loungeTaken.add(key(state.lounge));
    }

    for (const [id, state] of this.actors) {
      if (!state.leaving && state.actor.mood === 'idle') this.rest(state, loungeTaken);
      if (moving(state)) {
        this.walk(state);
        changed = true;
      } else if (typing(state)) {
        state.typingMs += stepMs;
      }
      if (state.leaving && !moving(state) && same(state.tile, this.floor.door)) {
        this.actors.delete(id);
        changed = true;
      }
    }
    return changed;
  }

  private rest(state: SimActor, taken: Set<string>): void {
    if (this.now - state.idleSince < 3000) return;
    let options = this.loungeTiles;
    let blocked: Set<string> | undefined;
    if (state.lounge) {
      if (moving(state)) return;
      state.wanderAt ??= this.now + 4000 + this.random() * 4000;
      if (this.now < state.wanderAt) return;
      state.wanderAt = undefined;
      blocked = new Set([...this.outsideLounge, ...taken]);
      options = search(this.floor, [state.tile], blocked).points;
    }
    const free = options.filter(tile => !taken.has(key(tile)));
    if (free.length === 0) return;
    const target = free[Math.floor(this.random() * free.length)];
    if (state.lounge) taken.delete(key(state.lounge));
    taken.add(key(target));
    state.lounge = target;
    this.route(state, target, blocked);
  }

  private walk(state: SimActor): void {
    let remaining = stepPixels;
    state.walkMs += stepMs;
    while (remaining > 0) {
      state.next ??= state.path.shift();
      if (!state.next) break;
      const x = state.next.x * tileSize;
      const y = state.next.y * tileSize;
      const dx = x - state.x;
      const dy = y - state.y;
      const distance = Math.abs(dx) + Math.abs(dy);
      state.facing = dx > 0 ? 'right' : dx < 0 ? 'left' : dy > 0 ? 'down' : 'up';
      if (distance > remaining + 1e-8) {
        state.x += Math.sign(dx) * remaining;
        state.y += Math.sign(dy) * remaining;
        break;
      }
      state.x = x;
      state.y = y;
      state.tile = state.next;
      state.next = undefined;
      remaining -= distance;
    }
    if (!moving(state)) {
      state.walkMs = 0;
      state.typingMs = 0;
      if (typing(state)) state.facing = 'up';
    }
  }
}
