import { randomUUID } from 'node:crypto';
import type { Role, RoleCtlError, RoleInput } from '../../../shared/types';
import type { AppDb } from '../db';
import type { DatabaseSync } from '../util/sqlite';
import { STARTER_ROLES } from './defaults';
import { allowedToolsSchema, roleInputSchema } from './schema';

export interface RoleRepo {
  list(): Role[];
  get(id: string): Role | null;
  save(id: string | null, input: RoleInput): Role;
  remove(id: string): boolean;
}

export class RoleError extends Error {
  constructor(readonly code: RoleCtlError | 'invalid-input') { super(code); }
}

const insertSql = `INSERT INTO roles (id, name, name_key, provider, model, effort, instructions,
  allowed_tools_json, permission_mode, working_folder, appearance_id)
  VALUES (:id, :name, :nameKey, :provider, :model, :effort, :instructions,
    :allowedToolsJson, :permissionMode, :workingFolder, :appearanceId)`;

const selectSql = `SELECT id, name, provider, model, effort, instructions, allowed_tools_json AS allowedToolsJson,
  permission_mode AS permissionMode, working_folder AS workingFolder, appearance_id AS appearanceId FROM roles`;

type RoleRow = Omit<Role, 'allowedTools'> & { allowedToolsJson: string | null };

function readRole({ allowedToolsJson, ...role }: RoleRow): Role {
  if (allowedToolsJson === null) return { ...role, allowedTools: null };
  let value: unknown;
  try {
    value = JSON.parse(allowedToolsJson);
  } catch {
    return { ...role, allowedTools: [] };
  }
  const parsed = allowedToolsSchema.safeParse(value);
  return { ...role, allowedTools: parsed.success ? parsed.data : [] };
}

function bindings({ allowedTools, ...role }: Role) {
  return { ...role, nameKey: role.name.toLowerCase(), allowedToolsJson: allowedTools === null ? null : JSON.stringify(allowedTools) };
}

/** Called only from the v5 migration, inside the migration transaction. */
export function seedStarterRoles(db: DatabaseSync): void {
  const insert = db.prepare(insertSql);
  for (const input of STARTER_ROLES) {
    insert.run(bindings({ ...roleInputSchema.parse(input), id: randomUUID() }));
  }
}

export function createRoleRepo(db: AppDb): RoleRepo {
  const handle = db.raw();
  const list = handle.prepare(`${selectSql} ORDER BY name_key`);
  const get = handle.prepare(`${selectSql} WHERE id = ?`);
  const insert = handle.prepare(insertSql);
  const update = handle.prepare(`UPDATE roles SET name = :name, name_key = :nameKey, provider = :provider,
    model = :model, effort = :effort, instructions = :instructions, allowed_tools_json = :allowedToolsJson,
    permission_mode = :permissionMode, working_folder = :workingFolder, appearance_id = :appearanceId
    WHERE id = :id`);
  const remove = handle.prepare('DELETE FROM roles WHERE id = ?');

  return {
    list: () => (list.all() as RoleRow[]).map(readRole),
    get(id) {
      const row = get.get(id) as RoleRow | undefined;
      return row ? readRole(row) : null;
    },
    save(id, input) {
      const parsed = roleInputSchema.safeParse(input);
      if (!parsed.success) throw new RoleError('invalid-input');
      const role: Role = { ...parsed.data, id: id ?? randomUUID() };
      try {
        const { changes } = (id === null ? insert : update).run(bindings(role));
        if (!changes) throw new RoleError('unknown-role');
      } catch (error) {
        if (error instanceof Error && /^UNIQUE constraint failed: roles\.name(?:_key)?$/.test(error.message)) {
          throw new RoleError('role-name-taken');
        }
        throw error;
      }
      return role;
    },
    remove: id => Boolean(remove.run(id).changes),
  };
}
