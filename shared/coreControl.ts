/** main -> core control messages over process.parentPort. */
export type CoreControl = { type: 'connect' } | { type: 'shutdown' };
/** core -> main status messages. */
export type CoreStatus = { type: 'ready' } | { type: 'stopped' };
