import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { furnitureCatalog, parseAtlas, type Rotation } from './atlas';
import atlasJson from './assets/atlas.json';

const spriteKeys = [
  'floor', 'wall', 'window', 'rug', 'desk', 'chair', 'monitorOn', 'monitorOff', 'plant',
  'sofa', 'table', 'door', 'bubble', 'markError',
] as const;
const characterKeys = ['p-claude', 'p-codex', 'p-agy', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6'];
const frames = [
  'idle', 'walkDown0', 'walkDown1', 'walkUp0', 'walkUp1', 'walkSide0', 'walkSide1', 'type0', 'type1',
  'typeDown0', 'typeDown1', 'typeSide0', 'typeSide1',
] as const;
const png = readFileSync('ui/src/office/assets/atlas.png');
const imageSize = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };

function overrun(rect: { x: number; y: number; w: number; h: number }, edge: 'right' | 'bottom') {
  return edge === 'right'
    ? { ...rect, x: imageSize.width - rect.w + 1 }
    : { ...rect, y: imageSize.height - rect.h + 1 };
}

describe('parseAtlas', () => {
  it('requires image dimensions', () => {
    // @ts-expect-error Image dimensions are required for bounds checks.
    expect(() => parseAtlas(atlasJson)).toThrow(/image dimensions/);
  });

  it('bundled atlas parses as version 2 with every seated frame', () => {
    const atlas = parseAtlas(atlasJson, imageSize);

    expect(atlas.version).toBe(2);
    expect(atlas.tile).toBe(16);
    for (const key of spriteKeys) {
      expect(atlas.sprites[key].w).toBeGreaterThan(0);
      expect(atlas.sprites[key].h).toBeGreaterThan(0);
    }
    for (const key of characterKeys) {
      for (const frame of frames) {
        expect(atlas.characters[key][frame]).toMatchObject({ w: 16, h: 32 });
      }
    }
  });

  it('parseAtlas rejects a definition without bubble', () => {
    const sprites: Partial<typeof atlasJson.sprites> = { ...atlasJson.sprites };
    delete sprites.bubble;

    expect(() => parseAtlas({ ...atlasJson, sprites }, imageSize)).toThrow(/bubble/);
  });

  it.each([{ tile: 32 }, { version: 3 }])('rejects an unsupported atlas header %j', header => {
    expect(() => parseAtlas({ ...atlasJson, ...header }, imageSize)).toThrow(/version 2 with 16 px tiles/);
  });

  it('parseAtlas rejects version 1', () => {
    expect(() => parseAtlas({ ...atlasJson, version: 1 }, imageSize)).toThrow(/version 2 with 16 px tiles/);
  });

  it('rejects a missing seated frame', () => {
    const { typeSide1: _missing, ...a1 } = atlasJson.characters.a1;
    expect(() => parseAtlas({ ...atlasJson, characters: { ...atlasJson.characters, a1 } }, imageSize)).toThrow(/a1\.typeSide1/);
  });

  it('bundled furniture sprites match their rotated footprint', () => {
    const atlas = parseAtlas(atlasJson, imageSize);
    for (const [kind, def] of Object.entries(atlas.furniture)) {
      for (const [rot, key] of Object.entries(def.sprites)) {
        const turned = Number(rot) % 180 !== 0;
        const rect = atlas.sprites[key as string];
        expect(rect, `${kind} ${rot}`).toMatchObject({ w: (turned ? def.h : def.w) * 16, h: (turned ? def.w : def.h) * 16 });
      }
    }
  });

  it('rejects a furniture sprite that does not match its rotated footprint', () => {
    const sprites = { ...atlasJson.sprites, sofa90: { ...atlasJson.sprites.sofa90, w: 32, h: 16 } };
    expect(() => parseAtlas({ ...atlasJson, sprites }, imageSize)).toThrow(/16×32.*furniture\.sofa\.sprites\.90/);
  });

  it('rejects a paint sprite that is not 16×16', () => {
    const sprites = { ...atlasJson.sprites, 'paint:woodWarm': { ...atlasJson.sprites['paint:woodWarm'], w: 32 } };
    expect(() => parseAtlas({ ...atlasJson, sprites }, imageSize)).toThrow(/16×16.*paints\.woodWarm\.sprite/);
  });

  it('bundled paints are 16 px tiles and the pack has one door', () => {
    const atlas = parseAtlas(atlasJson, imageSize);
    expect(Object.keys(atlas.paints)).toEqual(expect.arrayContaining(['woodWarm', 'woodDark', 'tileCream', 'carpetGreen',
      'wallCream', 'wallBrick', 'wallSage']));
    for (const paint of Object.values(atlas.paints)) {
      expect(atlas.sprites[paint.sprite]).toMatchObject({ w: 16, h: 16 });
    }
    expect(Object.values(atlas.furniture).filter(def => def.door)).toHaveLength(1);
  });

  it('rejects a missing character frame', () => {
    const { walkUp1: _missing, ...a1 } = atlasJson.characters.a1;
    expect(() => parseAtlas({ ...atlasJson, characters: { ...atlasJson.characters, a1 } }, imageSize)).toThrow(/a1\.walkUp1/);
  });

  it.each([{ x: 0.5 }, { y: -1 }])('rejects invalid rectangle coordinates %j', coordinates => {
    const bubble = { ...atlasJson.sprites.bubble, ...coordinates };
    expect(() => parseAtlas({ ...atlasJson, sprites: { ...atlasJson.sprites, bubble } }, imageSize)).toThrow(/sprites\.bubble/);
  });

  it('accepts rectangles that meet the image edges exactly', () => {
    const { w, h } = atlasJson.sprites.bubble;
    const bubble = { x: imageSize.width - w, y: imageSize.height - h, w, h };
    expect(parseAtlas({ ...atlasJson, sprites: { ...atlasJson.sprites, bubble } }, imageSize).sprites.bubble).toEqual(bubble);
  });

  it.each(['right', 'bottom'] as const)('rejects a sprite past the %s edge', edge => {
    const bubble = overrun(atlasJson.sprites.bubble, edge);
    expect(() => parseAtlas({ ...atlasJson, sprites: { ...atlasJson.sprites, bubble } }, imageSize)).toThrow(/sprites\.bubble/);
  });

  it.each(['right', 'bottom'] as const)('rejects a character frame past the %s edge', edge => {
    const a1 = { ...atlasJson.characters.a1, idle: overrun(atlasJson.characters.a1.idle, edge) };
    expect(() => parseAtlas({ ...atlasJson, characters: { ...atlasJson.characters, a1 } }, imageSize)).toThrow(/a1\.idle/);
  });

  it('checks the image bounds of additional character frames', () => {
    const wave = { ...atlasJson.characters.a1.idle, x: imageSize.width };
    const a1 = { ...atlasJson.characters.a1, wave };
    expect(() => parseAtlas({ ...atlasJson, characters: { ...atlasJson.characters, a1 } }, imageSize)).toThrow(/a1\.wave/);
  });
});

describe('furnitureCatalog', () => {
  const rot0: Rotation = 0;

  function withDesk(patch: Record<string, unknown>) {
    return { ...atlasJson, furniture: { ...atlasJson.furniture, desk: { ...atlasJson.furniture.desk, ...patch } } };
  }

  it('reads the bundled catalog without an image', () => {
    const catalog = furnitureCatalog(atlasJson);
    expect(catalog.furniture.desk).toMatchObject({ w: 2, h: 2, seat: [0, 1], solid: [[0, 0], [1, 0]] });
    expect(catalog.furniture.desk.sprites[rot0]).toBe('desk0');
    expect(catalog.furniture.rug.area).toBe('lounge');
    expect(catalog.paints.woodWarm).toMatchObject({ kind: 'floor', sprite: 'paint:woodWarm' });
  });

  it('furnitureCatalog rejects a seat outside the footprint', () => {
    expect(() => furnitureCatalog(withDesk({ seat: [2, 1] }))).toThrow(/furniture\.desk\.seat/);
  });

  it('rejects a seat on a solid tile', () => {
    expect(() => furnitureCatalog(withDesk({ seat: [0, 0] }))).toThrow(/furniture\.desk\.seat/);
  });

  it('rejects a solid tile outside the footprint', () => {
    expect(() => furnitureCatalog(withDesk({ solid: [[0, 0], [2, 0]] }))).toThrow(/furniture\.desk\.solid/);
  });

  it('furnitureCatalog rejects a sprite key missing from sprites', () => {
    expect(() => furnitureCatalog(withDesk({ sprites: { 0: 'deskGone' } }))).toThrow(/furniture\.desk\.sprites\.0.*deskGone/);
  });

  it('requires the rot 0 sprite', () => {
    expect(() => furnitureCatalog(withDesk({ sprites: { 90: 'desk90' } }))).toThrow(/furniture\.desk\.sprites\.0/);
  });

  it.each([{ w: 0 }, { w: 9 }, { h: 1.5 }])('rejects footprint size %j', patch => {
    expect(() => furnitureCatalog(withDesk(patch))).toThrow(/furniture\.desk\.[wh]/);
  });

  it('furnitureCatalog rejects a pack without a wall paint', () => {
    const paints = Object.fromEntries(Object.entries(atlasJson.paints).filter(([, paint]) => paint.kind !== 'wall'));
    expect(() => furnitureCatalog({ ...atlasJson, paints })).toThrow(/wall paint/);
  });

  it('rejects a pack without a floor paint', () => {
    const paints = Object.fromEntries(Object.entries(atlasJson.paints).filter(([, paint]) => paint.kind !== 'floor'));
    expect(() => furnitureCatalog({ ...atlasJson, paints })).toThrow(/floor paint/);
  });

  it('rejects a paint with a missing sprite', () => {
    const paints = { ...atlasJson.paints, woodWarm: { ...atlasJson.paints.woodWarm, sprite: 'paint:gone' } };
    expect(() => furnitureCatalog({ ...atlasJson, paints })).toThrow(/paints\.woodWarm\.sprite/);
  });

  it('rejects a seat with no edge-adjacent solid tile', () => {
    expect(() => furnitureCatalog(withDesk({ solid: [] }))).toThrow(/adjacent.*furniture\.desk\.seat/);
    expect(() => furnitureCatalog(withDesk({ solid: [[1, 0]] }))).toThrow(/adjacent.*furniture\.desk\.seat/);
  });

  function withKind(kind: keyof typeof atlasJson.furniture, patch: Record<string, unknown>) {
    return { ...atlasJson, furniture: { ...atlasJson.furniture, [kind]: { ...atlasJson.furniture[kind], ...patch } } };
  }

  it.each([
    { patch: { w: 3, h: 3, sprites: { 0: 'rug' } }, error: /1×1.*furniture\.door/ },
    { patch: { mount: undefined }, error: /wall.*furniture\.door/ },
    { patch: { solid: 'all' }, error: /furniture\.door\.solid/ },
    { patch: { area: 'lounge' }, error: /furniture\.door\.area/ },
    { patch: { seat: [0, 0] }, error: /furniture\.door/ },
  ])('rejects a door that cannot sit on the wall ring: %j', ({ patch, error }) => {
    expect(() => furnitureCatalog(withKind('door', patch))).toThrow(error);
  });

  it('rejects a wall-mounted kind with a seat or solid tiles and a floor-layer kind with solid tiles', () => {
    expect(() => furnitureCatalog(withKind('window', { solid: 'all' }))).toThrow(/furniture\.window\.solid/);
    expect(() => furnitureCatalog(withDesk({ mount: 'wall' }))).toThrow(/furniture\.desk/);
    expect(() => furnitureCatalog(withKind('rug', { solid: [[0, 0]] }))).toThrow(/furniture\.rug\.solid/);
  });

  it('catalog maps have no inherited keys', () => {
    const catalog = furnitureCatalog(atlasJson);
    for (const kind of ['constructor', 'toString', '__proto__']) {
      expect(catalog.furniture[kind], kind).toBeUndefined();
      expect(catalog.paints[kind], kind).toBeUndefined();
    }
  });

  it('requires exactly one door kind', () => {
    const noDoor = { ...atlasJson.furniture, door: { ...atlasJson.furniture.door, door: undefined } };
    expect(() => furnitureCatalog({ ...atlasJson, furniture: noDoor })).toThrow(/exactly one/);
    const twoDoors = { ...atlasJson.furniture, window: { ...atlasJson.furniture.window, door: true } };
    expect(() => furnitureCatalog({ ...atlasJson, furniture: twoDoors })).toThrow(/exactly one/);
  });
});
