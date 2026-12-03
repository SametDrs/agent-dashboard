import { z } from 'zod';
import type { Role, SpawnApprovalMode, SpawnApprovalReason } from '../../../shared/types';
import { noNul, roleInputSchema } from '../roles/schema';

export const SPAWN_APPROVAL_MS = 120_000;
export const spawnRoleName = roleInputSchema.shape.name;
export const spawnTask = z.string().min(1).max(16_000).refine(value => noNul(value) && value.trim() !== '');

const PREMIUM_MODEL = /(?:^|[-_.:/\s])(?:opus|neon)(?=$|[-_.:/\s])/i;
const PREMIUM_EFFORT = /^(?:xhigh|max|ultra)$/i;
const EFFORT_SUFFIX = /(?:^|[-_.:/\s])(low|medium|high|xhigh|max|ultra)$/i;

export function requiresThresholdApproval(model: string | null, effort: string | null): boolean {
  if (!model) return true;
  const suffix = EFFORT_SUFFIX.exec(model.trim())?.[1];
  return PREMIUM_MODEL.test(model) || [effort, suffix].some(value => !!value && PREMIUM_EFFORT.test(value))
    || (effort === null && suffix === undefined);
}

export function spawnApprovalReasons(
  role: Role, mode: SpawnApprovalMode, requiresBypassConfirmation: boolean, aboveCapacity: boolean,
): SpawnApprovalReason[] {
  const reasons: SpawnApprovalReason[] = [];
  if (mode === 'always' || requiresBypassConfirmation) reasons.push('always');
  if (mode === 'threshold' && requiresThresholdApproval(role.model, role.effort)) reasons.push('threshold');
  if (aboveCapacity) reasons.push('capacity');
  return reasons;
}
