import { existsSync } from 'node:fs';
import path from 'node:path';
import { uninstallBridge, type UninstallResult } from '../bridge/statusline';
import { paths } from '../paths';

/** Where the hub keeps the statusline backup; the ownership lock is `<backup>.lock`. */
export function bridgeBackupPath(dataDir: string): string {
  return path.join(dataDir, 'statusline.ps1.bak');
}

/**
 * Restores the statusline after a core died without restoring it (fatal crash or forced
 * terminate). Acts only when the core left its ownership lock behind, so a bridge owned by
 * another data dir is never touched; a lock of a still-live process yields 'not-owner'.
 * Call only after the core process has exited.
 */
export async function recoverBridge(home: string, dataDir: string): Promise<UninstallResult | 'no-lock'> {
  const backup = bridgeBackupPath(dataDir);
  if (!existsSync(backup + '.lock')) return 'no-lock';
  return uninstallBridge(paths(home).statuslinePs1, backup);
}
