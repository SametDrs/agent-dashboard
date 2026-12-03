import { createContext, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ControlledSession, CtlError, ExternalLiveness, Provider, ProviderInfo } from '@shared/types';
import { onHandoffDone, request, type CtlReply, type CtlRequest } from '../coreStore';
import { useT, type MessageKey, type T } from '../i18n';
import { replyErrorText, requestErrorText, runCommand, type Failure } from './ctlError';

interface SessionComposerState {
  draft?: string;
  failure?: Failure | null;
  pending?: PendingAction;
  external?: boolean;
}

export function handoffError(t: T, error: CtlError, detail?: string): Failure {
  return {
    text: replyErrorText({ type: 'ctlReply', requestId: 0, ok: false, error, detail }, t),
    settings: error === 'cli-not-found',
  };
}

type Navigate = (targetId: string) => void;
type ComposerRequest = Extract<CtlRequest, { type: 'ctlSend' | 'ctlSet' | 'ctlEnd' | 'ctlInterrupt' | 'ctlRestart' }>;
type ResumeCommand = Extract<ComposerRequest, { type: 'ctlSend' | 'ctlRestart' }>;
type HandoffRequest = Extract<CtlRequest, { type: 'ctlHandoff' | 'ctlExternalHandoff' }>;
type PendingAction = { kind: 'resume' } | { kind: 'handoff'; provider: Provider };
type ReportFailure = (failure: Failure) => void;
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
  const attempts = useRef(new Map<string, { stop: () => void; external: boolean; action: PendingAction }>());
  const commands = useRef(new Map<string, ActiveCommands>());
  const [sessions, setSessions] = useState(new Map<string, SessionComposerState>());
  const [resumeConfirmation, setResumeConfirmation] = useState<{ command: ResumeCommand; failure: Failure } | null>(null);
  const activeIds = useMemo(() => controlled && new Set(controlled
    .filter(session => session.endedAt === null && session.status !== 'ended')
    .map(session => session.id)), [controlled]);

  useLayoutEffect(() => { translator.current = t; }, [t]);

  useLayoutEffect(() => {
    const active = attempts.current;
    // Disconnects and new snapshots invalidate completions from the previous connection.
    setResumeConfirmation(null);
    setSessions(current => {
      let next: Map<string, SessionComposerState> | undefined;
      for (const [id, session] of current) {
        if (session.pending) saveSession(next ??= new Map(current), id, { ...session, pending: undefined });
      }
      return next ?? current;
    });
    return () => {
      active.forEach(attempt => attempt.stop());
      active.clear();
    };
  }, [connected, snapshotEpoch]);

  useLayoutEffect(() => {
    for (const [id, attempt] of attempts.current) {
      // Keep an external request locked if the user switches surfaces or changes the history query.
      if (attempt.external || !activeIds || activeIds.has(id)) continue;
      attempt.stop();
      attempts.current.delete(id);
    }
    for (const id of commands.current.keys()) {
      if (activeIds && !activeIds.has(id)) commands.current.delete(id);
    }
    setSessions(current => {
      let next: Map<string, SessionComposerState> | undefined;
      for (const [id, session] of current) {
        const keep = session.external ? session.pending : !activeIds || activeIds.has(id);
        if (!keep) (next ??= new Map(current)).delete(id);
      }
      return next ?? current;
    });
  }, [activeIds, connected, snapshotEpoch]);

  useLayoutEffect(() => {
    const active = commands.current;
    return () => active.clear();
  }, []);

  function update(id: string, patch: (current: SessionComposerState) => SessionComposerState, external = false) {
    if (!external && activeIds && !activeIds.has(id)) return;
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

    const resume = message.type === 'ctlSend' || message.type === 'ctlRestart' ? message : null;
    let confirmationRequired = false;
    const failure = await runCommand(async () => {
      const reply = await request(message);
      confirmationRequired = !reply.ok && reply.error === 'confirm-required';
      return reply;
    }, (key, vars) => translator.current(key, vars));
    // A command from an earlier lifetime must not write into a resumed session.
    if (commands.current.get(id) !== active) return;
    const ownsDraft = send !== undefined && active.restoreSend === send.token;
    if (ownsDraft) active.restoreSend = undefined;
    if (--active.count === 0) commands.current.delete(id);
    if (failure) {
      // Restore an explicitly refused send only while it still owns the cleared draft.
      const restoreText = ownsDraft && !failure.rejected ? send.text : undefined;
      const canConfirm = resume && !resume.confirm && confirmationRequired && (!send || ownsDraft);
      update(id, current => ({ ...current, draft: restoreText ?? current.draft, failure: canConfirm ? null : failure }));
      if (canConfirm) setResumeConfirmation({ command: resume, failure });
    }
  }

  const cancelResume = useCallback(() => setResumeConfirmation(null), []);

  function dismissResume() {
    if (connected && resumeConfirmation) setFailure(resumeConfirmation.command.sessionId, resumeConfirmation.failure);
    cancelResume();
  }

  function confirmResume() {
    cancelResume();
    if (resumeConfirmation) void command({ ...resumeConfirmation.command, confirm: true });
  }

  function beginAttempt(id: string, action: PendingAction, external: boolean, reportFailure?: ReportFailure) {
    if (!connected || attempts.current.has(id) || (!external && activeIds && !activeIds.has(id))) return;
    const attempt = { stop: () => {}, external, action };
    attempts.current.set(id, attempt);
    update(id, current => ({ ...current, external, pending: action, failure: null }), external);

    const current = () => attempts.current.get(id) === attempt;
    const finish = (failure: Failure | null) => {
      attempt.stop();
      attempts.current.delete(id);
      update(id, state => ({ ...state, pending: undefined, failure: external ? null : failure ?? state.failure }), external);
      if (failure) reportFailure?.(failure);
    };
    return { attempt, current, finish };
  }

  async function handoff(message: HandoffRequest, navigate?: Navigate, submittedText?: string, reportFailure?: ReportFailure) {
    const external = message.type === 'ctlExternalHandoff';
    const id = external ? message.targetId : message.sessionId;
    const pending = beginAttempt(id, { kind: 'handoff', provider: message.provider }, external, reportFailure);
    if (!pending) return;
    const { attempt, current, finish } = pending;

    let acceptedId: number | undefined;
    const acceptance = runCommand(async () => {
      const reply = await request(message);
      if (reply.ok && current()) {
        acceptedId = reply.requestId;
        if (submittedText !== undefined) setDraft(id, current => current === submittedText ? '' : current);
      }
      return reply;
    }, (key, vars) => translator.current(key, vars));

    attempt.stop = onHandoffDone(message => {
      if (message.sourceSessionId !== id) return;
      // Completion may arrive in the same batch as the reply.
      void acceptance.then(() => {
        if (!current() || acceptedId !== message.requestId) return;
        finish(message.error ? handoffError(translator.current, message.error, message.detail) : null);
        if (!message.error && message.targetSessionId) navigate?.(message.targetSessionId);
      });
    }) ?? (() => {});

    const failure = await acceptance;
    if (failure && current()) finish(failure);
  }

  function startHandoff(id: string, provider: Provider, submittedText?: string, onHandoff?: Navigate) {
    return handoff({ type: 'ctlHandoff', sessionId: id, provider }, captureNavigation ? captureNavigation(id) : onHandoff, submittedText);
  }

  function startExternalHandoff(id: string, provider: Provider, navigate: Navigate, reportFailure: ReportFailure) {
    return handoff({ type: 'ctlExternalHandoff', targetId: id, provider }, navigate, undefined, reportFailure);
  }

  async function resumeExternal(id: string, confirmed: boolean, onReply: (reply: CtlReply) => void, reportFailure: ReportFailure) {
    const pending = beginAttempt(id, { kind: 'resume' }, true, reportFailure);
    if (!pending) return;
    let reply: CtlReply;
    try {
      reply = await request({ type: 'ctlExternalResume', targetId: id, ...(confirmed && { confirm: true }) });
    } catch (error) {
      if (pending.current()) {
        pending.finish({ text: requestErrorText(error, translator.current), settings: false, rejected: true });
      }
      return;
    }
    if (!pending.current()) return;
    if ((reply.ok && reply.sessionId) || (!confirmed && reply.error === 'confirm-required')) {
      pending.finish(null);
      onReply(reply);
    } else {
      pending.finish({ text: replyErrorText(reply, translator.current), settings: reply.error === 'cli-not-found' });
    }
  }

  return {
    connected, sessions, setDraft, setFailure, command, startHandoff, startExternalHandoff, resumeExternal,
    resumeConfirmation, cancelResume, dismissResume, confirmResume,
    hasAttempt: (id: string) => attempts.current.has(id),
    hasExternalResume: () => [...attempts.current.values()].some(attempt => attempt.external && attempt.action.kind === 'resume'),
  };
}

export const ComposerStateContext = createContext<ReturnType<typeof useComposerState> | null>(null);

export interface ExternalSource {
  id: string;
  provider: Provider;
  liveness: ExternalLiveness;
  cwd?: string;
  canResume?: boolean;
}

export interface ExternalActions {
  liveness: ExternalLiveness;
  canResume: boolean;
  providers: ProviderInfo[];
  busy: boolean;
  onResume: () => void;
  onHandoff: (provider: Provider) => void;
  onSettings: () => void;
  resumeReason?: MessageKey;
  handoffReason?: MessageKey;
  pending?: PendingAction;
  failure?: Failure | null;
}

function resumeReason(source: ExternalSource, providers: ProviderInfo[]): MessageKey | undefined {
  if (source.liveness === 'live') return 'external.live';
  const provider = providers.find(info => info.provider === source.provider);
  if (!provider?.available) return 'external.providerUnavailable';
  if (!provider.capabilities.permissionModes.includes('ask')) return 'external.askUnavailable';
  if (source.cwd?.trim() === '') return 'external.folderUnavailable';
  if (source.provider === 'claude' && (!source.id.startsWith('claude:') ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(source.id.slice('claude:'.length)))) {
    return 'external.invalidClaudeId';
  }
  if (source.canResume === false) return 'history.resumeUnavailable';
}

interface ExternalNavigation {
  visibleSources: ReadonlyMap<string, ExternalSource>;
  links: ReadonlyMap<string, string>;
  view: object;
  snapshotEpoch: number;
  providers: ProviderInfo[];
  select: (id: string, resumed: boolean) => void;
  openSettings: () => void;
}

export function useExternalActions(composer: ReturnType<typeof useComposerState>, navigation: ExternalNavigation) {
  const latest = useRef<ExternalNavigation | null>(null);
  const confirmation = useRef<{ start: () => void; valid: () => boolean } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [failure, setFailure] = useState<{ id: string; value: Failure } | null>(null);
  const { connected, hasAttempt, hasExternalResume, resumeExternal, startExternalHandoff } = composer;
  const resuming = [...composer.sessions.values()].some(session => session.external && session.pending?.kind === 'resume');

  const cancel = useCallback(() => {
    confirmation.current = null;
    setConfirming(false);
  }, []);

  const leave = useCallback(() => {
    latest.current = null;
    setFailure(null);
  }, []);

  useLayoutEffect(() => { setFailure(null); }, [connected, navigation.view, navigation.snapshotEpoch]);
  useLayoutEffect(() => {
    latest.current = connected ? navigation : null;
    if (confirmation.current && !confirmation.current.valid()) cancel();
  });
  useLayoutEffect(() => () => {
    latest.current = null;
    confirmation.current = null;
  }, []);

  function actionsFor(source: ExternalSource, providers: ProviderInfo[]): Omit<ExternalActions, 'providers'> {
    const { id, liveness } = source;
    const state = composer.sessions.get(id);
    const reason = connected ? resumeReason(source, providers) : 'ctl.error.disconnected';
    function current() {
      const context = latest.current;
      if (context?.view === navigation.view && context.snapshotEpoch === navigation.snapshotEpoch) return context;
    }
    function canResume() {
      const context = current();
      const target = context?.visibleSources.get(id);
      return Boolean(context && target && !context.links.has(id) && !resumeReason(target, context.providers) &&
        !hasAttempt(id) && !hasExternalResume());
    }
    function reportFailure(value: Failure) {
      const context = current();
      if (context?.visibleSources.has(id) && !context.links.has(id)) setFailure({ id, value });
    }
    function start(confirmed: boolean) {
      if (!canResume()) return;
      setFailure(null);
      void resumeExternal(id, confirmed, reply => {
        const context = current();
        if (!context?.visibleSources.has(id)) return;
        if (reply.ok && reply.sessionId) {
          const linked = context.links.get(id);
          if (!linked || linked === reply.sessionId) context.select(reply.sessionId, true);
        } else if (reply.error === 'confirm-required') openConfirmation();
      }, reportFailure);
    }
    function openConfirmation() {
      if (!canResume()) return;
      setFailure(null);
      confirmation.current = { start: () => start(true), valid: canResume };
      setConfirming(true);
    }
    return {
      liveness, canResume: !reason, busy: resuming || Boolean(state?.pending),
      pending: state?.pending, onSettings: navigation.openSettings,
      failure: failure?.id === id ? failure.value : null, resumeReason: reason,
      handoffReason: !connected ? 'ctl.error.disconnected' : source.cwd?.trim() === '' ? 'external.folderUnavailable' : undefined,
      onResume() {
        if (confirmation.current || !canResume()) return;
        if (current()?.visibleSources.get(id)?.liveness === 'uncertain') openConfirmation();
        else start(false);
      },
      onHandoff(provider) {
        const context = current();
        const target = context?.visibleSources.get(id);
        const info = context?.providers.find(item => item.provider === provider);
        if (confirmation.current || hasAttempt(id) || hasExternalResume() || !target || target.cwd?.trim() === '' || context?.links.has(id) ||
            !info?.available || !info.capabilities.permissionModes.includes('ask')) return;
        setFailure(null);
        void startExternalHandoff(id, provider, targetId => {
          const view = current();
          if (view?.visibleSources.has(id) && !view.links.has(id)) view.select(targetId, false);
        }, reportFailure);
      },
    };
  }

  return { actionsFor, confirming, resuming, hasExternalResume, leave, cancel, confirm() {
    const pending = confirmation.current;
    if (!pending) return;
    cancel();
    pending.start();
  } };
}
