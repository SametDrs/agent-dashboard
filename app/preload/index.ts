import { contextBridge, ipcRenderer } from 'electron';
import type { ClientMsg, ServerMsg, ThemePref } from '../../shared/types';
import { FLUSH_LAYOUT, LAYOUT_FLUSHED } from '../layoutQuit';
import { NOTIFY_CHANNEL, NOTIFY_CLICK_CHANNEL, parseNotifyPayload, parseTrayState, TRAY_CHANNEL, type NotifyPayload, type TrayState } from '../../shared/notifyIpc';

const maxQueued = 100;
const maxPending = 10_000;

let port: MessagePort | undefined;
const messageListeners = new Set<(msg: ServerMsg) => void>();
const connectionListeners = new Set<(connected: boolean) => void>();
const notificationClickListeners = new Set<(id: string) => void>();
/** Client messages sent before a port exists. */
const queue: ClientMsg[] = [];
/** Server messages that arrived while nobody listened (e.g. the snapshot before React subscribed). */
const pending: ServerMsg[] = [];
let flushScheduled = false;
let flushLayoutBeforeQuit: (() => Promise<void>) | undefined;

function call<T>(cb: (value: T) => void, value: T) {
  try { cb(value); } catch (error) { console.error('core listener failed:', error); }
}

function setConnected(connected: boolean) {
  for (const cb of [...connectionListeners]) call(cb, connected);
}

function flush() {
  flushScheduled = false;
  while (pending.length && messageListeners.size) {
    const msg = pending.shift()!;
    for (const cb of [...messageListeners]) call(cb, msg);
  }
}

function deliver(msg: ServerMsg) {
  // Keep order: while older messages wait, new ones queue behind them.
  if (!messageListeners.size || pending.length) {
    if (pending.length < maxPending) pending.push(msg);
    else console.error('core: dropping a message, nobody is listening');
    if (messageListeners.size) scheduleFlush();
    return;
  }
  for (const cb of [...messageListeners]) call(cb, msg);
}

function scheduleFlush() {
  if (flushScheduled) return;
  flushScheduled = true;
  queueMicrotask(flush);
}

function closePort() {
  if (!port) return;
  const old = port;
  port = undefined;
  old.onmessage = null;
  try { old.close(); } catch { /* already closed */ }
}

function isClientMsg(msg: unknown): msg is ClientMsg {
  return !!msg && typeof msg === 'object' && typeof (msg as { type?: unknown }).type === 'string';
}

function requireFunction(cb: unknown): asserts cb is (...args: never[]) => void {
  if (typeof cb !== 'function') throw new TypeError('callback must be a function');
}

// The page gets a fresh port after every load or core restart; the sandboxed preload receives it from main.
ipcRenderer.on('core-port', e => {
  const next = e.ports[0];
  if (!next) return;
  closePort();
  pending.length = 0; // anything buffered came from the previous core
  port = next;
  next.onmessage = ev => deliver(ev.data as ServerMsg);
  for (const msg of queue.splice(0)) {
    try { next.postMessage(msg); } catch (error) { console.error('core: queued message dropped:', error); }
  }
  setConnected(true);
});

// The core crashed; a restarted core comes with a new 'core-port'.
ipcRenderer.on('core-disconnected', () => {
  closePort();
  pending.length = 0;
  setConnected(false);
});

// Close our end promptly instead of waiting for GC, so core releases this client. The page flushes its
// final layout write in a capturing pagehide listener, which runs before this one.
window.addEventListener('pagehide', () => closePort());

ipcRenderer.on(NOTIFY_CLICK_CHANNEL, (_event, id: unknown) => {
  if (typeof id !== 'string') return;
  for (const cb of [...notificationClickListeners]) call(cb, id);
});

ipcRenderer.on(FLUSH_LAYOUT, async () => {
  try { await flushLayoutBeforeQuit?.(); }
  catch (error) { console.error('flushing layout before quit failed:', error); }
  finally { ipcRenderer.send(LAYOUT_FLUSHED); }
});

contextBridge.exposeInMainWorld('core', {
  send(msg: ClientMsg) {
    if (!isClientMsg(msg)) throw new TypeError('invalid core message');
    if (port) port.postMessage(msg);
    else if (queue.length < maxQueued) queue.push(msg);
  },
  onMessage(cb: (msg: ServerMsg) => void) {
    requireFunction(cb);
    messageListeners.add(cb);
    if (pending.length) scheduleFlush();
    return () => { messageListeners.delete(cb); };
  },
  async pickFolder(): Promise<string | null> {
    const folder: unknown = await ipcRenderer.invoke('pick-folder');
    return typeof folder === 'string' ? folder : null;
  },
  setTheme(pref: ThemePref) {
    if (pref !== 'system' && pref !== 'dark' && pref !== 'light') throw new TypeError('invalid theme');
    void ipcRenderer.invoke('set-theme', pref).catch((error: unknown) => console.error('set-theme failed:', error));
  },
  notify(p: NotifyPayload) {
    const payload = parseNotifyPayload(p);
    if (!payload) throw new TypeError('invalid notification');
    ipcRenderer.send(NOTIFY_CHANNEL, payload);
  },
  setTray(s: TrayState) {
    const state = parseTrayState(s);
    if (!state) throw new TypeError('invalid tray state');
    ipcRenderer.send(TRAY_CHANNEL, state);
  },
  onNotificationClick(cb: (id: string) => void) {
    requireFunction(cb);
    notificationClickListeners.add(cb);
    return () => { notificationClickListeners.delete(cb); };
  },
  onConnection(cb: (connected: boolean) => void) {
    requireFunction(cb);
    connectionListeners.add(cb);
    // Always report the current state, so a late subscriber also learns about a disconnect.
    call(cb, port !== undefined);
    return () => { connectionListeners.delete(cb); };
  },
  onBeforeQuit(cb: () => Promise<void>) {
    requireFunction(cb);
    flushLayoutBeforeQuit = cb;
    return () => { if (flushLayoutBeforeQuit === cb) flushLayoutBeforeQuit = undefined; };
  },
});
