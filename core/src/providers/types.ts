// Provider-neutral control interface. Phase 2 implements Claude (`claude/adapter.ts`); Codex and agy follow in phase 3.
import type { ApprovalAnswer, PermissionMode, Provider, ProviderCapabilities, Question } from '../../../shared/types'

export type { ApprovalAnswer, PermissionMode, Provider, ProviderCapabilities, Question }

export const PERMISSION_MODES: readonly PermissionMode[] = ['ask', 'acceptEdits', 'plan', 'bypass']

export const EDITED_FILE_LIMIT = 40

/** Keep only complete, printable paths. A truncated path would identify a different file. */
export function boundedEditedFiles(paths: Iterable<unknown>): string[] {
  const files = new Set<string>()
  for (const path of paths) {
    if (typeof path !== 'string' || path.length > 4096 || !path.trim() || /[\x00-\x1f\x7f]/u.test(path)) continue
    files.add(path)
    if (files.size === EDITED_FILE_LIMIT) break
  }
  return [...files]
}

export interface StartOptions {
  cwd: string
  model: string | null
  effort: string | null
  permissionMode: PermissionMode
  /**
   * Native id to create (`--session-id`, only with `capabilities.chooseSessionId`) or resume (`resume: true`).
   * null = a new session whose id the provider picks and reports in `init` (Codex, agy); never with `resume`.
   */
  sessionId: string | null
  resume: boolean
  /** Lease issued for a controlled parent process. Child launches omit it. */
  mcp?: { name: string; url: string; bearerToken: string }
  sessionInstructions?: string
  /** Exact tool names, only for providers that can enforce the whole list. */
  roleTools?: readonly string[]
  disableNativeSubagents?: boolean
}

export interface ApprovalAsk {
  /** Opaque approval id used to correlate dashboard responses. */
  id: string
  tool: string
  toolUseId: string | null
  kind: 'tool' | 'plan' | 'question'
  input: unknown
  canAllowSession: boolean
  /** Normalized questions of a `question` ask; the UI renders only these, not `input`. */
  questions?: Question[]
}

export type AdapterEvent =
  /**
   * Emitted when the session's (nativeId, model, models) state changes: first when the `initialize`
   * control response arrives (nativeId = StartOptions.sessionId, model = StartOptions.model), again when
   * `system/init` (after the first user message) reports a different session id (fork) or a different
   * resolved model. Consumers detect a fork by comparing `nativeId`, not by counting events.
   */
  | {
      type: 'init'; nativeId: string; model: string | null; models: { value: string; label: string }[]
      /** Claude has reported metadata before confirming the resumed conversation. */
      resumePending?: true
      /** Efforts of the current model when the CLI reports a per-model list (replaces the session's list). */
      efforts?: string[]
      /** Effective settings to persist when the CLI reports a correction. */
      appliedModel?: string | null
      effort?: string | null
    }
  | { type: 'delta'; text: string }
  | { type: 'assistant'; text: string }
  | { type: 'tool.call'; toolUseId: string; name: string; input: unknown }
  | { type: 'tool.result'; toolUseId: string; ok: boolean; text: string; editedFiles?: string[] }
  | { type: 'approval.request'; ask: ApprovalAsk }
  /** The CLI resolved or withdrew a pending approval itself: it can no longer be answered. Unknown ids are ignored. */
  | { type: 'approval.cancelled'; id: string }
  /** Context usage of the session as the CLI reports it. */
  | { type: 'usage'; totalTokens: number | null; contextWindow: number | null }
  /** `resumeFailed` closes the process. `warning` reports a logged provider error. */
  | { type: 'notice'; code: 'versionMismatch' | 'resumeFailed' | 'warning'; detail: string; cause?: 'resume' | 'startup' }
  /** Start boundary for a live hand-off prompt, emitted after any trailing output from the previous turn. */
  | { type: 'turn.start' }
  | { type: 'turn.end'; ok: boolean; interrupted: boolean; durationMs: number | null; costUsd: number | null; handoff?: true }
  /**
   * The permission mode the CLI reports, in wire order: every mode it reports on its own (an `allowSession`
   * answer whose suggestion is `setMode`, or leaving plan mode after an approved ExitPlanMode) and the mode a
   * successful `setPermissionMode` applied (emitted when its answer is read, before the promise settles and
   * before any later output). Consumers compare with what they hold.
   */
  | { type: 'mode'; permissionMode: PermissionMode }
  /** Emitted exactly once. After it every control promise is rejected and every pending approval is gone. */
  | { type: 'exit'; code: number | null; stderrTail: string }

/**
 * A live change that only a process restart can apply (e.g. agy bypass is a process flag). Thrown (as a
 * rejection) by `setModel`/`setPermissionMode`/`setEffort` before anything was sent; the session manager keeps
 * the new value, closes the process and resumes lazily (`busy` while a turn runs).
 */
export class NeedsRestartError extends Error {
  constructor(message = 'the change needs a process restart') {
    super(message)
    this.name = 'NeedsRestartError'
  }
}

/**
 * A live provider process.
 *
 * `setEffort` exists only when `capabilities.liveEffort`. Claude has none (probe 2026-11-30: `set_effort` is
 * unsupported and `apply_flag_settings {effortLevel}` has an unverified effect): the session manager changes
 * its effort by closing the session and lazily resuming it with a new `--effort`.
 */
export interface ProviderSession {
  /** True when a live setter's restart decision is always known synchronously, before it returns a promise. */
  readonly synchronousRestartCheck?: boolean
  /** The adapter can attribute capture events to their prompt and interrupt it through its terminal event. */
  readonly handoffCapture?: 'ask' | 'any'
  /**
   * Sends a user message. false = not written: the process exited (its `exit` event may still be pending,
   * e.g. while a grandchild holds the pipes) or stdin is closed.
   */
  send(text: string, options?: { handoff?: true }): boolean
  /** false = unknown id, already answered, invalid answer, or the process is gone. Writes at most one response per id. */
  respond(approvalId: string, answer: ApprovalAnswer): boolean
  interrupt(): Promise<void>
  setModel(model: string): Promise<void>
  /** On success the applied mode is also emitted as a `mode` event (see AdapterEvent 'mode'). */
  setPermissionMode(mode: PermissionMode): Promise<void>
  /** Present only when `capabilities.liveEffort`. */
  setEffort?(effort: string): Promise<void>
  /** Ends stdin, kills after 3 s; resolves after `exit` (forced if the kill fails or never yields an exit). Idempotent. */
  close(): Promise<void>
}

export interface ProviderAdapter {
  readonly provider: Provider
  /** Claude: ['low','medium','high','xhigh','max'] */
  readonly efforts: readonly string[]
  readonly capabilities: ProviderCapabilities
  /** Throws synchronously on invalid options; spawn failures arrive as an `exit` event. */
  start(opts: StartOptions, onEvent: (e: AdapterEvent) => void): ProviderSession
}
