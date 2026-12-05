import type { NotifyKind } from './types';

/** Renderer → main: show an OS notification (fire-and-forget). */
export const NOTIFY_CHANNEL = 'notify';
/** Renderer → main: tray icon, tooltip and menu labels (fire-and-forget). */
export const TRAY_CHANNEL = 'tray-state';
/** Main → renderer: the id of a clicked notification. */
export const NOTIFY_CLICK_CHANNEL = 'notification-click';

export const NOTIFY_KINDS: readonly NotifyKind[] = ['approval', 'agentDone', 'agentError', 'stuck'];
export const NOTIFY_ID_MAX = 128;
export const NOTIFY_TITLE_MAX = 120;
export const NOTIFY_BODY_MAX = 300;
export const TRAY_PENDING_MAX = 9999;
export const TRAY_TOOLTIP_MAX = 120;
export const TRAY_LABEL_MAX = 40;
const idPattern = /^[A-Za-z0-9:_.-]+$/;

export interface NotifyPayload { id: string; kind: NotifyKind; title: string; body: string }
export interface TrayState { pending: number; tooltip: string; showLabel: string; quitLabel: string }

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function text(value: unknown, min: number, max: number): value is string {
  return typeof value === 'string' && value.length >= min && value.length <= max && !value.includes(String.fromCharCode(0));
}

/** A copy with only the known fields, or null when anything is out of range. */
export function parseNotifyPayload(v: unknown): NotifyPayload | null {
  const r = record(v);
  if (!r) return null;
  const { id, kind, title, body } = r;
  if (!text(id, 1, NOTIFY_ID_MAX) || !idPattern.test(id)) return null;
  if (typeof kind !== 'string' || !(NOTIFY_KINDS as readonly string[]).includes(kind)) return null;
  if (!text(title, 1, NOTIFY_TITLE_MAX) || !text(body, 0, NOTIFY_BODY_MAX)) return null;
  return { id, kind: kind as NotifyKind, title, body };
}

export function parseTrayState(v: unknown): TrayState | null {
  const r = record(v);
  if (!r) return null;
  const { pending, tooltip, showLabel, quitLabel } = r;
  if (typeof pending !== 'number' || !Number.isInteger(pending) || pending < 0 || pending > TRAY_PENDING_MAX) return null;
  if (!text(tooltip, 0, TRAY_TOOLTIP_MAX) || !text(showLabel, 1, TRAY_LABEL_MAX) || !text(quitLabel, 1, TRAY_LABEL_MAX)) return null;
  return { pending, tooltip, showLabel, quitLabel };
}
