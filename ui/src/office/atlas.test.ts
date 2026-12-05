import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseAtlas } from './atlas';
import atlasJson from './assets/atlas.json';

const spriteKeys = [
  'floor', 'wall', 'window', 'rug', 'desk', 'chair', 'monitorOn', 'monitorOff', 'plant',
  'sofa', 'table', 'door', 'bubble', 'markError',
] as const;
const characterKeys = ['p-claude', 'p-codex', 'p-agy', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6'];
const frames = [
  'idle', 'walkDown0', 'walkDown1', 'walkUp0', 'walkUp1', 'walkSide0', 'walkSide1', 'type0', 'type1',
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

  it('bundled atlas parses and has every sprite and character frame', () => {
    const atlas = parseAtlas(atlasJson, imageSize);

    expect(atlas.version).toBe(1);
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

  it.each([{ version: 2 }, { tile: 32 }])('rejects an unsupported atlas header %j', header => {
    expect(() => parseAtlas({ ...atlasJson, ...header }, imageSize)).toThrow(/version 1 with 16 px tiles/);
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
