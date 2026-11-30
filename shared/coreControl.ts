/**
 * main -> core control messages over process.parentPort.
 * `start` is sent only after main has placed core in its Job Object, so nothing core
 * spawns (CLI pollers, readers) can run outside containment.
 */
export type CoreControl = { type: 'start' } | { type: 'connect' } | { type: 'shutdown' };
/** core -> main status messages. */
export type CoreStatus = { type: 'ready' } | { type: 'stopped' };

export function isCoreStatus(data: unknown): data is CoreStatus {
  if (!data || typeof data !== 'object' || !('type' in data)) return false;
  return data.type === 'ready' || data.type === 'stopped';
}

export function parseCoreControl(data: unknown): CoreControl | undefined {
  if (!data || typeof data !== 'object' || !('type' in data)) return undefined;
  const type = data.type;
  return type === 'start' || type === 'connect' || type === 'shutdown' ? { type } : undefined;
}
