import type { CurrentLayout } from '@shared/types';

export function createLayoutPersister(send: (current: CurrentLayout) => void, delayMs = 500) {
  let pending: CurrentLayout | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    const current = pending;
    pending = undefined;
    if (current) send(current);
  }

  return {
    schedule(current: CurrentLayout) {
      pending = current;
      clearTimeout(timer);
      timer = setTimeout(flush, delayMs);
    },
    flush,
  };
}
