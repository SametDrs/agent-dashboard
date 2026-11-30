// Provider-neutral control interface. Phase 2 implements Claude (`claude/adapter.ts`); Codex and agy follow in phase 3.
import type { ApprovalAnswer, PermissionMode, Provider } from '../../../shared/types'

export type { ApprovalAnswer, PermissionMode, Provider }

export const PERMISSION_MODES: readonly PermissionMode[] = ['ask', 'acceptEdits', 'plan', 'bypass']

export interface StartOptions {
  cwd: string
  model: string | null
  effort: string | null
  permissionMode: PermissionMode
  /** Native id to create (`--session-id`) or resume (`--resume`). */
  sessionId: string
  resume: boolean
}

export interface ApprovalAsk {
  /** The CLI's control request_id. */
  id: string
  tool: string
  toolUseId: string | null
  kind: 'tool' | 'plan' | 'question'
  input: unknown
  canAllowSession: boolean
}

export type AdapterEvent =
  /**
   * Emitted when the session's (nativeId, model, models) state changes: first when the `initialize`
   * control response arrives (nativeId = StartOptions.sessionId, model = StartOptions.model), again when
   * `system/init` (after the first user message) reports a different session id (fork) or a different
   * resolved model. Consumers detect a fork by comparing `nativeId`, not by counting events.
   */
  | { type: 'init'; nativeId: string; model: string | null; models: { value: string; label: string }[] }
  | { type: 'delta'; text: string }
  | { type: 'assistant'; text: string }
  | { type: 'tool.call'; toolUseId: string; name: string; input: unknown }
  | { type: 'tool.result'; toolUseId: string; ok: boolean; text: string }
  | { type: 'approval.request'; ask: ApprovalAsk }
  | { type: 'turn.end'; ok: boolean; interrupted: boolean; durationMs: number | null; costUsd: number | null }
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
 * A live provider process.
 *
 * There is deliberately no `setEffort`: Claude has no working effort control request (probe 2026-11-30,
 * `set_effort` is unsupported and `apply_flag_settings {effortLevel}` has an unverified effect). The
 * session manager changes effort by closing the session and lazily resuming it with a new `--effort`.
 */
export interface ProviderSession {
  /**
   * Sends a user message. false = not written: the process exited (its `exit` event may still be pending,
   * e.g. while a grandchild holds the pipes) or stdin is closed.
   */
  send(text: string): boolean
  /** false = unknown id, already answered, invalid answer, or the process is gone. Writes at most one response per id. */
  respond(approvalId: string, answer: ApprovalAnswer): boolean
  interrupt(): Promise<void>
  setModel(model: string): Promise<void>
  /** On success the applied mode is also emitted as a `mode` event (see AdapterEvent 'mode'). */
  setPermissionMode(mode: PermissionMode): Promise<void>
  /** Ends stdin, kills after 3 s; resolves after `exit` (forced if the kill fails or never yields an exit). Idempotent. */
  close(): Promise<void>
}

export interface ProviderAdapter {
  readonly provider: Provider
  /** Claude: ['low','medium','high','xhigh','max'] */
  readonly efforts: readonly string[]
  /** Throws synchronously on invalid options; spawn failures arrive as an `exit` event. */
  start(opts: StartOptions, onEvent: (e: AdapterEvent) => void): ProviderSession
}
