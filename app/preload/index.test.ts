// @vitest-environment jsdom
import { expect, test, vi } from 'vitest';
import type { ClientMsg } from '../../shared/types';
import { FLUSH_LAYOUT, LAYOUT_FLUSHED } from '../layoutQuit';

const { expose, listeners, send } = vi.hoisted(() => ({
  expose: vi.fn<(name: string, bridge: {
    send(message: ClientMsg): void;
    onBeforeQuit(callback: () => Promise<void>): () => void;
  }) => void>(),
  listeners: new Map<string, (event: { ports: unknown[] }) => unknown>(),
  send: vi.fn(),
}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: expose },
  ipcRenderer: { on: (channel: string, callback: (event: { ports: unknown[] }) => unknown) => listeners.set(channel, callback), send },
}));

test('a capturing pagehide listener sends on the port before it closes, and quit acknowledges after the renderer flush settles', async () => {
  await import('./index');
  const bridge = expose.mock.calls[0][1];
  const port = { close: vi.fn(), postMessage: vi.fn(), onmessage: null };
  listeners.get('core-port')!({ ports: [port] });
  const message = { type: 'ctlLayoutSetCurrent', requestId: 1, current: { template: 'simple' } } as const;
  window.addEventListener('pagehide', () => bridge.send(message), { once: true, capture: true });
  window.dispatchEvent(new Event('pagehide'));
  expect(port.postMessage).toHaveBeenCalledExactlyOnceWith(message);
  expect(port.close).toHaveBeenCalledOnce();
  expect(port.postMessage.mock.invocationCallOrder[0]).toBeLessThan(port.close.mock.invocationCallOrder[0]);

  let acknowledge!: () => void;
  const unsubscribe = bridge.onBeforeQuit(() => new Promise(resolve => { acknowledge = resolve; }));
  const quit = listeners.get(FLUSH_LAYOUT)!({ ports: [] });
  expect(send).not.toHaveBeenCalled();
  acknowledge();
  await quit;
  expect(send).toHaveBeenCalledExactlyOnceWith(LAYOUT_FLUSHED);
  unsubscribe();
});

type NotifyBridge = {
  notify(payload: unknown): void;
  onNotificationClick(callback: (id: string) => void): () => void;
};

test('notify validates before invoking', async () => {
  await import('./index');
  const bridge = expose.mock.calls[0][1] as unknown as NotifyBridge;
  send.mockClear();
  expect(() => bridge.notify({ id: 'bad id', kind: 'approval', title: 'x', body: '' })).toThrow(TypeError);
  expect(() => bridge.notify({ id: 'a', kind: 'limit', title: 'x', body: '' })).toThrow(TypeError);
  expect(send).not.toHaveBeenCalled();
  const payload = { id: 'approval:p1', kind: 'approval', title: 'Approval needed', body: 'run' };
  bridge.notify({ ...payload, extra: true });
  expect(send).toHaveBeenCalledExactlyOnceWith('notify', payload);
});

test('onNotificationClick delivers ids and unsubscribes', async () => {
  await import('./index');
  const bridge = expose.mock.calls[0][1] as unknown as NotifyBridge;
  const callback = vi.fn();
  const off = bridge.onNotificationClick(callback);
  const deliver = listeners.get('notification-click') as unknown as (event: unknown, id: unknown) => void;
  deliver({}, 'approval:p1');
  deliver({}, 42);
  expect(callback).toHaveBeenCalledExactlyOnceWith('approval:p1');
  off();
  deliver({}, 'approval:p2');
  expect(callback).toHaveBeenCalledOnce();
});
