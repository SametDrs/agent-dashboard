import type { ServerMsg } from '../../shared/types';
import type { CoreClient } from './hub';

/** Structural subset of Electron's MessagePortMain (core never imports electron). */
export interface PortLike {
  postMessage(msg: unknown): void;
  on(ev: 'message', cb: (e: { data: unknown }) => void): void;
  on(ev: 'close', cb: () => void): void;
  start(): void;
  close(): void;
}

/** Adapts a MessagePort to a CoreClient. The port starts when the first message listener is set. */
export function portClient(port: PortLike): CoreClient {
  let started = false;
  return {
    send(msg: ServerMsg) { port.postMessage(msg); },
    onMessage(cb) {
      port.on('message', e => {
        try { cb(e.data); } catch (error) { console.error('portClient:', error); }
      });
      if (!started) { started = true; port.start(); }
    },
    onClose(cb) { port.on('close', () => cb()); },
    close() { port.close(); },
  };
}
