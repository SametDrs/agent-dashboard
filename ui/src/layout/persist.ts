import type { CurrentLayout } from '@shared/types';

export function createLayoutPersister(send: (current: CurrentLayout) => Promise<boolean | 'layout-too-large'>,
  delayMs = 500, onTooLarge?: () => void) {
  let pending: { current: CurrentLayout; reportedTooLarge?: boolean; attempt?: { connection: number; done: Promise<void> } } | undefined;
  let connection: number | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function flush(): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    const write = pending;
    if (!write || connection === null) return Promise.resolve();
    if (write.attempt?.connection === connection) return write.attempt.done;
    const epoch = connection;
    const done = (async () => {
      try {
        const result = await send(write.current);
        if (pending !== write || connection !== epoch) return;
        if (result === true) pending = undefined;
        if (result === 'layout-too-large' && !write.reportedTooLarge) {
          write.reportedTooLarge = true;
          onTooLarge?.();
        }
      } catch { /* Keep the write for the next connection. */ }
    })();
    write.attempt = { connection: epoch, done };
    return done;
  }

  return {
    setConnection(next: number | null) {
      if (connection === next) return;
      connection = next;
      if (next !== null) void flush();
    },
    schedule(current: CurrentLayout) {
      pending = { current };
      clearTimeout(timer);
      timer = setTimeout(flush, delayMs);
    },
    flush,
    async flushBeforeQuit() {
      let previous: typeof pending;
      let epoch: typeof connection;
      do {
        previous = pending;
        epoch = connection;
        await flush();
      } while (pending && (pending !== previous || connection !== epoch));
    },
  };
}
