import { z } from 'zod';

export const layoutIdSchema = z.string().min(1).max(128).refine(value => !/[\s\0]/u.test(value));
export const layoutNameSchema = z.string().refine(value => !/[\p{Cc}\p{Cs}]/u.test(value))
  .transform(value => value.trim())
  .refine(value => value.length > 0 && [...value].length <= 64);

const dockShape = z.record(z.string(), z.unknown());
// Preserve every dock key while using the record schema to check its shape.
const dockSchema = z.custom<Record<string, unknown>>(value => dockShape.safeParse(value).success);
export const layoutDocSchema = z.object({ v: z.literal(1), dock: dockSchema });
export const currentLayoutSchema = z.union([
  z.strictObject({ template: z.enum(['mixed', 'office', 'simple']) }),
  z.strictObject({ layoutId: layoutIdSchema.optional(), doc: layoutDocSchema }),
]);
