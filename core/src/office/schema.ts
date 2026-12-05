import { z } from 'zod';

// Core validates structure and limits only. It knows nothing about sprites; the renderer owns what kinds and paints mean.
const maxTiles = 64 * 48;
const ident = z.string().min(1).max(64).regex(/^[A-Za-z0-9:_.-]+$/u);
const deskUse = z.string().regex(/^(spare|main:(claude|codex|agy)|role:[^\s\u0000]{1,128})$/u);
const appearanceKey = z.string().regex(/^(main:(claude|codex|agy)|role:[^\s\u0000]{1,128})$/u);

const furnitureSchema = z.strictObject({
  id: ident,
  kind: ident,
  x: z.number().int().min(0),
  y: z.number().int().min(0),
  rot: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
  use: deskUse.optional(),
});

export const officeLayoutSchema = z.strictObject({
  v: z.literal(1),
  cols: z.number().int().min(16).max(64),
  rows: z.number().int().min(12).max(48),
  tiles: z.string().max(maxTiles).regex(/^[fw]+$/u),
  palette: z.array(ident).min(1).max(32),
  paint: z.array(z.number().int().min(0)).max(maxTiles),
  furniture: z.array(furnitureSchema).max(400),
  // Count the entries before any key or value is parsed.
  appearances: z.record(z.string(), z.unknown())
    .refine(record => Object.keys(record).length <= 200, 'at most 200 appearances')
    .pipe(z.record(appearanceKey, ident)),
}).superRefine((layout, ctx) => {
  const count = layout.cols * layout.rows;
  if (layout.tiles.length !== count) ctx.addIssue({ code: 'custom', path: ['tiles'], message: 'tiles length must be cols * rows' });
  if (layout.paint.length !== count) ctx.addIssue({ code: 'custom', path: ['paint'], message: 'paint length must be cols * rows' });
  if (layout.paint.some(index => index >= layout.palette.length)) {
    ctx.addIssue({ code: 'custom', path: ['paint'], message: 'paint index outside the palette' });
  }
  const ids = new Set<string>();
  layout.furniture.forEach((item, index) => {
    if (ids.has(item.id)) ctx.addIssue({ code: 'custom', path: ['furniture', index, 'id'], message: 'duplicate furniture id' });
    ids.add(item.id);
    if (item.x >= layout.cols || item.y >= layout.rows) {
      ctx.addIssue({ code: 'custom', path: ['furniture', index], message: 'furniture outside the grid' });
    }
  });
});
