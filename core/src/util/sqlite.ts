import { createRequire } from 'node:module';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';

// Vite (vitest) strips the `node:` prefix from `sqlite` and fails to resolve it; load via require instead.
const req = createRequire(import.meta.url);
export const DatabaseSync = req('node:sqlite').DatabaseSync as typeof DatabaseSyncType;
export type DatabaseSync = DatabaseSyncType;
