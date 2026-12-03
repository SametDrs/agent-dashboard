import { z } from 'zod';
import type { Role, SpawnApprovalMode, SpawnApprovalReason } from '../../../shared/types';
import { noNul, roleInputSchema } from '../roles/schema';

export const SPAWN_APPROVAL_MS = 120_000;
export const spawnRoleName = roleInputSchema.shape.name;
export const spawnTask = z.string().min(1).max(16_000).refine(value => noNul(value) && value.trim() !== '');

const PREMIUM_MODEL = /(?:^|[-_.:/\s])(?:opus(?:plan)?|neon)(?=$|[-_.:/\s\d\[])/i;
const DEFAULT_MODEL = /^(?:(?:provider|claude|codex|agy)[-_.:/\s]+)?default(?=$|[-_.:/\s\[])/i;
const STANDARD_EFFORT = /^(?:low|medium|high)$/i;
const PREMIUM_EFFORT = /^(?:xhigh|max|ultra)$/i;
const EFFORT_SUFFIX = /(?:^|[-_.:/\s])(low|medium|high|xhigh|max|ultra)$/i;

export function requiresThresholdApproval(model: string | null, effort: string | null): boolean {
  const name = model?.trim();
  if (!name || DEFAULT_MODEL.test(name) || PREMIUM_MODEL.test(name)) return true;
  const suffix = EFFORT_SUFFIX.exec(name)?.[1] ?? '';
  return PREMIUM_EFFORT.test(suffix) || !STANDARD_EFFORT.test(effort ?? suffix);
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
