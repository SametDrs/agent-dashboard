import { randomUUID } from 'node:crypto';
import type { CurrentLayout, CurrentLayoutState, LayoutCtlError, LayoutDoc, LayoutStorageError, LayoutView } from '../../../shared/types';
import type { AppDb } from '../db';
import { currentLayoutSchema, layoutDocSchema, layoutNameSchema } from './schema';

export interface LayoutRepo {
  list(): LayoutView[];
  get(id: string): LayoutDoc | null;
  save(id: string | null, name: string, doc: LayoutDoc): LayoutView;
  rename(id: string, name: string): void;
  delete(id: string): void;
  getCurrent(): CurrentLayout | null;
  getCurrentState(): CurrentLayoutState;
  setCurrent(current: CurrentLayout): void;
}

export class LayoutError extends Error {
  constructor(readonly code: LayoutCtlError | LayoutStorageError | 'invalid-input') { super(code); }
}

const currentKey = 'layout.current';
const maxDocBytes = 256 * 1024;
const maxLayouts = 50;

function normalizeName(name: string): string {
  const parsed = layoutNameSchema.safeParse(name);
  if (!parsed.success) throw new LayoutError('layout-name-invalid');
  return parsed.data;
}

function foldName(name: string): string {
  return name.normalize('NFC').toUpperCase().toLowerCase();
}

function serializeDoc(doc: LayoutDoc): string {
  const parsed = layoutDocSchema.safeParse(doc);
  if (!parsed.success) throw new LayoutError('invalid-input');
  let json: string;
  try {
    json = JSON.stringify(parsed.data);
  } catch {
    throw new LayoutError('invalid-input');
  }
  if (Buffer.byteLength(json, 'utf8') > maxDocBytes) throw new LayoutError('layout-too-large');
  if (!layoutDocSchema.safeParse(JSON.parse(json)).success) throw new LayoutError('invalid-input');
  return json;
}

export function createLayoutRepo(db: AppDb): LayoutRepo {
  const handle = db.raw();
  const list = handle.prepare('SELECT id, name, updated_at AS updatedAt FROM layouts ORDER BY name COLLATE NOCASE, id');
  const get = handle.prepare('SELECT json FROM layouts WHERE id = ?');
  const insert = handle.prepare('INSERT INTO layouts (id, name, json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
  const update = handle.prepare('UPDATE layouts SET json = ?, updated_at = ? WHERE id = ? RETURNING id, name, updated_at AS updatedAt');
  const rename = handle.prepare('UPDATE layouts SET name = ?, updated_at = ? WHERE id = ?');
  const remove = handle.prepare('DELETE FROM layouts WHERE id = ?');
  const listLayouts = () => list.all() as unknown as LayoutView[];

  // SQLite NOCASE covers ASCII. Compare Unicode names under the same write lock as the mutation.
  function writeNamed<T>(id: string | null, name: string, write: () => T): T {
    handle.exec('BEGIN IMMEDIATE');
    try {
      const rows = listLayouts();
      if (id !== null && !rows.some(row => row.id === id)) throw new LayoutError('layout-not-found');
      const nameKey = foldName(name);
      if (rows.some(row => row.id !== id && foldName(row.name) === nameKey)) {
        throw new LayoutError('layout-name-taken');
      }
      if (id === null && rows.length >= maxLayouts) throw new LayoutError('layout-limit');
      const result = write();
      handle.exec('COMMIT');
      return result;
    } catch (error) {
      try { handle.exec('ROLLBACK'); } catch { /* keep the original error */ }
      throw error;
    }
  }

  function getCurrentState(): CurrentLayoutState {
    const json = db.getSetting(currentKey);
    if (json === undefined) return { currentLayout: null, currentLayoutCorrupt: false };
    try {
      const parsed = currentLayoutSchema.parse(JSON.parse(json));
      if ('doc' in parsed) serializeDoc(parsed.doc);
      return { currentLayout: parsed, currentLayoutCorrupt: false };
    } catch {
      return { currentLayout: null, currentLayoutCorrupt: true };
    }
  }

  return {
    list: listLayouts,
    get(id) {
      const row = get.get(id);
      if (!row) return null;
      const { json } = row;
      if (typeof json !== 'string' || Buffer.byteLength(json, 'utf8') > maxDocBytes) throw new LayoutError('layout-corrupt');
      try {
        return layoutDocSchema.parse(JSON.parse(json));
      } catch {
        throw new LayoutError('layout-corrupt');
      }
    },
    save(id, name, doc) {
      if (id === null) name = normalizeName(name);
      const json = serializeDoc(doc);
      if (id !== null) {
        // The name on a Save request may predate a rename from another client.
        const row = update.get(json, Date.now(), id) as LayoutView | undefined;
        if (!row) throw new LayoutError('layout-not-found');
        return row;
      }
      return writeNamed(null, name, () => {
        const layout = { id: randomUUID(), name, updatedAt: Date.now() };
        insert.run(layout.id, name, json, layout.updatedAt, layout.updatedAt);
        return layout;
      });
    },
    rename(id, name) {
      name = normalizeName(name);
      writeNamed(id, name, () => rename.run(name, Date.now(), id));
    },
    delete(id) {
      if (!remove.run(id).changes) throw new LayoutError('layout-not-found');
    },
    getCurrent: () => getCurrentState().currentLayout,
    getCurrentState,
    setCurrent(current) {
      const parsed = currentLayoutSchema.safeParse(current);
      if (!parsed.success) throw new LayoutError('invalid-input');
      const value = parsed.data;
      const json = 'doc' in value
        ? JSON.stringify({ layoutId: value.layoutId, doc: JSON.parse(serializeDoc(value.doc)) })
        : JSON.stringify(value);
      db.setSetting(currentKey, json);
    },
  };
}
