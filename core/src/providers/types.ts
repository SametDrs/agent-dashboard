// Provider-neutral control interface. Phase 2 implements Claude (`claude/adapter.ts`); Codex and agy follow in phase 3.
import type { Provider } from '../../../shared/types'

export type { Provider }

export type PermissionMode = 'ask' | 'acceptEdits' | 'plan' | 'bypass'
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

export type ApprovalAnswer =
  | { decision: 'allow' | 'allowSession' | 'deny'; message?: string }
  | { decision: 'answer'; answers: Record<string, string> } // AskUserQuestion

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
  /** Sends a user message. A no-op after the process exited (the `exit` event already reported it). */
  send(text: string): void
  /** false = unknown id, already answered, invalid answer, or the process is gone. Writes at most one response per id. */
  respond(approvalId: string, answer: ApprovalAnswer): boolean
  interrupt(): Promise<void>
  setModel(model: string): Promise<void>
  setPermissionMode(mode: PermissionMode): Promise<void>
  /** Ends stdin, kills after 3 s; resolves after `exit`. Idempotent. */
  close(): Promise<void>
}

export interface ProviderAdapter {
  readonly provider: Provider
  /** Claude: ['low','medium','high','xhigh','max'] */
  readonly efforts: readonly string[]
  /** Throws synchronously on invalid options; spawn failures arrive as an `exit` event. */
  start(opts: StartOptions, onEvent: (e: AdapterEvent) => void): ProviderSession
}
