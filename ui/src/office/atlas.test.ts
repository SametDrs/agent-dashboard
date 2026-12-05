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

describe('parseAtlas', () => {
  it('bundled atlas parses and has every sprite and character frame', () => {
    const atlas = parseAtlas(atlasJson);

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

    expect(() => parseAtlas({ ...atlasJson, sprites })).toThrow(/bubble/);
  });
});
