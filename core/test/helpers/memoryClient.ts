import type { ServerMsg } from '../../../shared/types';
import type { CoreClient } from '../../src/hub';

export function memoryClient() {
  const received: ServerMsg[] = [];
  let onMessage: (msg: unknown) => void = () => {};
  let onClose: () => void = () => {};
  const client: CoreClient = {
    send: msg => { received.push(msg); },
    onMessage: cb => { onMessage = cb; },
    onClose: cb => { onClose = cb; },
  };
  return { client, received, push: (msg: unknown) => onMessage(msg), close: () => onClose() };
}

export type MemoryClient = ReturnType<typeof memoryClient>;
