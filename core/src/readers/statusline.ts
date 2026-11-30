import fs from 'node:fs';
import path from 'node:path';
import { isStatuslineSnapshot } from '../bridge/statusline';
import type { LimitWindow } from '../../../shared/types';

interface Statusline {
  sessionId: string;
  fiveHour: LimitWindow | null;
  weekly: LimitWindow | null;
  contextPct: number | null;
  at: number;
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function limit(value: unknown): LimitWindow | null {
  if (!value || typeof value !== 'object' || !('used_percentage' in value)) return null;
  const usedPct = finite(value.used_percentage);
  if (usedPct === null) return null;
  const reset = 'resets_at' in value ? value.resets_at : null;
  let resetsAt = null;
  if (typeof reset === 'number') resetsAt = finite(reset * 1000);
  else if (typeof reset === 'string' && /^-?\d+(?:\.\d+)?$/.test(reset)) resetsAt = finite(Number(reset) * 1000);
  else if (typeof reset === 'string' && /^\d{4}-\d{2}-\d{2}/.test(reset)) resetsAt = finite(Date.parse(reset));
  return { usedPct, resetsAt };
}

export function readStatusline(file: string): Statusline | null {
  // The bridge stages complete `<guid>.tmp` files next to the snapshots before publishing them.
  if (!isStatuslineSnapshot(path.basename(file))) return null;
  try {
    // The handle pins the same snapshot for both JSON and mtime across a concurrent rename.
    const fd = fs.openSync(file, 'r');
    try {
      const data = JSON.parse(fs.readFileSync(fd, 'utf8').replace(/^\uFEFF/, ''));
      if (typeof data?.session_id !== 'string' || !data.session_id.trim()) return null;
      return {
        sessionId: data.session_id,
        fiveHour: limit(data.rate_limits?.five_hour),
        weekly: limit(data.rate_limits?.seven_day),
        contextPct: finite(data.context_window?.used_percentage),
        at: fs.fstatSync(fd).mtimeMs,
      };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}
