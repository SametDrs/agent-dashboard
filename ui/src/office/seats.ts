import type { OfficeActor } from './actors';
import type { Desk, FloorMap } from './floor';

export type Seat = { kind: 'desk'; deskId: string } | { kind: 'beside'; deskId: string } | { kind: 'standing'; index: number };

function matchesDedicatedDesk(desk: Desk, actor: OfficeActor): boolean {
  if (desk.kind === 'main') return actor.kind === 'main' && desk.provider === actor.provider;
  return desk.kind === 'role' && actor.kind === 'role' && desk.roleId === actor.roleId;
}

/** Actors arrive in the creation order established by deriveActors. */
export function assignSeats(floor: FloorMap, actors: OfficeActor[], previous?: Map<string, Seat>): Map<string, Seat> {
  const seats = new Map<string, Seat>();
  const desksById = new Map(floor.desks.map(desk => [desk.id, desk]));
  const occupiedDesks = new Set<string>();

  function reserveDesk(actor: OfficeActor, desk: Desk) {
    occupiedDesks.add(desk.id);
    seats.set(actor.id, { kind: 'desk', deskId: desk.id });
  }

  const seatedActors = actors.filter(actor => actor.kind !== 'native');
  for (const actor of seatedActors) {
    const seat = previous?.get(actor.id);
    if (seat?.kind !== 'desk' || occupiedDesks.has(seat.deskId)) continue;
    const desk = desksById.get(seat.deskId);
    if (desk && (desk.kind === 'spare' || matchesDedicatedDesk(desk, actor))) reserveDesk(actor, desk);
  }

  for (const actor of seatedActors) {
    if (seats.has(actor.id)) continue;
    const desk = floor.desks.find(candidate => !occupiedDesks.has(candidate.id) && matchesDedicatedDesk(candidate, actor))
      ?? floor.desks.find(candidate => candidate.kind === 'spare' && !occupiedDesks.has(candidate.id));
    if (desk) reserveDesk(actor, desk);
  }

  for (const actor of actors) {
    if (actor.kind !== 'native' || actor.parentId === null) continue;
    const parentSeat = seats.get(actor.parentId);
    if (parentSeat?.kind === 'desk') seats.set(actor.id, { kind: 'beside', deskId: parentSeat.deskId });
  }

  // Indices beyond the template's waiting spots identify overflow without reusing a spot.
  const standingActors = actors.filter(actor => !seats.has(actor.id));
  const occupiedWaiting = new Set<number>();
  for (const actor of standingActors) {
    const seat = previous?.get(actor.id);
    if (seat?.kind !== 'standing' || !Number.isSafeInteger(seat.index) || seat.index < 0 || occupiedWaiting.has(seat.index)) continue;
    occupiedWaiting.add(seat.index);
    seats.set(actor.id, { kind: 'standing', index: seat.index });
  }

  let nextIndex = 0;
  for (const actor of standingActors) {
    if (seats.has(actor.id)) continue;
    while (occupiedWaiting.has(nextIndex)) nextIndex++;
    seats.set(actor.id, { kind: 'standing', index: nextIndex++ });
  }

  return seats;
}
