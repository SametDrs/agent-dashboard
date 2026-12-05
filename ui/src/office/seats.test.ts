import { describe, expect, it } from 'vitest';
import type { OfficeActor } from './actors';
import { floorTemplate } from './floor';
import { assignSeats, type Seat } from './seats';

const floor = floorTemplate({ providers: ['claude', 'codex'], roleIds: ['reviewer'] });

function actor(id: string, patch: Partial<OfficeActor> = {}): OfficeActor {
  return {
    id, kind: 'main', provider: 'claude', workspaceId: 'floor', roleId: null, parentId: null,
    label: id, mood: 'work', sessionId: id, agentId: null, approval: null, appearance: 'p-claude', ...patch,
  };
}

function desk(deskId: string): Seat {
  return { kind: 'desk', deskId };
}

describe('assignSeats', () => {
  it("main session sits at its provider's main desk; a second root of that provider takes a spare", () => {
    const seats = assignSeats(floor, [actor('older'), actor('newer'), actor('codex', { provider: 'codex' })]);

    expect(seats.get('older')).toEqual(desk('main:claude'));
    expect(seats.get('newer')).toEqual(desk('spare:0'));
    expect(seats.get('codex')).toEqual(desk('main:codex'));
  });

  it('first subagent of a role takes the role desk, the next ones take spares', () => {
    const role = { kind: 'role', roleId: 'reviewer' } as const;
    const seats = assignSeats(floor, [actor('first', role), actor('second', role), actor('third', role)]);

    expect(seats.get('first')).toEqual(desk('role:reviewer'));
    expect(seats.get('second')).toEqual(desk('spare:0'));
    expect(seats.get('third')).toEqual(desk('spare:1'));
  });

  it('role without a desk on this floor takes a spare', () => {
    const seats = assignSeats(floor, [actor('child', { kind: 'role', roleId: 'coder' })]);

    expect(seats.get('child')).toEqual(desk('spare:0'));
  });

  it('extras stand in waiting spots when spares run out', () => {
    const extras = Array.from({ length: floor.waiting.length + 1 }, (_, i) => actor(`extra-${i}`));
    const seats = assignSeats(floor, [actor('root'), actor('s0'), actor('s1'), actor('s2'), ...extras]);

    expect(seats.get('s2')).toEqual(desk('spare:2'));
    expect(extras.map(({ id }) => seats.get(id))).toEqual(extras.map((_, index) => ({ kind: 'standing', index })));
  });

  it("native subagents sit beside the parent's desk", () => {
    const native = actor('native', { kind: 'native', parentId: 'parent' });
    const seats = assignSeats(floor, [native, actor('first'), actor('parent')]);

    expect(seats.get('parent')).toEqual(desk('spare:0'));
    expect(seats.get('native')).toEqual({ kind: 'beside', deskId: 'spare:0' });

    const next = assignSeats(floor, [actor('first'), native], seats);
    expect(next.get('native')).toEqual({ kind: 'standing', index: 0 });
  });

  it('an actor keeps its seat across calls when still valid', () => {
    const previous = assignSeats(floor, [actor('first'), actor('second')]);
    const seats = assignSeats(floor, [actor('second', { mood: 'idle' }), actor('new'), actor('first')], previous);

    expect(seats.get('first')).toEqual(previous.get('first'));
    expect(seats.get('second')).toEqual(previous.get('second'));
    expect(seats.get('new')).toEqual(desk('spare:1'));
    expect([...previous]).toEqual([['first', desk('main:claude')], ['second', desk('spare:0')]]);
  });

  it('a departing actor frees its desk for a standing root', () => {
    const occupants = ['s0', 's1', 's2', 'waiting'].map(id => actor(id));
    const previous = assignSeats(floor, [actor('departing'), ...occupants]);
    expect(previous.get('waiting')).toEqual({ kind: 'standing', index: 0 });

    const seats = assignSeats(floor, occupants, previous);
    expect(seats.has('departing')).toBe(false);
    expect(seats.get('waiting')).toEqual(desk('main:claude'));
    for (const { id } of occupants.slice(0, 3)) expect(seats.get(id)).toEqual(previous.get(id));
  });

  it('reassigns a desk that no longer matches the actor', () => {
    const previous = assignSeats(floor, [actor('root')]);
    const seats = assignSeats(floor, [actor('root', { provider: 'codex' }), actor('claude')], previous);

    expect(seats.get('root')).toEqual(desk('main:codex'));
    expect(seats.get('claude')).toEqual(desk('main:claude'));
  });
});
