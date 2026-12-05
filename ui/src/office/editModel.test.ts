import { describe, expect, test } from 'vitest';
import type { OfficeLayout } from '@shared/types';
import { bundledCatalog as catalog } from './floor';
import { canPlace, canReplace, createEditState, isDirty, makeEditReducer, type EditAction, type EditState } from './editModel';
import { templateLayout, validateLayout } from './layout';

const reduce = makeEditReducer(catalog);
const base = (): OfficeLayout => templateLayout({ providers: ['claude', 'codex'], roleIds: ['coder'], spares: 1 }, catalog);

function run(state: EditState, ...actions: EditAction[]): EditState {
  return actions.reduce(reduce, state);
}
function start(): EditState {
  return createEditState(base());
}
const tileAt = (layout: OfficeLayout, x: number, y: number) => layout.tiles[y * layout.cols + x];
const paintAt = (layout: OfficeLayout, x: number, y: number) => layout.palette[layout.paint[y * layout.cols + x]];
const find = (state: EditState, id: string) => state.layout.furniture.find(item => item.id === id);

describe('place', () => {
  test('place adds furniture with the next id', () => {
    let state = run(start(), { type: 'brush', kind: 'plant' }, { type: 'place', x: 3, y: 8 });
    expect(find(state, 'f-1')).toEqual({ id: 'f-1', kind: 'plant', x: 3, y: 8, rot: 0 });
    state = run(state, { type: 'place', x: 5, y: 8 });
    expect(find(state, 'f-2')).toMatchObject({ kind: 'plant', x: 5, y: 8 });
    expect(state.past).toHaveLength(2);
    // The next number follows the highest f- id, not the count.
    const gap = createEditState({ ...base(), furniture: [...base().furniture, { id: 'f-7', kind: 'lamp', x: 3, y: 9, rot: 0 }] });
    expect(find(run(gap, { type: 'brush', kind: 'plant' }, { type: 'place', x: 5, y: 9 }), 'f-8')).toBeDefined();
  });

  test('place refuses overlap and out-of-bounds', () => {
    const state = run(start(), { type: 'brush', kind: 'plant' });
    // A desk occupies (2,3)-(3,4); the door tile and the ring are not floor.
    expect(reduce(state, { type: 'place', x: 2, y: 3 })).toBe(state);
    expect(reduce(state, { type: 'place', x: 3, y: 4 })).toBe(state);
    expect(reduce(state, { type: 'place', x: -1, y: 5 })).toBe(state);
    expect(reduce(state, { type: 'place', x: 40, y: 5 })).toBe(state);
    expect(reduce(state, { type: 'place', x: 0, y: 5 })).toBe(state);
    const desk = run(state, { type: 'brush', kind: 'desk' });
    expect(reduce(desk, { type: 'place', x: 22, y: 12 })).toBe(desk);
    expect(reduce(desk, { type: 'place', x: 22, y: 12 }).layout.furniture).toHaveLength(state.layout.furniture.length);
    // No brush kind means nothing to place.
    const fresh = start();
    expect(reduce(fresh, { type: 'place', x: 3, y: 8 })).toBe(fresh);
  });

  test('a floor-layer item may sit under an object but not on another floor item', () => {
    const state = run(start(), { type: 'brush', kind: 'rug' });
    expect(reduce(state, { type: 'place', x: 6, y: 7 })).not.toBe(state);
    expect(canPlace(state.layout, catalog, { kind: 'rug', x: 18, y: 8, rot: 0 })).toBe(false);
  });

  test('wall-mounted kinds place only on wall tiles', () => {
    const state = run(start(), { type: 'brush', kind: 'window' });
    expect(reduce(state, { type: 'place', x: 9, y: 5 })).toBe(state);
    const placed = reduce(state, { type: 'place', x: 9, y: 0 });
    expect(find(placed, 'f-1')).toMatchObject({ kind: 'window', x: 9, y: 0 });
    // A solid kind never sits on a wall.
    const plant = run(start(), { type: 'brush', kind: 'plant' });
    expect(reduce(plant, { type: 'place', x: 9, y: 0 })).toBe(plant);
  });

  test('a second door is refused', () => {
    const state = run(start(), { type: 'brush', kind: 'door' });
    expect(reduce(state, { type: 'place', x: 3, y: 13 })).toBe(state);
  });
});

describe('move, rotate, delete', () => {
  test('move keeps id and use', () => {
    const state = run(start(), { type: 'move', id: 'role:coder', x: 5, y: 8 });
    expect(find(state, 'role:coder')).toMatchObject({ x: 5, y: 8, use: 'role:coder', kind: 'desk' });
    expect(state.past).toHaveLength(1);
    const blocked = run(start());
    expect(reduce(blocked, { type: 'move', id: 'role:coder', x: 2, y: 3 })).toBe(blocked);
    expect(reduce(blocked, { type: 'move', id: 'role:coder', x: 22, y: 12 })).toBe(blocked);
    expect(reduce(blocked, { type: 'move', id: 'missing', x: 8, y: 8 })).toBe(blocked);
    // A desk may move onto a tile it already covers partly.
    expect(find(reduce(blocked, { type: 'move', id: 'role:coder', x: 11, y: 3 }), 'role:coder')).toMatchObject({ x: 11, y: 3 });
  });

  test('rotate turns the item clockwise and refuses a rotation that does not fit', () => {
    const state = run(start(), { type: 'rotate', id: 'main:claude' });
    expect(find(state, 'main:claude')?.rot).toBe(90);
    expect(find(run(state, { type: 'rotate', id: 'main:claude' }), 'main:claude')?.rot).toBe(180);
    // A 2x1 sofa next to a plant: turning it needs the tile below, which the plant holds.
    const tight = run(start(),
      { type: 'brush', kind: 'sofa' }, { type: 'place', x: 3, y: 8 },
      { type: 'brush', kind: 'plant' }, { type: 'place', x: 3, y: 9 });
    expect(reduce(tight, { type: 'rotate', id: 'f-1' })).toBe(tight);
    // A kind with one rotation cannot turn.
    expect(reduce(tight, { type: 'rotate', id: 'f-2' })).toBe(tight);
  });

  test('rotate without an id rotates the brush and adds no history step', () => {
    const state = run(start(), { type: 'brush', kind: 'desk' }, { type: 'rotate' });
    expect(state.brush.rot).toBe(90);
    expect(state.past).toHaveLength(0);
    expect(find(run(state, { type: 'place', x: 3, y: 8 }), 'f-1')?.rot).toBe(90);
    // Choosing a kind without the current rotation falls back to one it has.
    expect(run(state, { type: 'brush', kind: 'bookshelf' }).brush.rot).toBe(0);
  });

  test('delete removes the item and clears the selection', () => {
    const state = run(start(), { type: 'select', id: 'spare:0' }, { type: 'delete', id: 'spare:0' });
    expect(find(state, 'spare:0')).toBeUndefined();
    expect(state.selectedId).toBeNull();
    const other = run(start(), { type: 'select', id: 'main:claude' }, { type: 'delete', id: 'spare:0' });
    expect(other.selectedId).toBe('main:claude');
    expect(reduce(state, { type: 'delete', id: 'spare:0' })).toBe(state);
  });
});

describe('paint', () => {
  test('a paint stroke is one undo step', () => {
    let state = run(start(), { type: 'brush', paint: 'woodDark' }, { type: 'strokeStart' });
    for (const x of [5, 6, 7, 8]) state = reduce(state, { type: 'paint', x, y: 9 });
    state = reduce(state, { type: 'strokeEnd' });
    expect(state.past).toHaveLength(1);
    expect(paintAt(state.layout, 6, 9)).toBe('woodDark');
    const undone = reduce(state, { type: 'undo' });
    expect(paintAt(undone.layout, 6, 9)).toBe('woodWarm');
    expect(undone.past).toHaveLength(0);
    expect(reduce(undone, { type: 'redo' }).layout).toEqual(state.layout);
  });

  test('an empty stroke adds no history step', () => {
    const state = run(start(), { type: 'brush', paint: 'woodWarm' }, { type: 'strokeStart' },
      { type: 'paint', x: 5, y: 9 }, { type: 'strokeEnd' });
    expect(state.past).toHaveLength(0);
    expect(state.stroke).toBeNull();
    expect(run(start(), { type: 'strokeStart' }, { type: 'strokeEnd' }).past).toHaveLength(0);
  });

  test('painting a wall turns floor into wall but never the ring kind or the door tile', () => {
    const wall = run(start(), { type: 'brush', paint: 'wallBrick' });
    const walled = run(wall, { type: 'paint', x: 8, y: 9 });
    expect(tileAt(walled.layout, 8, 9)).toBe('w');
    expect(paintAt(walled.layout, 8, 9)).toBe('wallBrick');
    // A floor paint turns it back.
    const floored = run(walled, { type: 'brush', paint: 'tileCream' }, { type: 'paint', x: 8, y: 9 });
    expect(tileAt(floored.layout, 8, 9)).toBe('f');
    // The ring keeps its kind: a wall paint changes only the paint, a floor paint is refused.
    const ring = run(wall, { type: 'paint', x: 0, y: 5 });
    expect(tileAt(ring.layout, 0, 5)).toBe('w');
    expect(paintAt(ring.layout, 0, 5)).toBe('wallBrick');
    const floorOnRing = run(start(), { type: 'brush', paint: 'woodDark' });
    expect(reduce(floorOnRing, { type: 'paint', x: 0, y: 5 })).toBe(floorOnRing);
    // The door tile stays wall-kind; its paint-kind cannot flip to floor.
    expect(reduce(floorOnRing, { type: 'paint', x: 12, y: 13 })).toBe(floorOnRing);
    // Tiles under solid furniture cannot become wall.
    expect(reduce(wall, { type: 'paint', x: 2, y: 3 })).toBe(wall);
    expect(reduce(wall, { type: 'paint', x: 99, y: 3 })).toBe(wall);
    // Painted layouts validate with no new blocking issue.
    expect(validateLayout(walled.layout, catalog).filter(issue => issue.blocking)).toEqual([]);
    expect(validateLayout(floored.layout, catalog).filter(issue => issue.blocking)).toEqual([]);
  });

  test('palette drops unused paints at stroke end', () => {
    let state = run(start(), { type: 'brush', paint: 'woodDark' }, { type: 'strokeStart' }, { type: 'paint', x: 5, y: 9 });
    expect(state.layout.palette).toContain('woodDark');
    state = run(state, { type: 'brush', paint: 'woodWarm' }, { type: 'paint', x: 5, y: 9 }, { type: 'strokeEnd' });
    expect(state.layout.palette).not.toContain('woodDark');
    expect(state.layout.palette.length).toBe(state.layout.palette.filter((_, index) => state.layout.paint.includes(index)).length);
    // Every paint index still points at the same paint id.
    expect(paintAt(state.layout, 5, 9)).toBe('woodWarm');
    expect(paintAt(state.layout, 0, 0)).toBe('wallCream');
  });

  test('an unknown paint id is refused', () => {
    const state = start();
    expect(reduce(state, { type: 'brush', paint: 'nope' })).toBe(state);
  });
});

describe('desks and appearances', () => {
  test('assignDesk moves a role from another desk', () => {
    const state = run(start(), { type: 'assignDesk', id: 'spare:0', use: 'role:coder' });
    expect(find(state, 'spare:0')?.use).toBe('role:coder');
    expect(find(state, 'role:coder')).not.toHaveProperty('use');
    const main = run(start(), { type: 'assignDesk', id: 'spare:0', use: 'main:claude' });
    expect(find(main, 'main:claude')).not.toHaveProperty('use');
    expect(find(main, 'spare:0')?.use).toBe('main:claude');
    // Not a desk, or already assigned: refused.
    const plant = run(start(), { type: 'brush', kind: 'plant' }, { type: 'place', x: 3, y: 8 });
    expect(reduce(plant, { type: 'assignDesk', id: 'f-1', use: 'role:coder' })).toBe(plant);
    expect(reduce(state, { type: 'assignDesk', id: 'spare:0', use: 'role:coder' })).toBe(state);
  });

  test('assignDesk spare removes use', () => {
    const state = run(start(), { type: 'assignDesk', id: 'main:claude', use: 'spare' });
    expect(find(state, 'main:claude')).not.toHaveProperty('use');
    expect(find(state, 'role:coder')?.use).toBe('role:coder');
    expect(reduce(state, { type: 'assignDesk', id: 'main:claude', use: 'spare' })).toBe(state);
  });

  test('appearance null removes the override', () => {
    const state = run(start(), { type: 'appearance', key: 'role:coder', character: 'char2' });
    expect(state.layout.appearances).toEqual({ 'role:coder': 'char2' });
    const cleared = reduce(state, { type: 'appearance', key: 'role:coder', character: null });
    expect(cleared.layout.appearances).toEqual({});
    expect('role:coder' in cleared.layout.appearances).toBe(false);
    expect(reduce(cleared, { type: 'appearance', key: 'role:coder', character: null })).toBe(cleared);
    expect(reduce(state, { type: 'appearance', key: 'role:coder', character: 'char2' })).toBe(state);
  });
});

describe('history', () => {
  test('undo/redo walk the history', () => {
    let state = run(start(), { type: 'brush', kind: 'plant' }, { type: 'place', x: 3, y: 8 }, { type: 'place', x: 5, y: 8 });
    const full = state.layout;
    state = run(state, { type: 'undo' });
    expect(state.layout.furniture.some(item => item.id === 'f-2')).toBe(false);
    state = run(state, { type: 'undo' });
    expect(state.layout.furniture.some(item => item.id === 'f-1')).toBe(false);
    expect(reduce(state, { type: 'undo' })).toBe(state);
    state = run(state, { type: 'redo' }, { type: 'redo' });
    expect(state.layout).toEqual(full);
    expect(reduce(state, { type: 'redo' })).toBe(state);
  });

  test('new action clears redo', () => {
    let state = run(start(), { type: 'brush', kind: 'plant' }, { type: 'place', x: 3, y: 8 }, { type: 'undo' });
    expect(state.future).toHaveLength(1);
    state = run(state, { type: 'place', x: 5, y: 8 });
    expect(state.future).toHaveLength(0);
    expect(find(state, 'f-2')).toMatchObject({ x: 5, y: 8 });
  });

  test('undo restores a deleted desk with its use', () => {
    const state = run(start(), { type: 'delete', id: 'role:coder' }, { type: 'undo' });
    expect(find(state, 'role:coder')).toEqual({ id: 'role:coder', kind: 'desk', x: 10, y: 3, rot: 0, use: 'role:coder' });
    expect(state.layout).toEqual(base());
  });

  test('history keeps the last 100 steps', () => {
    let state = run(start(), { type: 'brush', kind: 'plant' }, { type: 'place', x: 3, y: 8 });
    const history = [state.layout];
    for (let i = 0; i < 150; i++) {
      state = reduce(state, { type: 'move', id: 'f-1', x: 3 + ((i + 1) % 2), y: 8 });
      history.push(state.layout);
    }
    expect(state.past).toHaveLength(100);
    let walked = state;
    for (let i = 0; i < 100; i++) walked = reduce(walked, { type: 'undo' });
    expect(walked.past).toHaveLength(0);
    expect(reduce(walked, { type: 'undo' })).toBe(walked);
    // The oldest steps are gone: the walk ends at the layout after commit 51 (place + 50 moves), not before the place.
    expect(walked.layout).toBe(history[50]);
  });

  test('redo keeps past within the history cap', () => {
    const filled = run(start(), { type: 'brush', kind: 'plant' }, { type: 'place', x: 3, y: 8 });
    const past = Array.from({ length: 100 }, () => base());
    const state: EditState = { ...filled, past, future: [base()] };
    const redone = reduce(state, { type: 'redo' });
    expect(redone.past).toHaveLength(100);
    expect(redone.past[99]).toBe(filled.layout);
    expect(redone.past[0]).toBe(past[1]);
  });

  test('a deleted last id is not reused', () => {
    const state = run(start(), { type: 'brush', kind: 'plant' }, { type: 'place', x: 3, y: 8 }, { type: 'delete', id: 'f-1' },
      { type: 'place', x: 3, y: 8 });
    expect(find(state, 'f-1')).toBeUndefined();
    expect(find(state, 'f-2')).toMatchObject({ kind: 'plant', x: 3, y: 8 });
  });

  test('a full palette still accepts paint over the only tile of an old paint', () => {
    const layout = base();
    const floorTiles = [...layout.tiles].flatMap((kind, index) => kind === 'f' ? [index] : []);
    const palette = [...layout.palette];
    const paint = layout.paint.slice();
    for (let i = 0; palette.length < 32; i++) {
      paint[floorTiles[i]] = palette.length;
      palette.push(`old${i}`);
    }
    const target = floorTiles[0];
    const full = createEditState({ ...layout, palette, paint });
    const state = run(full, { type: 'brush', paint: 'woodDark' }, { type: 'paint', x: target % layout.cols, y: Math.floor(target / layout.cols) });
    expect(state.past).toHaveLength(1);
    expect(paintAt(state.layout, target % layout.cols, Math.floor(target / layout.cols))).toBe('woodDark');
    expect(state.layout.palette).toHaveLength(32);
    expect(state.layout.palette).not.toContain('old0');
  });

  test('isDirty ignores key order', () => {
    const layout = { ...base(), appearances: { 'main:claude': 'a1', 'role:coder': 'a2' } };
    const state = run(createEditState(layout), { type: 'appearance', key: 'main:claude', character: null },
      { type: 'appearance', key: 'main:claude', character: 'a1' });
    expect(Object.keys(state.layout.appearances)).toEqual(['role:coder', 'main:claude']);
    expect(isDirty(state)).toBe(false);
  });

  test('assignDesk and replace refuse an invalid use', () => {
    const state = start();
    for (const use of ['role:', 'role:has space', 'bogus', 'main:other'] as never[]) {
      expect(reduce(state, { type: 'assignDesk', id: 'spare:0', use })).toBe(state);
    }
    const bad = { ...base(), furniture: base().furniture.map(item => item.id === 'spare:0' ? { ...item, use: 'role:a b' as never } : item) };
    expect(reduce(state, { type: 'replace', layout: bad })).toBe(state);
  });

  test('appearance refuses an invalid key or character', () => {
    const state = start();
    for (const key of ['bogus', 'main:other', 'role:', 'role:a b']) {
      expect(reduce(state, { type: 'appearance', key, character: 'a1' })).toBe(state);
    }
    for (const character of ['', 'has space', 'x'.repeat(65), 'a/b']) {
      expect(reduce(state, { type: 'appearance', key: 'main:claude', character })).toBe(state);
    }
    expect(reduce(state, { type: 'appearance', key: 'role:coder', character: 'p-claude.v2' }).layout.appearances)
      .toEqual({ 'role:coder': 'p-claude.v2' });
  });

  test('canReplace tells whether replace would accept the layout', () => {
    expect(canReplace(base())).toBe(true);
    const bad = { ...base(), furniture: base().furniture.map(item => item.id === 'spare:0' ? { ...item, use: 'role:a b' as never } : item) };
    expect(canReplace(bad)).toBe(false);
  });

  test('refused action returns the same state', () => {
    const state = run(start(), { type: 'brush', kind: 'plant' });
    expect(reduce(state, { type: 'place', x: 2, y: 3 })).toBe(state);
    expect(reduce(state, { type: 'delete', id: 'nope' })).toBe(state);
    expect(reduce(state, { type: 'tool', tool: 'select' })).toBe(state);
    expect(reduce(state, { type: 'select', id: 'nope' })).toBe(state);
    expect(reduce(state, { type: 'paint', x: 5, y: 5 })).toBe(state);
  });

  test('isDirty is false after undoing back to base', () => {
    const state = run(start(), { type: 'brush', kind: 'plant' }, { type: 'place', x: 3, y: 8 });
    expect(isDirty(start())).toBe(false);
    expect(isDirty(state)).toBe(true);
    expect(isDirty(reduce(state, { type: 'undo' }))).toBe(false);
  });

  test('replace is one undoable step', () => {
    const empty: OfficeLayout = { ...base(), furniture: [] };
    const state = run(start(), { type: 'select', id: 'main:claude' }, { type: 'replace', layout: empty });
    expect(state.layout).toBe(empty);
    expect(state.past).toHaveLength(1);
    expect(state.selectedId).toBeNull();
    expect(reduce(state, { type: 'undo' }).layout).toEqual(base());
    expect(reduce(state, { type: 'replace', layout: empty })).toBe(state);
  });

  test('an action during a stroke closes the stroke first and never mutates the layout', () => {
    const before = JSON.stringify(start().layout);
    const stroking = run(start(), { type: 'brush', paint: 'woodDark' }, { type: 'strokeStart' }, { type: 'paint', x: 5, y: 9 });
    const next = reduce(stroking, { type: 'delete', id: 'spare:0' });
    expect(next.stroke).toBeNull();
    expect(next.past).toHaveLength(2);
    expect(JSON.stringify(start().layout)).toBe(before);
  });
});
