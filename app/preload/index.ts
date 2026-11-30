import { contextBridge, ipcRenderer } from 'electron';
import type { ClientMsg, ServerMsg } from '../../shared/types';

let port: MessagePort | undefined;
const messageListeners = new Set<(msg: ServerMsg) => void>();
const connectionListeners = new Set<(connected: boolean) => void>();
const queue: ClientMsg[] = [];

function setConnected(connected: boolean) {
  for (const cb of [...connectionListeners]) cb(connected);
}

// The page gets a fresh port after every load; the sandboxed preload receives it from main.
ipcRenderer.on('core-port', e => {
  port?.close();
  const next = e.ports[0];
  port = next;
  next.onmessage = ev => { for (const cb of [...messageListeners]) cb(ev.data as ServerMsg); };
  next.start();
  for (const msg of queue.splice(0)) next.postMessage(msg);
  setConnected(true);
});

contextBridge.exposeInMainWorld('core', {
  send(msg: ClientMsg) {
    if (port) port.postMessage(msg);
    else if (queue.length < 100) queue.push(msg);
  },
  onMessage(cb: (msg: ServerMsg) => void) {
    messageListeners.add(cb);
    return () => { messageListeners.delete(cb); };
  },
  onConnection(cb: (connected: boolean) => void) {
    connectionListeners.add(cb);
    if (port) cb(true);
    return () => { connectionListeners.delete(cb); };
  },
});
