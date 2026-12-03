import { z } from 'zod';

export const noNul = (value: string) => !value.includes('\0');
export const providerSchema = z.enum(['claude', 'codex', 'agy']);
export const permissionModeSchema = z.enum(['ask', 'acceptEdits', 'plan', 'bypass']);
/** No leading whitespace or `-` (never mistaken for a CLI flag), no NUL. */
export const modelSchema = z.string().min(1).max(256).refine(value => noNul(value) && !/^[\s-]/.test(value));
export const effortSchema = z.string().min(1).max(32).refine(value => noNul(value) && value === value.trim());
export const allowedToolsSchema = z.array(z.string().min(1).max(80).refine(noNul)).max(32);

export const roleInputSchema = z.object({
  name: z.string().max(256).trim().min(1).max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/i),
  provider: providerSchema,
  model: modelSchema.nullable(),
  effort: effortSchema.nullable(),
  instructions: z.string().max(8000).refine(noNul),
  allowedTools: allowedToolsSchema.nullable(),
  permissionMode: permissionModeSchema,
  workingFolder: z.enum(['shared', 'worktree']),
  appearanceId: z.string().min(1).max(64).refine(noNul).nullable(),
});
