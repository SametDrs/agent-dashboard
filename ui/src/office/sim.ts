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
const maxCatchUpMs = 1000;
const maxLeavingActors = 16;
const loungeDelayMs = 3000;
const pixelsPerMs = 3 * tileSize / 1000;
const walkFrames = {
  down: ['walkDown0', 'walkDown1'], up: ['walkUp0', 'walkUp1'],
  left: ['walkSide0', 'walkSide1'], right: ['walkSide0', 'walkSide1'],
} as const;
const typeFrames = {
  up: ['type0', 'type1'], down: ['typeDown0', 'typeDown1'],
  left: ['typeSide0', 'typeSide1'], right: ['typeSide0', 'typeSide1'],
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

/** Walkable tiles reachable from the walkable start tiles, in BFS order (starts first). */
export function reachable(floor: FloorMap, from: Point | Point[]): Point[] {
  return search(floor, Array.isArray(from) ? [...from] : [from]).points;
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
  seat: Seat;
  home: Point;
  lounge: Point | undefined;
  enteredAt: number;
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

function seated(state: SimActor): boolean {
  return !state.leaving && state.seat.kind === 'desk' && !moving(state) && same(state.tile, state.home);
}

function typing(state: SimActor): boolean {
  return state.actor.mood === 'work' && seated(state);
}

function direction(from: Point, to: Point): ActorView['facing'] {
  if (from.x !== to.x) return from.x < to.x ? 'right' : 'left';
  return from.y < to.y ? 'down' : 'up';
}

function frameFor(state: SimActor, facing: ActorView['facing']): CharFrame {
  if (moving(state)) return walkFrames[facing][Math.floor(state.walkMs / 150) % 2];
  if (typing(state)) return typeFrames[facing][Math.floor(state.typingMs / 250) % 2];
  return seated(state) ? typeFrames[facing][0] : 'idle';
}

export class OfficeSim {
  private readonly actors = new Map<string, SimActor>();
  private desks;
  private readonly standingTiles: (Point | undefined)[];
  private readonly restingTiles: Set<string>;
  private readonly loungeTiles: Point[];
  private readonly outsideLounge: Set<string>;
  private readonly random: () => number;
  private seats = new Map<string, Seat>();
  private now = 0;
  private remainder = 0;

  constructor(private floor: FloorMap, seed: number) {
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

  /** Swaps desk metadata (kind, provider, role) on the same geometry; actors keep their places until the next update. */
  setDesks(desks: FloorMap['desks']): void {
    // A desk whose use changed (editor reassignment) frees its seat, so the next update seats that actor by the new uses.
    const next = new Map(desks.map(desk => [desk.id, desk]));
    const changed = (id: string) => {
      const before = this.desks.get(id);
      const after = next.get(id);
      return !before || !after || before.kind !== after.kind || before.provider !== after.provider || before.roleId !== after.roleId;
    };
    for (const [id, seat] of this.seats) {
      if (seat.kind === 'desk' && changed(seat.deskId)) this.seats.delete(id);
    }
    this.floor = { ...this.floor, desks };
    this.desks = new Map(desks.map(desk => [desk.id, desk]));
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

    for (const [id, state] of this.actors) {
      const seat = this.seats.get(id);
      const keepsHome = seat?.kind === 'standing' ||
        (seat?.kind === 'beside' && state.seat.kind === 'beside' && seat.deskId === state.seat.deskId);
      if (keepsHome && free(state.home)) reserve(id, state.home);
    }

    const unplaced: string[] = [];
    for (const [id, seat] of this.seats) {
      if (seat.kind !== 'standing' || homes.has(id)) continue;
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
      if (seat.kind === 'standing' || homes.has(id)) continue;
      const desk = this.desks.get(seat.deskId)!;
      const home = seat.kind === 'desk' ? desk.seat : neighbors(desk.seat).find(free) ?? this.standingTiles.find(free);
      if (home) reserve(id, home);
    }

    const departures: string[] = [];
    for (const [id, state] of this.actors) {
      if (homes.has(id)) continue;
      if (!state.next && same(state.tile, this.floor.door)) {
        this.actors.delete(id);
        continue;
      }
      state.leaving = true;
      state.lounge = undefined;
      this.route(state, this.floor.door);
      departures.push(id);
    }
    for (let i = 0; i < departures.length - maxLeavingActors; i++) this.actors.delete(departures[i]);

    const updatedAt = this.now + this.remainder;
    for (const [id, actor] of active) {
      // On a full floor, wait for a destination before admitting another actor.
      const home = homes.get(id);
      if (!home) continue;
      const seat = this.seats.get(id)!;
      let state = this.actors.get(id);
      if (!state) {
        const tile = this.floor.door;
        state = {
          actor, tile, x: tile.x * tileSize, y: tile.y * tileSize, facing: 'up', leaving: false,
          seat, home, lounge: undefined, enteredAt: updatedAt, idleSince: updatedAt, wanderAt: undefined,
          target: undefined, next: undefined, path: [], walkMs: 0, typingMs: 0,
        };
        this.actors.set(id, state);
      }
      if (state.leaving || actor.mood !== state.actor.mood) {
        state.idleSince = updatedAt;
        state.wanderAt = undefined;
        state.lounge = undefined;
        state.typingMs = 0;
      }
      state.seat = seat;
      state.actor = actor;
      state.home = home;
      state.leaving = false;
      this.route(state, state.lounge ?? home);
    }
  }

  tick(ms: number): boolean {
    if (Number.isFinite(ms) && ms > 0) this.remainder += Math.min(ms, maxCatchUpMs);
    let changed = false;
    while (this.remainder >= stepMs) {
      this.remainder -= stepMs;
      this.now += stepMs;
      changed = this.step() || changed;
    }
    return changed || [...this.actors.values()].some(state => moving(state) ||
      (!state.leaving && (state.actor.mood === 'approval' || typing(state))));
  }

  nextEventIn(): number | null {
    let occupied = 0;
    let loungeAt = Infinity;
    let wanderAt = Infinity;
    for (const state of this.actors.values()) {
      if (state.leaving || state.actor.mood !== 'idle') continue;
      if (state.lounge) {
        occupied++;
        wanderAt = Math.min(wanderAt, state.wanderAt ?? Infinity);
      } else {
        loungeAt = Math.min(loungeAt, state.idleSince + loungeDelayMs);
      }
    }
    const next = Math.min(wanderAt, occupied < this.loungeTiles.length ? loungeAt : Infinity);
    if (!Number.isFinite(next)) return null;
    const delay = Math.max(stepMs, Math.ceil((next - this.now) / stepMs) * stepMs);
    return delay - this.remainder;
  }

  /** Skip steps with no changes after tick reports that the floor is still. */
  tickWhileStill(ms: number): boolean {
    if (!Number.isFinite(ms) || ms <= 0) return this.tick(0);
    const elapsed = ms + this.remainder;
    const event = this.nextEventIn();
    const beforeEvent = event === null ? Infinity : event + this.remainder - stepMs;
    const skipped = Math.min(Math.floor(elapsed / stepMs) * stepMs, beforeEvent);
    this.now += skipped;
    this.remainder = 0;
    return this.tick(Math.min(elapsed - skipped, maxCatchUpMs));
  }

  isSettled(): boolean {
    return [...this.actors.values()].every(state => !state.leaving && !moving(state));
  }

  view(): ActorView[] {
    return [...this.actors.values()].map(state => {
      const next = state.next ?? state.path[0];
      const desk = state.seat.kind === 'desk' ? this.desks.get(state.seat.deskId) : undefined;
      const facing = next ? direction(state.tile, next) : desk && seated(state) ? desk.facing : state.facing;
      return {
        id: state.actor.id, x: state.x, y: state.y, facing, frame: frameFor(state, facing),
        mood: state.actor.mood, leaving: state.leaving, appearance: state.actor.appearance,
        deskId: state.seat.kind === 'standing' ? null : state.seat.deskId,
      };
    });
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
      const elapsed = Math.min(stepMs, this.now - state.enteredAt);
      if (moving(state)) {
        this.walk(state, elapsed);
        changed = true;
      } else if (typing(state)) {
        state.typingMs += elapsed;
      }
      if (state.lounge && !moving(state)) {
        state.wanderAt ??= this.now + 4000 + this.random() * 4000;
      }
      if (state.leaving && !moving(state) && same(state.tile, this.floor.door)) {
        this.actors.delete(id);
        changed = true;
      }
    }
    return changed;
  }

  private rest(state: SimActor, taken: Set<string>): void {
    if (this.now - state.idleSince < loungeDelayMs) return;
    let options = this.loungeTiles;
    let blocked: Set<string> | undefined;
    if (state.lounge) {
      if (state.wanderAt === undefined || this.now < state.wanderAt) return;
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

  private walk(state: SimActor, ms: number): void {
    let remaining = ms * pixelsPerMs;
    state.walkMs += ms;
    while (remaining > 0) {
      state.next ??= state.path.shift();
      if (!state.next) break;
      const x = state.next.x * tileSize;
      const y = state.next.y * tileSize;
      const dx = x - state.x;
      const dy = y - state.y;
      const distance = Math.abs(dx) + Math.abs(dy);
      state.facing = direction(state.tile, state.next);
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
    }
  }
}
