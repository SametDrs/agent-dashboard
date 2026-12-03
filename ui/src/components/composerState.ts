import { createContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ControlledSession, CtlError, Provider } from '@shared/types';
import { onHandoffDone, request, type CtlRequest } from '../coreStore';
import { useT, type T } from '../i18n';
import { replyErrorText, runCommand, type Failure } from './ctlError';

interface SessionComposerState {
  draft?: string;
  failure?: Failure | null;
  pending?: boolean;
}

export function handoffError(t: T, error: CtlError, detail?: string): Failure {
  return {
    text: replyErrorText({ type: 'ctlReply', requestId: 0, ok: false, error, detail }, t),
    settings: error === 'cli-not-found',
  };
}

type Navigate = (targetId: string) => void;
type ComposerRequest = Extract<CtlRequest, { type: 'ctlSend' | 'ctlSet' | 'ctlEnd' | 'ctlInterrupt' | 'ctlRestart' }>;
type ActiveCommands = { count: number; restoreSend?: symbol };

interface ComposerStateOptions {
  connected?: boolean;
  snapshotEpoch?: number;
  controlled?: readonly ControlledSession[];
  captureNavigation?: (sourceId: string) => Navigate;
}

function saveSession(sessions: Map<string, SessionComposerState>, id: string, state: SessionComposerState) {
  if (state.draft || state.failure || state.pending) sessions.set(id, state);
  else sessions.delete(id);
}

// App owns this state so the source can receive its reply and completion while its chat is unmounted.
export function useComposerState({ connected = true, snapshotEpoch, controlled, captureNavigation }: ComposerStateOptions = {}) {
  const t = useT();
  const translator = useRef(t);
  const attempts = useRef(new Map<string, { stop: () => void }>());
  const commands = useRef(new Map<string, ActiveCommands>());
  const [sessions, setSessions] = useState(new Map<string, SessionComposerState>());
  const activeIds = useMemo(() => controlled && new Set(controlled
    .filter(session => session.endedAt === null && session.status !== 'ended')
    .map(session => session.id)), [controlled]);

  useLayoutEffect(() => { translator.current = t; }, [t]);

  useLayoutEffect(() => {
    const active = attempts.current;
    // Disconnects and new snapshots invalidate completions from the previous connection.
    setSessions(current => {
      let next: Map<string, SessionComposerState> | undefined;
      for (const [id, session] of current) {
        if (session.pending) saveSession(next ??= new Map(current), id, { ...session, pending: false });
      }
      return next ?? current;
    });
    return () => {
      active.forEach(attempt => attempt.stop());
      active.clear();
    };
  }, [connected, snapshotEpoch]);

  useLayoutEffect(() => {
    if (!activeIds) return;
    for (const [id, attempt] of attempts.current) {
      if (activeIds.has(id)) continue;
      attempt.stop();
      attempts.current.delete(id);
    }
    for (const id of commands.current.keys()) {
      if (!activeIds.has(id)) commands.current.delete(id);
    }
    setSessions(current => {
      let next: Map<string, SessionComposerState> | undefined;
      for (const id of current.keys()) {
        if (!activeIds.has(id)) (next ??= new Map(current)).delete(id);
      }
      return next ?? current;
    });
  }, [activeIds]);

  useLayoutEffect(() => {
    const active = commands.current;
    return () => active.clear();
  }, []);

  function update(id: string, patch: (current: SessionComposerState) => SessionComposerState) {
    if (activeIds && !activeIds.has(id)) return;
    setSessions(current => {
      const previous = current.get(id);
      const state = patch(previous ?? {});
      if (previous?.draft === state.draft && previous?.failure === state.failure && previous?.pending === state.pending) return current;
      if (!previous && !state.draft && !state.failure && !state.pending) return current;
      const next = new Map(current);
      saveSession(next, id, state);
      return next;
    });
  }

  function setDraft(id: string, draft: string | ((current: string) => string)) {
    const active = commands.current.get(id);
    if (active) active.restoreSend = undefined;
    update(id, current => ({ ...current, draft: typeof draft === 'string' ? draft : draft(current.draft ?? '') }));
  }

  function setFailure(id: string, failure: Failure | null) {
    update(id, current => ({ ...current, failure }));
  }

  async function command(message: ComposerRequest) {
    const { sessionId: id } = message;
    if (activeIds && !activeIds.has(id)) return;
    const active = commands.current.get(id) ?? { count: 0 };
    active.count++;
    commands.current.set(id, active);
    const send = message.type === 'ctlSend' ? { token: Symbol(), text: message.text } : undefined;
    if (send) {
      active.restoreSend = send.token;
      update(id, current => ({ ...current, draft: '', failure: null }));
    } else setFailure(id, null);

    const failure = await runCommand(() => request(message), (key, vars) => translator.current(key, vars));
    // A command from an earlier lifetime must not write into a resumed session.
    if (commands.current.get(id) !== active) return;
    const ownsDraft = send !== undefined && active.restoreSend === send.token;
    if (ownsDraft) active.restoreSend = undefined;
    if (--active.count === 0) commands.current.delete(id);
    if (failure) {
      // Restore an explicitly refused send only while it still owns the cleared draft.
      const restoreText = ownsDraft && !failure.rejected ? send.text : undefined;
      update(id, current => ({ ...current, draft: restoreText ?? current.draft, failure }));
    }
  }

  async function startHandoff(id: string, provider: Provider, submittedText?: string, onHandoff?: Navigate) {
    if (attempts.current.has(id) || (activeIds && !activeIds.has(id))) return;
    const navigate = captureNavigation ? captureNavigation(id) : onHandoff;
    const attempt = { stop: () => {} };
    attempts.current.set(id, attempt);
    update(id, current => ({ ...current, pending: true, failure: null }));

    function finish(failure: Failure | null) {
      attempt.stop();
      attempts.current.delete(id);
      update(id, current => ({ ...current, pending: false, failure: failure ?? current.failure }));
    }

    let acceptedId: number | undefined;
    const acceptance = runCommand(async () => {
      const reply = await request({ type: 'ctlHandoff', sessionId: id, provider });
      if (reply.ok && attempts.current.get(id) === attempt) {
        acceptedId = reply.requestId;
        if (submittedText !== undefined) setDraft(id, current => current === submittedText ? '' : current);
      }
      return reply;
    }, (key, vars) => translator.current(key, vars));

    attempt.stop = onHandoffDone(message => {
      if (message.sourceSessionId !== id) return;
      // Completion may arrive in the same batch as the reply.
      void acceptance.then(() => {
        if (attempts.current.get(id) !== attempt || acceptedId !== message.requestId) return;
        finish(message.error ? handoffError(translator.current, message.error, message.detail) : null);
        if (!message.error && message.targetSessionId) navigate?.(message.targetSessionId);
      });
    }) ?? (() => {});

    const failure = await acceptance;
    if (failure && attempts.current.get(id) === attempt) finish(failure);
  }

  return { connected, sessions, setDraft, setFailure, command, startHandoff, hasAttempt: (id: string) => attempts.current.has(id) };
}

export const ComposerStateContext = createContext<ReturnType<typeof useComposerState> | null>(null);
