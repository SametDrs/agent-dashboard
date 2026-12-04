import { expect, test, vi } from 'vitest';
import type { CurrentLayout } from '@shared/types';
import { createLayoutPersister } from './persist';

test('retries a failed latest write on reconnect without replaying superseded writes', async () => {
  const older: CurrentLayout = { template: 'simple' };
  const latest: CurrentLayout = { template: 'office' };
  let failOld!: (ok: boolean) => void;
  const send = vi.fn<(layout: CurrentLayout) => Promise<boolean>>()
    .mockImplementationOnce(() => new Promise(resolve => { failOld = resolve; }))
    .mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const persister = createLayoutPersister(send);
  persister.setConnection(1);
  persister.schedule(older);
  const oldWrite = persister.flush();
  persister.schedule(latest);
  await persister.flush();
  failOld(false);
  await oldWrite;
  persister.setConnection(null);
  persister.setConnection(2);
  await persister.flush();
  persister.setConnection(3);
  expect(send.mock.calls).toEqual([[older], [latest], [latest]]);
});

test('reconnect sends the newest disconnected edit even with a reply still in flight', async () => {
  let resolveOld!: (ok: boolean) => void;
  const send = vi.fn<(layout: CurrentLayout) => Promise<boolean>>()
    .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; })).mockResolvedValue(true);
  const persister = createLayoutPersister(send);
  const latest: CurrentLayout = { template: 'mixed' };
  persister.setConnection(1);
  persister.schedule({ template: 'simple' });
  const oldWrite = persister.flush();
  persister.setConnection(null);
  persister.schedule(latest);
  await persister.flush();
  expect(send).toHaveBeenCalledTimes(1);
  resolveOld(true);
  await oldWrite;
  persister.setConnection(2);
  await persister.flush();
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenLastCalledWith(latest);
});

test('quit waits for a newer edit queued while the previous write is being acknowledged', async () => {
  let first!: (ok: boolean) => void;
  let second!: (ok: boolean) => void;
  const send = vi.fn<(layout: CurrentLayout) => Promise<boolean>>()
    .mockImplementationOnce(() => new Promise(resolve => { first = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { second = resolve; }));
  const persister = createLayoutPersister(send);
  persister.setConnection(1);
  persister.schedule({ template: 'simple' });
  const finished = vi.fn();
  const quit = persister.flushBeforeQuit().then(finished);
  const latest: CurrentLayout = { template: 'mixed' };
  persister.schedule(latest);
  first(true);
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(latest));
  expect(finished).not.toHaveBeenCalled();
  second(true);
  await quit;
  expect(finished).toHaveBeenCalledOnce();
});
