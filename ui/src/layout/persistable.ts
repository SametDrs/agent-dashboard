import type { SerializedDockview } from 'dockview';
import type { LayoutDoc, TemplateId } from '@shared/types';

export function layoutOrigin(doc?: LayoutDoc): TemplateId | undefined {
  const id = doc?.dock.originTemplate;
  if (id === 'mixed' || id === 'simple' || id === 'office') return id;
}

export function withLayoutOrigin(doc: LayoutDoc, origin: TemplateId): LayoutDoc {
  // Older documents have no origin and reset to Mixed.
  return origin === 'mixed' ? doc : { ...doc, dock: { ...doc.dock, originTemplate: origin } };
}

type GridNode = SerializedDockview['grid']['root'];

function comparisonState(doc: LayoutDoc) {
  const { grid, panels, ...dock } = doc.dock as unknown as SerializedDockview;
  const { width, height, root, ...gridState } = grid;
  const splits: { size: number; total: number }[] = [];
  function structure(node: GridNode): unknown {
    const { size, ...state } = node;
    if (!Array.isArray(node.data)) return state;
    const total = node.data.reduce((sum, child) => sum + (child.size ?? 0), 0);
    if (node.data.length > 1) {
      for (const child of node.data) splits.push({ size: child.size ?? 0, total });
    }
    return { ...state, data: node.data.map(structure) };
  }
  const panelState = Object.fromEntries(Object.entries(panels).map(([id, { title, ...panel }]) => [id, panel]));
  const shape = JSON.stringify({ ...dock, grid: { ...gridState, root: structure(root) }, panels: panelState });
  return { shape, splits, width, height };
}

/** Compare dock snapshots with relative splitter sizes and no localized labels. */
export function sameLayout(a: LayoutDoc, b: LayoutDoc): boolean {
  const left = comparisonState(a);
  const right = comparisonState(b);
  if (left.shape !== right.shape) return false;
  const resized = left.width !== right.width || left.height !== right.height;
  return left.splits.every(({ size, total }, index) => {
    const after = right.splits[index];
    if (!resized) return size === after.size;
    if (total === 0 || after.total === 0) return true;
    // A proportional resize can round a splitter to the nearest pixel.
    return Math.abs(size * after.total - after.size * total) <= Math.max(total, after.total);
  });
}
