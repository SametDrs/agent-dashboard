import type { CtlError, ExternalSessionCtlError, ExternalSessionReplyMsg, Provider } from '@shared/types';
import type { T } from '../i18n';
import { providerName } from './SessionGrid';

const known: Record<CtlError | ExternalSessionCtlError, true> = {
  'cli-not-found': true, 'invalid-cwd': true, 'invalid-input': true, 'unknown-session': true,
  'unknown-workspace': true, 'unknown-role': true, 'role-name-taken': true,
  ended: true, 'spawn-failed': true, busy: true, unsupported: true, 'confirm-required': true, 'session-owned-by-run': true,
};

function isProvider(value: string | undefined): value is Provider {
  return value === 'claude' || value === 'codex' || value === 'agy';
}

/** Text for a failed ctlReply. Core's `detail` is appended as plain text when present. */
export function replyErrorText(reply: ExternalSessionReplyMsg, t: T) {
  if (reply.spawnError === 'provider-disabled' || reply.spawnError === 'depth-limit' ||
      reply.spawnError === 'unsupported-role-policy' || reply.spawnError === 'worktree-unavailable') {
    return t(`role.spawnError.${reply.spawnError}`);
  }
  if (reply.error === 'busy' && reply.detail === 'running-elsewhere') return t('external.live');
  if (reply.error === 'cli-not-found' && isProvider(reply.detail)) {
    return t('ctl.error.cli-not-found-provider', { provider: providerName[reply.detail] });
  }
  const label = reply.error && known[reply.error] ? t(`ctl.error.${reply.error}`) : t('ctl.error.unknown');
  return reply.detail ? `${label} (${reply.detail})` : label;
}

/** The store rejects with `timeout` or `disconnected`. */
export function requestErrorKey(error: unknown) {
  return error instanceof Error && error.message === 'disconnected' ? 'ctl.error.disconnected' : 'ctl.error.timeout';
}

export function requestErrorText(error: unknown, t: T) {
  return t(requestErrorKey(error));
}

/** `rejected`: no reply arrived (timeout or disconnect), so the command may still have been applied. */
export interface Failure { text: string; settings: boolean; rejected?: boolean }

/** Runs a session command and returns what to show when it failed, or null when it succeeded. */
export async function runCommand(run: () => Promise<ExternalSessionReplyMsg>, t: T): Promise<Failure | null> {
  try {
    const reply = await run();
    return reply.ok ? null : { text: replyErrorText(reply, t), settings: reply.error === 'cli-not-found' };
  } catch (error) {
    return { text: requestErrorText(error, t), settings: false, rejected: true };
  }
}
