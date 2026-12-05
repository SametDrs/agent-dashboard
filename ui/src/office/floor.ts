import type { Provider } from '@shared/types';
import { furnitureCatalog } from './atlas';
import atlasJson from './assets/atlas.json' with { type: 'json' };
import type { Facing, Point } from './furniture';
import { buildFloor, templateLayout } from './layout';

export type TileKind = 'floor' | 'wall' | 'blocked';

export interface Desk {
  id: string;
  kind: 'main' | 'role' | 'spare';
  provider?: Provider;
  roleId?: string;
  x: number;
  y: number;
  seat: Point;
  facing: Facing;
  monitor: Point;
  /** Every footprint tile; clicks anywhere on the desk hit it. */
  tiles?: Point[];
}

export interface FloorMap {
  cols: number;
  rows: number;
  tiles: TileKind[];
  /** Sprite key per tile. */
  paint: string[];
  desks: Desk[];
  lounge: Point[];
  waiting: Point[];
  door: Point;
  furniture: { id: string; sprite: string; x: number; y: number; layer: 'floor' | 'object' }[];
}

/** The furniture and paints of the bundled atlas; needs no image. */
export const bundledCatalog = furnitureCatalog(atlasJson);

export function floorTemplate(input: { providers: Provider[]; roleIds: string[]; spares?: number }): FloorMap {
  return buildFloor(templateLayout(input, bundledCatalog), bundledCatalog, input);
}
