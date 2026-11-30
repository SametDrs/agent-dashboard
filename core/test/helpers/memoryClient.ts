import type { ServerMsg } from '../../../shared/types';
import type { CoreClient } from '../../src/hub';

export function memoryClient() {
  const received: ServerMsg[] = [];
  let onMessage: (msg: unknown) => void = () => {};
  let onClose: () => void = () => {};
  const state = { closed: 0 };
  const client: CoreClient = {
    send: msg => { received.push(msg); },
    onMessage: cb => { onMessage = cb; },
    onClose: cb => { onClose = cb; },
    close: () => { state.closed++; },
  };
  /** `close` simulates the remote end closing; `state.closed` counts hub-initiated close() calls. */
  return { client, received, state, push: (msg: unknown) => onMessage(msg), close: () => onClose() };
}

export type MemoryClient = ReturnType<typeof memoryClient>;
