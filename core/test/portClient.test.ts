import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { portClient, type PortLike } from '../src/portClient';

class FakePort extends EventEmitter {
  posted: unknown[] = [];
  started = 0;
  postMessage(msg: unknown) { this.posted.push(msg); }
  start() { this.started++; }
}

function make() {
  const port = new FakePort();
  const client = portClient(port as unknown as PortLike);
  return { port, client };
}

describe('portClient', () => {
  it('send posts the message', () => {
    const { port, client } = make();
    client.send({ type: 'refreshAgy' } as never);
    expect(port.posted).toEqual([{ type: 'refreshAgy' }]);
  });

  it('incoming data reaches onMessage', () => {
    const { port, client } = make();
    const cb = vi.fn();
    client.onMessage(cb);
    port.emit('message', { data: { type: 'x' } });
    expect(cb).toHaveBeenCalledWith({ type: 'x' });
  });

  it('port close fires onClose', () => {
    const { port, client } = make();
    const cb = vi.fn();
    client.onClose(cb);
    port.emit('close');
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('start() is called once', () => {
    const { port, client } = make();
    client.onMessage(() => {});
    client.onMessage(() => {});
    client.onClose(() => {});
    expect(port.started).toBe(1);
  });

  it('a throwing onMessage callback does not escape', () => {
    const { port, client } = make();
    client.onMessage(() => { throw new Error('boom'); });
    expect(() => port.emit('message', { data: 1 })).not.toThrow();
  });
});

describe('portClient close', () => {
  it('close() closes the port', () => {
    const port = Object.assign(new FakePort(), { closed: 0, close() { this.closed++; } });
    const client = portClient(port as unknown as PortLike);
    client.close();
    expect(port.closed).toBe(1);
  });
});
