import type { OfficeDeskUse, OfficeFurniture, OfficeLayout } from '@shared/types';
import type { FurnitureCatalog, FurnitureDef, Rotation } from './atlas';
import { footprint, nextRotation, rotationsOf, type Point } from './furniture';

export type EditTool = 'select' | 'place' | 'paint';

export interface EditState {
  layout: OfficeLayout;
  base: OfficeLayout;
  tool: EditTool;
  brush: { kind: string | null; rot: Rotation; paint: string | null };
  selectedId: string | null;
  past: OfficeLayout[];
  future: OfficeLayout[];
  /** The layout when the current paint stroke began, or null outside a stroke. */
  stroke: OfficeLayout | null;
  /** Lowest number the next `f-<n>` id may use; only grows, so a deleted id is never handed out again. */
  seq: number;
}

export type EditAction =
  | { type: 'tool'; tool: EditTool }
  | { type: 'brush'; kind?: string | null; rot?: Rotation; paint?: string | null }
  | { type: 'select'; id: string | null }
  | { type: 'place'; x: number; y: number }
  | { type: 'move'; id: string; x: number; y: number }
  | { type: 'rotate'; id?: string }
  | { type: 'delete'; id: string }
  | { type: 'strokeStart' }
  | { type: 'paint'; x: number; y: number }
  | { type: 'strokeEnd' }
  | { type: 'assignDesk'; id: string; use: OfficeDeskUse }
  | { type: 'appearance'; key: string; character: string | null }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'replace'; layout: OfficeLayout };

const historyLimit = 100;
const maxPalette = 32;
const maxAppearances = 200;
const maxFurniture = 400;

function own<T>(map: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

function tileKey({ x, y }: Point): string {
  return `${x},${y}`;
}

const useFormat = /^(main:(claude|codex|agy)|role:[^\s\0]{1,128})$/u;

function validUse(use: unknown): boolean {
  return use === undefined || use === 'spare' || (typeof use === 'string' && useFormat.test(use));
}

/** Same formats core accepts for an appearance override key and character id. */
const appearanceKeyFormat = /^(main:(claude|codex|agy)|role:[^\s\0]{1,128})$/u;
const characterFormat = /^[A-Za-z0-9:_.-]{1,64}$/u;

/** Whether `replace` would accept the layout (every desk use well formed). */
export function canReplace(layout: OfficeLayout): boolean {
  return layout.furniture.every(entry => validUse(entry.use));
}

/** Structural equality that ignores object key order. */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const other = b as unknown[];
    return a.length === other.length && a.every((value, index) => deepEqual(value, other[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length
    && keys.every(key => Object.hasOwn(right, key) && deepEqual(left[key], right[key]));
}

function sameLayout(a: OfficeLayout, b: OfficeLayout): boolean {
  return deepEqual(a, b);
}

function onRing({ cols, rows }: OfficeLayout, { x, y }: Point): boolean {
  return x === 0 || y === 0 || x === cols - 1 || y === rows - 1;
}

function insideGrid({ cols, rows }: OfficeLayout, { x, y }: Point): boolean {
  return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < cols && y < rows;
}

export function createEditState(layout: OfficeLayout): EditState {
  return {
    layout, base: layout, tool: 'select', brush: { kind: null, rot: 0, paint: null }, selectedId: null, past: [], future: [], stroke: null,
    seq: highestId(layout) + 1,
  };
}

/** True when the item fits: known kind and rotation, inside the grid, right surface, no clash on its layer, at most one door. */
export function canPlace(layout: OfficeLayout, catalog: FurnitureCatalog, item: Omit<OfficeFurniture, 'id'>, ignoreId?: string): boolean {
  const def = own(catalog.furniture, item.kind);
  if (!def || def.sprites[item.rot] === undefined) return false;
  const placed = footprint(def, item);
  if (!placed.tiles.every(tile => insideGrid(layout, tile))) return false;
  const surface = (tile: Point) => layout.tiles[tile.y * layout.cols + tile.x];
  if (def.mount === 'wall') {
    if (!placed.tiles.every(tile => surface(tile) === 'w')) return false;
  } else if (placed.tiles.some(tile => surface(tile) === 'w')) {
    return false;
  }
  if (def.door) {
    const corner = (item.x === 0 || item.x === layout.cols - 1) && (item.y === 0 || item.y === layout.rows - 1);
    if (!onRing(layout, item) || corner) return false;
  }
  const taken = new Set<string>();
  for (const other of layout.furniture) {
    if (other.id === ignoreId) continue;
    const otherDef = own(catalog.furniture, other.kind);
    if (!otherDef || otherDef.sprites[other.rot] === undefined) continue;
    if (def.door && otherDef.door) return false;
    if (otherDef.layer !== def.layer) continue;
    for (const tile of footprint(otherDef, other).tiles) taken.add(tileKey(tile));
  }
  return !placed.tiles.some(tile => taken.has(tileKey(tile)));
}

function highestId(layout: OfficeLayout): number {
  let highest = 0;
  for (const { id } of layout.furniture) {
    const match = /^f-(\d+)$/u.exec(id);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return highest;
}

function commit(state: EditState, layout: OfficeLayout, extra: Partial<EditState> = {}): EditState {
  return {
    ...state,
    ...extra,
    layout,
    past: [...state.past, state.layout].slice(-historyLimit),
    future: [],
  };
}

function withFurniture(layout: OfficeLayout, furniture: OfficeFurniture[]): OfficeLayout {
  return { ...layout, furniture };
}

/** Drops palette entries no tile uses and renumbers the paint indices. */
function prunePalette(layout: OfficeLayout): OfficeLayout {
  const used = new Set(layout.paint);
  if (layout.palette.every((_, index) => used.has(index))) return layout;
  const remap = new Map<number, number>();
  const palette: string[] = [];
  layout.palette.forEach((id, index) => {
    if (used.has(index)) {
      remap.set(index, palette.length);
      palette.push(id);
    }
  });
  return { ...layout, palette, paint: layout.paint.map(index => remap.get(index) ?? 0) };
}

function paintTile(layout: OfficeLayout, catalog: FurnitureCatalog, paintId: string, at: Point): OfficeLayout | null {
  const paint = own(catalog.paints, paintId);
  if (!paint || !insideGrid(layout, at)) return null;
  const index = at.y * layout.cols + at.x;
  const current = layout.tiles[index];
  const target = paint.kind === 'wall' ? 'w' : 'f';
  if (onRing(layout, at) && target !== current) return null;
  if (target !== current) {
    // Turning floor into wall (or back) must not leave furniture on the wrong surface.
    for (const item of layout.furniture) {
      const def = own(catalog.furniture, item.kind);
      if (!def || def.sprites[item.rot] === undefined) continue;
      const covers = footprint(def, item).tiles.some(tile => tile.x === at.x && tile.y === at.y);
      if (!covers) continue;
      if (target === 'w' && def.mount !== 'wall') return null;
      if (target === 'f' && def.mount === 'wall') return null;
    }
  }
  let slot = layout.palette.indexOf(paintId);
  if (slot < 0 && layout.palette.length >= maxPalette) {
    // Free unused slots first, then the slot of a paint only this tile uses.
    layout = prunePalette(layout);
    const old = layout.paint[index];
    if (layout.palette.length >= maxPalette && layout.paint.some((value, at) => value === old && at !== index)) return null;
    if (layout.palette.length >= maxPalette) {
      const palette = layout.palette.slice();
      palette[old] = paintId;
      const tiles = target === current ? layout.tiles : `${layout.tiles.slice(0, index)}${target}${layout.tiles.slice(index + 1)}`;
      return { ...layout, tiles, palette };
    }
  }
  const palette = slot < 0 ? [...layout.palette, paintId] : layout.palette;
  if (slot < 0) slot = palette.length - 1;
  if (layout.paint[index] === slot && target === current) return null;
  const tiles = target === current ? layout.tiles : `${layout.tiles.slice(0, index)}${target}${layout.tiles.slice(index + 1)}`;
  const painted = layout.paint.slice();
  painted[index] = slot;
  return { ...layout, tiles, palette, paint: painted };
}

function endStroke(state: EditState): EditState {
  const { stroke } = state;
  if (!stroke) return state;
  const layout = prunePalette(state.layout);
  if (sameLayout(layout, stroke)) return { ...state, layout: stroke, stroke: null };
  return { ...state, layout, stroke: null, past: [...state.past, stroke].slice(-historyLimit), future: [] };
}

const strokeSafe = new Set<EditAction['type']>(['paint', 'strokeEnd', 'tool', 'brush', 'select']);

export function makeEditReducer(catalog: FurnitureCatalog): (state: EditState, action: EditAction) => EditState {
  const defOf = (kind: string): FurnitureDef | undefined => own(catalog.furniture, kind);

  function reduceOne(state: EditState, action: EditAction): EditState {
    const { layout } = state;
    const item = (id: string) => layout.furniture.find(entry => entry.id === id);
    switch (action.type) {
      case 'tool':
        return action.tool === state.tool ? state : { ...state, tool: action.tool };
      case 'brush': {
        let { kind, rot, paint } = state.brush;
        if (action.kind !== undefined) {
          if (action.kind !== null && !defOf(action.kind)) return state;
          kind = action.kind;
        }
        if (action.paint !== undefined) {
          if (action.paint !== null && !own(catalog.paints, action.paint)) return state;
          paint = action.paint;
        }
        if (action.rot !== undefined) rot = action.rot;
        const def = kind === null ? undefined : defOf(kind);
        if (def && def.sprites[rot] === undefined) rot = rotationsOf(def)[0] ?? 0;
        const { brush } = state;
        if (kind === brush.kind && rot === brush.rot && paint === brush.paint) return state;
        return { ...state, brush: { kind, rot, paint } };
      }
      case 'select': {
        if (action.id !== null && !item(action.id)) return state;
        return action.id === state.selectedId ? state : { ...state, selectedId: action.id };
      }
      case 'place': {
        const { kind, rot } = state.brush;
        if (kind === null || layout.furniture.length >= maxFurniture) return state;
        const entry = { kind, x: action.x, y: action.y, rot };
        if (!canPlace(layout, catalog, entry)) return state;
        const n = Math.max(state.seq, highestId(layout) + 1);
        return commit(state, withFurniture(layout, [...layout.furniture, { id: `f-${n}`, ...entry }]), { seq: n + 1 });
      }
      case 'move': {
        const found = item(action.id);
        if (!found || (found.x === action.x && found.y === action.y)) return state;
        if (!canPlace(layout, catalog, { ...found, x: action.x, y: action.y }, found.id)) return state;
        return commit(state, withFurniture(layout, layout.furniture.map(entry =>
          entry.id === found.id ? { ...entry, x: action.x, y: action.y } : entry)));
      }
      case 'rotate': {
        if (action.id === undefined) {
          const def = state.brush.kind === null ? undefined : defOf(state.brush.kind);
          if (!def) return state;
          const rot = nextRotation(def, state.brush.rot);
          return rot === state.brush.rot ? state : { ...state, brush: { ...state.brush, rot } };
        }
        const found = item(action.id);
        const def = found && defOf(found.kind);
        if (!found || !def || def.sprites[found.rot] === undefined) return state;
        const rot = nextRotation(def, found.rot);
        if (rot === found.rot || !canPlace(layout, catalog, { ...found, rot }, found.id)) return state;
        return commit(state, withFurniture(layout, layout.furniture.map(entry => entry.id === found.id ? { ...entry, rot } : entry)));
      }
      case 'delete': {
        if (!item(action.id)) return state;
        return commit(state, withFurniture(layout, layout.furniture.filter(entry => entry.id !== action.id)),
          { selectedId: state.selectedId === action.id ? null : state.selectedId });
      }
      case 'strokeStart':
        return state.stroke ? state : { ...state, stroke: layout };
      case 'paint': {
        const { paint } = state.brush;
        if (paint === null) return state;
        const painted = paintTile(layout, catalog, paint, action);
        if (!painted) return state;
        // Outside a stroke a single paint is its own step.
        return state.stroke ? { ...state, layout: painted } : commit(state, prunePalette(painted));
      }
      case 'strokeEnd':
        return endStroke(state);
      case 'assignDesk': {
        const found = item(action.id);
        const def = found && defOf(found.kind);
        if (!found || !def?.seat || !validUse(action.use)) return state;
        const next: OfficeFurniture[] = layout.furniture.map(entry => {
          if (entry.id === found.id) {
            const { use: _use, ...rest } = entry;
            return action.use === 'spare' ? rest : { ...rest, use: action.use };
          }
          if (action.use !== 'spare' && entry.use === action.use) {
            const { use: _use, ...rest } = entry;
            return rest;
          }
          return entry;
        });
        const changed = next.some((entry, index) => entry.use !== layout.furniture[index].use);
        return changed ? commit(state, withFurniture(layout, next)) : state;
      }
      case 'appearance': {
        if (!appearanceKeyFormat.test(action.key)) return state;
        if (action.character !== null && !characterFormat.test(action.character)) return state;
        const has = Object.hasOwn(layout.appearances, action.key);
        if (action.character === null) {
          if (!has) return state;
          const { [action.key]: _removed, ...rest } = layout.appearances;
          return commit(state, { ...layout, appearances: rest });
        }
        if (has && layout.appearances[action.key] === action.character) return state;
        if (!has && Object.keys(layout.appearances).length >= maxAppearances) return state;
        return commit(state, { ...layout, appearances: { ...layout.appearances, [action.key]: action.character } });
      }
      case 'undo':
      case 'redo': {
        const from = action.type === 'undo' ? state.past : state.future;
        if (from.length === 0) return state;
        const target = from[from.length - 1];
        const rest = from.slice(0, -1);
        const selectedId = state.selectedId !== null && target.furniture.some(entry => entry.id === state.selectedId)
          ? state.selectedId : null;
        return action.type === 'undo'
          ? { ...state, layout: target, past: rest, future: [...state.future, layout], selectedId }
          : { ...state, layout: target, past: [...state.past, layout].slice(-historyLimit), future: rest, selectedId };
      }
      case 'replace': {
        if (sameLayout(layout, action.layout) || !canReplace(action.layout)) return state;
        const selectedId = state.selectedId !== null && action.layout.furniture.some(entry => entry.id === state.selectedId)
          ? state.selectedId : null;
        return commit(state, action.layout, { selectedId });
      }
    }
  }

  return (state, action) => {
    // A committing action while a stroke is open closes the stroke first, so the stroke is never lost or merged.
    const settled = state.stroke && !strokeSafe.has(action.type) ? endStroke(state) : state;
    return reduceOne(settled, action);
  };
}

export function isDirty(state: EditState): boolean {
  return !sameLayout(state.layout, state.base);
}
