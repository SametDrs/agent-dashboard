import type { LayoutDoc } from '@shared/types';
import { PANEL_IDS } from './panels';

type RecordValue = Record<string, unknown>;
type GridNode = RecordValue & (
  | { type: 'leaf'; data: RecordValue }
  | { type: 'branch'; data: GridNode[] }
);

const panelIds = new Set<string>(PANEL_IDS);
const maxDepth = 64;

function isRecord(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function sanitizeLayout(doc: unknown): LayoutDoc | null {
  try {
    if (!isRecord(doc) || doc.v !== 1 || !isRecord(doc.dock)) return null;
    const { grid, panels, floatingGroups, popoutGroups, edgeGroups } = doc.dock;
    if (!isRecord(grid) || !isRecord(panels)
      || !Number.isFinite(grid.width) || !Number.isFinite(grid.height)
      || (grid.orientation !== 'HORIZONTAL' && grid.orientation !== 'VERTICAL')) return null;
    const panelStates = panels;

    // The supported layout format places panels in the main grid.
    if ([floatingGroups, popoutGroups].some((groups) => groups !== undefined
      && (!Array.isArray(groups) || groups.length > 0))
      || (edgeGroups !== undefined && (!isRecord(edgeGroups) || Object.keys(edgeGroups).length > 0))) return null;

    const keptPanels: RecordValue = {};
    const groupIds = new Set<string>();
    const prunedBranches = new WeakSet<GridNode>();
    let treeChanged = false;

    // A null node was emptied by filtering. Undefined signals an invalid tree.
    function cleanNode(node: unknown, depth: number): GridNode | null | undefined {
      if (depth >= maxDepth || !isRecord(node)) return undefined;
      if (node.type === 'branch' && Array.isArray(node.data)) {
        const children: GridNode[] = [];
        for (const original of node.data) {
          const child = cleanNode(original, depth + 1);
          if (child === undefined) return undefined;
          if (!child) continue;
          if (child.type === 'branch' && prunedBranches.has(child)) {
            treeChanged = true;
            const [only] = child.data;
            // Grid split directions alternate by level. Lift both branch levels
            // when the lone child is itself a branch to keep its split direction.
            if (only.type === 'branch') {
              for (const sibling of only.data) children.push(sibling);
            } else {
              const resized = { ...only };
              if (child.size !== undefined) resized.size = child.size;
              if (child.visible === false) resized.visible = false;
              children.push(resized);
            }
          } else {
            children.push(child);
          }
        }
        if (children.length > 0) {
          const branch: GridNode = { ...node, type: 'branch', data: children };
          // Dockview can serialize an existing branch with one child. Preserve
          // it unless filtering removed a sibling.
          if (children.length === 1 && node.data.length > 1) prunedBranches.add(branch);
          return branch;
        }
      } else if (node.type === 'leaf' && isRecord(node.data)) {
        const group = node.data;
        if (typeof group.id !== 'string' || !Array.isArray(group.views)) return undefined;
        const views: string[] = [];
        for (const id of group.views) {
          if (typeof id !== 'string' || !panelIds.has(id) || Object.hasOwn(keptPanels, id)
            || !Object.hasOwn(panelStates, id)) continue;
          const panel = panelStates[id];
          // The dock registers one content binding per ID and uses the built-in tab.
          // Dockview also reads `view` before these fields, so reject that alternate format.
          if (!isRecord(panel) || panel.id !== id || panel.contentComponent !== id
            || panel.tabComponent !== undefined || panel.view !== undefined
            || (panel.renderer !== undefined && panel.renderer !== 'onlyWhenVisible' && panel.renderer !== 'always')) {
            treeChanged = true;
            continue;
          }
          views.push(id);
          keptPanels[id] = panel;
        }
        if (views.length > 0) {
          if (groupIds.has(group.id)) return undefined;
          groupIds.add(group.id);
          const { activeView } = group;
          const data = { ...group, views };
          if (activeView !== undefined && (typeof activeView !== 'string' || !views.includes(activeView))) {
            Object.assign(data, { activeView: views[0] });
          }
          return { ...node, type: 'leaf', data };
        }
      } else {
        return undefined;
      }
      treeChanged = true;
      return null;
    }

    let root = cleanNode(grid.root, 0);
    if (!root || root.type !== 'branch') return null;
    let orientation = grid.orientation;
    if (prunedBranches.has(root) && root.data[0].type === 'branch') {
      root = root.data[0];
      orientation = orientation === 'HORIZONTAL' ? 'VERTICAL' : 'HORIZONTAL';
      treeChanged = true;
    }
    const cleanGrid: RecordValue = { ...grid, root, orientation };
    if (treeChanged) delete cleanGrid.maximizedNode;
    const dock: RecordValue = { ...doc.dock, grid: cleanGrid, panels: keptPanels };
    if (typeof dock.activeGroup === 'string' && !groupIds.has(dock.activeGroup)) delete dock.activeGroup;
    return { v: 1, dock };
  } catch {
    return null;
  }
}
