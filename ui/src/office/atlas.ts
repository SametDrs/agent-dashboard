const charFrames = [
  'idle', 'walkDown0', 'walkDown1', 'walkUp0', 'walkUp1', 'walkSide0', 'walkSide1', 'type0', 'type1',
] as const;

const spriteKeys = [
  'floor', 'wall', 'window', 'rug', 'desk', 'chair', 'monitorOn', 'monitorOff', 'plant',
  'sofa', 'table', 'door', 'bubble', 'markError',
] as const;

const characterKeys = ['p-claude', 'p-codex', 'p-agy', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6'];

export type CharFrame = (typeof charFrames)[number];

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface AtlasDef {
  version: 1;
  tile: 16;
  sprites: Record<string, Rect>;
  characters: Record<string, Record<CharFrame, Rect>>;
}

type ImageSize = { width: number; height: number };

function readRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Expected an object at ${path}`);
  }
  return value as Record<string, unknown>;
}

function requireKeys(record: Record<string, unknown>, path: string, keys: readonly string[]): void {
  for (const key of keys) {
    if (!Object.hasOwn(record, key)) throw new Error(`Missing atlas entry ${path}.${key}`);
  }
}

function integerAtLeast(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
}

function readRect(value: unknown, path: string, imageSize?: ImageSize): Rect {
  const { x, y, w, h } = readRecord(value, path);
  if (!integerAtLeast(x, 0) || !integerAtLeast(y, 0) || !integerAtLeast(w, 1) || !integerAtLeast(h, 1)) {
    throw new Error(`Invalid atlas rectangle at ${path}`);
  }
  if (imageSize && (x + w > imageSize.width || y + h > imageSize.height)) {
    throw new Error(`Atlas rectangle exceeds image bounds at ${path}`);
  }
  return { x, y, w, h };
}

export function parseAtlas(json: unknown, imageSize?: ImageSize): AtlasDef {
  const { version, tile, sprites, characters } = readRecord(json, 'atlas');
  if (version !== 1 || tile !== 16) throw new Error('Expected office atlas version 1 with 16 px tiles');
  if (imageSize && (!integerAtLeast(imageSize.width, 1) || !integerAtLeast(imageSize.height, 1))) {
    throw new Error('Invalid office atlas image dimensions');
  }

  const spriteDefs = readRecord(sprites, 'sprites');
  requireKeys(spriteDefs, 'sprites', spriteKeys);
  const characterDefs = readRecord(characters, 'characters');
  requireKeys(characterDefs, 'characters', characterKeys);

  return {
    version,
    tile,
    sprites: Object.fromEntries(Object.entries(spriteDefs).map(([key, value]) => [
      key, readRect(value, `sprites.${key}`, imageSize),
    ])),
    characters: Object.fromEntries(Object.entries(characterDefs).map(([key, value]) => {
      const path = `characters.${key}`;
      const frames = readRecord(value, path);
      requireKeys(frames, path, charFrames);
      if (imageSize) {
        for (const [frame, value] of Object.entries(frames)) {
          if (!charFrames.some(required => required === frame)) readRect(value, `${path}.${frame}`, imageSize);
        }
      }
      const rects = charFrames.map(frame => {
        const rect = readRect(frames[frame], `${path}.${frame}`, imageSize);
        if (rect.w !== 16 || rect.h !== 32) throw new Error(`Expected a 16×32 frame at ${path}.${frame}`);
        return [frame, rect] as const;
      });
      return [key, Object.fromEntries(rects) as Record<CharFrame, Rect>];
    })),
  };
}
