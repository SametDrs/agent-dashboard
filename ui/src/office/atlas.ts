const charFrames = [
  'idle', 'walkDown0', 'walkDown1', 'walkUp0', 'walkUp1', 'walkSide0', 'walkSide1', 'type0', 'type1',
  'typeDown0', 'typeDown1', 'typeSide0', 'typeSide1',
] as const;

const rotations = [0, 90, 180, 270] as const;

const spriteKeys = ['bubble', 'markError', 'monitorOn', 'monitorOff'] as const;

const characterKeys = ['p-claude', 'p-codex', 'p-agy', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6'];

export type CharFrame = (typeof charFrames)[number];
export type Rotation = (typeof rotations)[number];

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface FurnitureDef {
  names: { en: string; tr?: string };
  /** Footprint at rot 0, in tiles. */
  w: number;
  h: number;
  /** Rot 0 is required; a missing rotation cannot be chosen. */
  sprites: Partial<Record<Rotation, string>>;
  /** Rot-0 relative tiles that block walking. */
  solid: 'all' | [number, number][];
  /** Rot-0 relative tile; makes the item a desk. */
  seat?: [number, number];
  area?: 'lounge';
  /** Must sit on wall tiles. */
  mount?: 'wall';
  door?: true;
  layer: 'floor' | 'object';
}

export interface PaintDef {
  kind: 'floor' | 'wall';
  sprite: string;
  names: { en: string; tr?: string };
}

export interface FurnitureCatalog {
  furniture: Record<string, FurnitureDef>;
  paints: Record<string, PaintDef>;
}

export interface AtlasDef extends FurnitureCatalog {
  version: 2;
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

function readRect(value: unknown, path: string, imageSize: ImageSize): Rect {
  const { x, y, w, h } = readRecord(value, path);
  if (!integerAtLeast(x, 0) || !integerAtLeast(y, 0) || !integerAtLeast(w, 1) || !integerAtLeast(h, 1)) {
    throw new Error(`Invalid atlas rectangle at ${path}`);
  }
  if (x + w > imageSize.width || y + h > imageSize.height) {
    throw new Error(`Atlas rectangle exceeds image bounds at ${path}`);
  }
  return { x, y, w, h };
}

function readNames(value: unknown, path: string): { en: string; tr?: string } {
  const { en, tr } = readRecord(value, path);
  if (typeof en !== 'string' || en.trim() === '') throw new Error(`Expected a name at ${path}.en`);
  if (tr !== undefined && typeof tr !== 'string') throw new Error(`Expected a string at ${path}.tr`);
  return tr === undefined ? { en } : { en, tr };
}

function readSpriteKey(value: unknown, path: string, sprites: Record<string, unknown>): string {
  if (typeof value !== 'string' || !Object.hasOwn(sprites, value)) {
    throw new Error(`Unknown sprite at ${path}: ${JSON.stringify(value)}`);
  }
  return value;
}

function readTile(value: unknown, path: string, w: number, h: number): [number, number] {
  if (!Array.isArray(value) || value.length !== 2 || !integerAtLeast(value[0], 0) || !integerAtLeast(value[1], 0) ||
    value[0] >= w || value[1] >= h) {
    throw new Error(`Expected a tile inside the ${w}×${h} footprint at ${path}`);
  }
  return [value[0], value[1]];
}

function readFurniture(value: unknown, path: string, sprites: Record<string, unknown>): FurnitureDef {
  const def = readRecord(value, path);
  const names = readNames(def.names, `${path}.names`);
  const { w, h } = def;
  if (!integerAtLeast(w, 1) || w > 8) throw new Error(`Expected a width of 1-8 tiles at ${path}.w`);
  if (!integerAtLeast(h, 1) || h > 8) throw new Error(`Expected a height of 1-8 tiles at ${path}.h`);

  const spriteMap = readRecord(def.sprites, `${path}.sprites`);
  if (!Object.hasOwn(spriteMap, '0')) throw new Error(`Missing rot 0 sprite at ${path}.sprites.0`);
  const furnitureSprites: Partial<Record<Rotation, string>> = {};
  for (const [rot, key] of Object.entries(spriteMap)) {
    const rotation = rotations.find(candidate => String(candidate) === rot);
    if (rotation === undefined) throw new Error(`Expected a rotation of 0, 90, 180 or 270 at ${path}.sprites.${rot}`);
    furnitureSprites[rotation] = readSpriteKey(key, `${path}.sprites.${rot}`, sprites);
  }

  let solid: FurnitureDef['solid'];
  if (def.solid === 'all') {
    solid = 'all';
  } else if (Array.isArray(def.solid)) {
    solid = def.solid.map((tile, i) => readTile(tile, `${path}.solid.${i}`, w, h));
  } else {
    throw new Error(`Expected "all" or a tile list at ${path}.solid`);
  }

  const result: FurnitureDef = { names, w, h, sprites: furnitureSprites, solid, layer: 'object' };
  if (def.seat !== undefined) {
    const seat = readTile(def.seat, `${path}.seat`, w, h);
    if (solid === 'all' || solid.some(([x, y]) => x === seat[0] && y === seat[1])) {
      throw new Error(`The seat must not be a solid tile at ${path}.seat`);
    }
    result.seat = seat;
  }
  if (def.area !== undefined) {
    if (def.area !== 'lounge') throw new Error(`Expected "lounge" at ${path}.area`);
    result.area = 'lounge';
  }
  if (def.mount !== undefined) {
    if (def.mount !== 'wall') throw new Error(`Expected "wall" at ${path}.mount`);
    result.mount = 'wall';
  }
  if (def.door !== undefined) {
    if (def.door !== true) throw new Error(`Expected true at ${path}.door`);
    result.door = true;
  }
  if (def.layer !== 'floor' && def.layer !== 'object') throw new Error(`Expected "floor" or "object" at ${path}.layer`);
  result.layer = def.layer;
  return result;
}

function readPaint(value: unknown, path: string, sprites: Record<string, unknown>): PaintDef {
  const paint = readRecord(value, path);
  if (paint.kind !== 'floor' && paint.kind !== 'wall') throw new Error(`Expected "floor" or "wall" at ${path}.kind`);
  return {
    kind: paint.kind,
    sprite: readSpriteKey(paint.sprite, `${path}.sprite`, sprites),
    names: readNames(paint.names, `${path}.names`),
  };
}

export function furnitureCatalog(json: unknown): FurnitureCatalog {
  const { sprites, furniture, paints } = readRecord(json, 'atlas');
  const spriteDefs = readRecord(sprites, 'sprites');
  const furnitureDefs = readRecord(furniture, 'furniture');
  const paintDefs = readRecord(paints, 'paints');

  const catalog: FurnitureCatalog = {
    furniture: Object.fromEntries(Object.entries(furnitureDefs).map(([kind, value]) => [
      kind, readFurniture(value, `furniture.${kind}`, spriteDefs),
    ])),
    paints: Object.fromEntries(Object.entries(paintDefs).map(([id, value]) => [
      id, readPaint(value, `paints.${id}`, spriteDefs),
    ])),
  };
  const paintKinds = Object.values(catalog.paints).map(paint => paint.kind);
  if (!paintKinds.includes('floor')) throw new Error('Expected at least one floor paint at paints');
  if (!paintKinds.includes('wall')) throw new Error('Expected at least one wall paint at paints');
  if (Object.values(catalog.furniture).filter(def => def.door).length !== 1) {
    throw new Error('Expected exactly one furniture kind with door at furniture');
  }
  return catalog;
}

export function parseAtlas(json: unknown, imageSize: ImageSize): AtlasDef {
  const { version, tile, sprites, characters } = readRecord(json, 'atlas');
  if (version !== 2 || tile !== 16) throw new Error('Expected office atlas version 2 with 16 px tiles');
  if (!imageSize || !integerAtLeast(imageSize.width, 1) || !integerAtLeast(imageSize.height, 1)) {
    throw new Error('Invalid office atlas image dimensions');
  }
  const { furniture, paints } = furnitureCatalog(json);

  const spriteDefs = readRecord(sprites, 'sprites');
  requireKeys(spriteDefs, 'sprites', spriteKeys);
  const characterDefs = readRecord(characters, 'characters');
  requireKeys(characterDefs, 'characters', characterKeys);

  return {
    version,
    tile,
    furniture,
    paints,
    sprites: Object.fromEntries(Object.entries(spriteDefs).map(([key, value]) => [
      key, readRect(value, `sprites.${key}`, imageSize),
    ])),
    characters: Object.fromEntries(Object.entries(characterDefs).map(([key, value]) => {
      const path = `characters.${key}`;
      const frames = readRecord(value, path);
      requireKeys(frames, path, charFrames);
      for (const [frame, value] of Object.entries(frames)) {
        if (!charFrames.some(required => required === frame)) readRect(value, `${path}.${frame}`, imageSize);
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
