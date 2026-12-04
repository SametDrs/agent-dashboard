import { createContext, useContext, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import type { ControlledSession, PendingApproval } from '@shared/types';
import type { Failure } from './ctlError';

interface ApprovalState {
  reason: string;
  picked: ReadonlyMap<string, string[]>;
  other: ReadonlyMap<string, string>;
  attempt?: symbol;
  failure?: Failure;
}

const empty: ApprovalState = { reason: '', picked: new Map(), other: new Map() };
const keyFor = ({ sessionId, id }: PendingApproval) => JSON.stringify([sessionId, id]);

function createApprovalStore() {
  const states = new Map<string, ApprovalState>();
  const listeners = new Set<() => void>();
  const get = (key: string) => states.get(key) ?? empty;
  const notify = () => listeners.forEach(listener => listener());
  return {
    get,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    update(key: string, updateState: (current: ApprovalState) => ApprovalState) {
      const current = get(key);
      const next = updateState(current);
      if (next === current) return;
      states.set(key, next);
      notify();
    },
    prune(sessions: readonly ControlledSession[]) {
      if (!states.size) return;
      const pending = new Set(sessions.flatMap(session => session.pending.map(keyFor)));
      let changed = false;
      for (const key of states.keys()) {
        if (pending.has(key)) continue;
        states.delete(key);
        changed = true;
      }
      if (changed) notify();
    },
  };
}

export const ApprovalStateContext = createContext<ReturnType<typeof createApprovalStore> | null>(null);

export function useApprovalStore(sessions: readonly ControlledSession[]) {
  const [store] = useState(createApprovalStore);
  useLayoutEffect(() => store.prune(sessions), [store, sessions]);
  return store;
}

export function useApprovalState(approval: PendingApproval) {
  const context = useContext(ApprovalStateContext);
  const [store] = useState(() => context ?? createApprovalStore());
  const key = keyFor(approval);
  const get = () => store.get(key);
  const state = useSyncExternalStore(store.subscribe, get);
  return { state, get, update: (fn: (current: ApprovalState) => ApprovalState) => store.update(key, fn) };
}
