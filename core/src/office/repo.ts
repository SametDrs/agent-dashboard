import type { OfficeCtlError, OfficeLayout } from '../../../shared/types';
import type { AppDb } from '../db';
import { officeLayoutSchema } from './schema';

export interface OfficeLayoutRepo {
  /** null without a row; throws `OfficeLayoutError('office-layout-corrupt')` for an unreadable row. */
  get(workspaceId: string): OfficeLayout | null;
  save(workspaceId: string, layout: OfficeLayout): void;
  reset(workspaceId: string): void;
}

export class OfficeLayoutError extends Error {
  constructor(readonly code: OfficeCtlError | 'invalid-input') { super(code); }
}

const maxDocBytes = 128 * 1024;

function serialize(layout: OfficeLayout): string {
  const parsed = officeLayoutSchema.safeParse(layout);
  if (!parsed.success) throw new OfficeLayoutError('invalid-input');
  const json = JSON.stringify(parsed.data);
  if (Buffer.byteLength(json, 'utf8') > maxDocBytes) throw new OfficeLayoutError('office-layout-too-large');
  return json;
}

export function createOfficeLayoutRepo(db: AppDb): OfficeLayoutRepo {
  const handle = db.raw();
  const get = handle.prepare('SELECT json FROM office_layouts WHERE workspace_id = ?');
  const upsert = handle.prepare(`INSERT INTO office_layouts (workspace_id, json, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(workspace_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`);
  const remove = handle.prepare('DELETE FROM office_layouts WHERE workspace_id = ?');
  return {
    get(workspaceId) {
      const row = get.get(workspaceId);
      if (!row) return null;
      const { json } = row;
      if (typeof json !== 'string' || Buffer.byteLength(json, 'utf8') > maxDocBytes) throw new OfficeLayoutError('office-layout-corrupt');
      try {
        return officeLayoutSchema.parse(JSON.parse(json)) as OfficeLayout;
      } catch {
        throw new OfficeLayoutError('office-layout-corrupt');
      }
    },
    save(workspaceId, layout) {
      upsert.run(workspaceId, serialize(layout), Date.now());
    },
    reset(workspaceId) {
      remove.run(workspaceId);
    },
  };
}
