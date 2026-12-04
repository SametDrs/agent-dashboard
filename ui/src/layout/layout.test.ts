// @vitest-environment jsdom
import { createDockview, Orientation, type SerializedDockview } from 'dockview-core';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { TemplateId } from '@shared/types';
import { applyTemplate } from './templates';
import { sanitizeLayout } from './sanitize';

const docks: ReturnType<typeof createDockview>[] = [];

beforeEach(() => {
  if (typeof ResizeObserver === 'undefined') {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
  }
});

function createDock() {
  const api = createDockview(document.createElement('div'), {
    disableAutoResizing: true,
    createComponent: () => ({ element: document.createElement('div'), init() {} }),
  });
  docks.push(api);
  api.layout(1200, 800);
  return api;
}

afterEach(() => {
  for (const api of docks.splice(0)) api.dispose();
  vi.unstubAllGlobals();
});

const templates = {
  mixed: [['chat'], ['office'], ['diff', 'agents', 'limits', 'terminal']],
  office: [['office'], ['chat', 'diff', 'terminal']],
  simple: [['chat'], ['agents', 'diff', 'limits']],
} satisfies Record<TemplateId, string[][]>;

test('each template contains its panels exactly once', () => {
  const api = createDock();
  for (const id of ['mixed', 'office', 'simple'] as const) {
    applyTemplate(api, id);
    expect(api.panels.map((panel) => panel.id).sort()).toEqual(templates[id].flat().sort());
    const groups = api.groups.map((group) => group.panels.map((panel) => panel.id));
    expect(groups.sort()).toEqual([...templates[id]].sort());

    const chat = api.getPanel('chat')!.group;
    const ratio = { mixed: 0.55, office: 0.30, simple: 0.65 }[id];
    expect(Math.abs(chat.width / api.width - ratio)).toBeLessThan(0.02);
    if (id === 'mixed') {
      expect(api.getPanel('office')!.group.width).toBe(api.getPanel('diff')!.group.width);
      expect(api.getPanel('office')!.group.height + api.getPanel('diff')!.group.height).toBe(chat.height);
    }
  }
});

test('template round-trips through toJSON and fromJSON', () => {
  const source = createDock();
  const restored = createDock();
  for (const id of ['mixed', 'office', 'simple'] as const) {
    applyTemplate(source, id);
    const serialized = source.toJSON();
    restored.fromJSON(serialized);
    expect(restored.toJSON()).toEqual(serialized);
  }
});

type GridNode = SerializedDockview['grid']['root'];
const leaf = (id: string, views: string[], activeView = views[0]): GridNode => ({
  type: 'leaf', data: { id, views, activeView }, size: 600,
});
const branch = (...children: GridNode[]): GridNode => ({ type: 'branch', data: children, size: 800 });

function layoutDoc(root: GridNode, ids: string[]) {
  return {
    v: 1,
    dock: {
      grid: { root, width: 1200, height: 800, orientation: Orientation.HORIZONTAL },
      panels: Object.fromEntries(ids.map((id) => [id, { id, contentComponent: id }])),
    },
  };
}

test('sanitizeLayout drops unknown and duplicate panels', () => {
  const first = leaf('first', ['foo', 'chat', 'chat'], 'chat');
  const duplicate = leaf('duplicate', ['chat']);
  const unknown = leaf('unknown', ['foo']);
  const doc = layoutDoc(branch(first, branch(duplicate, unknown)), ['foo', 'chat']);
  const cleaned = sanitizeLayout(doc);
  expect(cleaned).toEqual(layoutDoc(branch(leaf('first', ['chat'])), ['chat']));
  expect(first.data).toEqual({ id: 'first', views: ['foo', 'chat', 'chat'], activeView: 'chat' });
});

test('sanitizeLayout returns null for malformed input', () => {
  for (const input of [null, { v: 2 }, { v: 1, dock: 'x' }, { v: 1, dock: {} },
    layoutDoc(branch(leaf('unknown', ['foo'])), ['foo'])]) {
    expect(sanitizeLayout(input)).toBeNull();
  }
});

test('restored geometry has visible groups and safe dimensions', () => {
  const doc = layoutDoc(branch(leaf('first', ['chat']), leaf('second', ['diff'])), ['chat', 'diff']);
  const [first, second] = doc.dock.grid.root.data as GridNode[];
  Object.assign(first, { size: -5 });
  Object.assign(first.data, { minimumWidth: 100000, maximumHeight: 0 });
  Object.assign(doc.dock.panels.chat, { maximumWidth: 0, minimumHeight: 100000 });
  Object.assign(doc.dock.grid, { maximizedNode: { location: [42] } });
  const cleaned = sanitizeLayout(doc)!;
  const api = createDock();
  api.fromJSON(cleaned.dock as unknown as SerializedDockview);
  expect(api.getPanel('chat')!.group.width).toBeGreaterThan(0);
  expect(api.getPanel('chat')!.group.height).toBeGreaterThan(0);
  expect(cleaned.dock.grid).not.toHaveProperty('maximizedNode');
  first.visible = false;
  second.visible = false;
  expect(sanitizeLayout(doc)).toBeNull();
});

test.each([
  { contentComponent: 'diff' }, { contentComponent: undefined }, { tabComponent: 'diff' },
  { renderer: 'chat' }, { view: { content: { id: 'diff' } } },
])('sanitizeLayout prunes an invalid panel binding %j', binding => {
  const doc = layoutDoc(branch(leaf('first', ['chat', 'diff'])), ['chat', 'diff']);
  Object.assign(doc.dock.panels.chat, binding);
  expect(sanitizeLayout(doc)).toEqual(layoutDoc(branch(leaf('first', ['diff'])), ['diff']));
});

test('sanitize keeps a valid template doc unchanged', () => {
  const api = createDock();
  for (const id of ['mixed', 'office', 'simple'] as const) {
    applyTemplate(api, id);
    const doc = { v: 1, dock: api.toJSON() };
    const original = structuredClone(doc);
    expect(sanitizeLayout(doc)).toEqual(original);
    expect(doc).toEqual(original);
  }
});

test('sanitize fixes activeView', () => {
  const doc = layoutDoc(branch(leaf('first', ['chat']),
    branch(leaf('second', ['chat', 'diff'], 'chat'), leaf('unknown', ['foo']))), ['chat', 'diff', 'foo']);
  const cleaned = sanitizeLayout(doc);
  const expected = layoutDoc(branch(leaf('first', ['chat']),
    { ...leaf('second', ['diff']), size: 800 }), ['chat', 'diff']);
  expect(cleaned).toEqual(expected);
  const api = createDock();
  api.fromJSON(cleaned?.dock as unknown as SerializedDockview);
  expect(api.getPanel('diff')?.group.activePanel?.id).toBe('diff');
});

test('sanitize survives a 1000-level nested input', () => {
  let root = leaf('deep', ['chat']);
  for (let depth = 0; depth < 1000; depth++) root = branch(root);
  expect(sanitizeLayout(layoutDoc(root, ['chat']))).toBeNull();

  const children: GridNode[] = [];
  const cycle: GridNode = { type: 'branch', data: children };
  children.push(cycle);
  expect(sanitizeLayout(layoutDoc(cycle, ['chat']))).toBeNull();
});
