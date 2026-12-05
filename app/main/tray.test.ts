import { expect, test, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { createTray, handleTrayState, type TrayDeps } from './tray';

const main = { processId: 1, routingId: 2 };
const state = (pending: number) => ({ pending, tooltip: pending ? `${pending} pending` : 'Agent Dashboard', showLabel: 'Show', quitLabel: 'Quit' });

function setup() {
  const win = { isDestroyed: () => false, isMinimized: () => false, restore: vi.fn(), show: vi.fn(), focus: vi.fn(), setOverlayIcon: vi.fn(),
    webContents: { mainFrame: main } };
  const trays: { image: unknown; setImage: ReturnType<typeof vi.fn>; setToolTip: ReturnType<typeof vi.fn>;
    setContextMenu: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn>; handlers: Map<string, () => void> }[] = [];
  class FakeTray {
    setImage = vi.fn(); setToolTip = vi.fn(); setContextMenu = vi.fn(); destroy = vi.fn(); handlers = new Map<string, () => void>();
    constructor(public image: unknown) { trays.push(this); }
    on(event: string, cb: () => void) { this.handlers.set(event, cb); }
  }
  const Menu = { buildFromTemplate: vi.fn((template: unknown[]) => ({ template })) };
  const nativeImage = { createFromPath: vi.fn((p: string) => ({ path: p, addRepresentation: vi.fn() })) };
  const quit = vi.fn();
  const deps = { Tray: FakeTray, Menu, nativeImage, icons: { normal: 'n.png', badge: 'b.png', overlay: 'o.png' },
    win: () => win as unknown as BrowserWindow, quit } as unknown as TrayDeps;
  const tray = createTray(deps);
  return { tray, trays, win, Menu, quit };
}
const path = (image: unknown) => (image as { path: string }).path;

test('pending switches to the badge icon and overlay', () => {
  const { tray, trays, win } = setup();
  expect(path(trays[0].image)).toBe('n.png');
  tray.update(state(2));
  expect(path(trays[0].setImage.mock.calls.at(-1)![0])).toBe('b.png');
  expect(path(win.setOverlayIcon.mock.calls.at(-1)![0])).toBe('o.png');
  expect(win.setOverlayIcon.mock.calls.at(-1)![1]).toBe('2 pending');
});

test('zero pending restores the normal icon and clears the overlay', () => {
  const { tray, trays, win } = setup();
  tray.update(state(2));
  tray.update(state(0));
  expect(path(trays[0].setImage.mock.calls.at(-1)![0])).toBe('n.png');
  expect(win.setOverlayIcon).toHaveBeenLastCalledWith(null, 'Agent Dashboard');
});

test('menu labels and tooltip come from the state', () => {
  const { tray, trays, win, Menu, quit } = setup();
  tray.update(state(1));
  expect(trays[0].setToolTip).toHaveBeenLastCalledWith('1 pending');
  const template = Menu.buildFromTemplate.mock.calls.at(-1)![0] as { label?: string; click?: () => void }[];
  const labelled = template.filter(item => item.label);
  expect(labelled.map(item => item.label)).toEqual(['Show', 'Quit']);
  labelled[0].click!();
  expect(win.focus).toHaveBeenCalled();
  labelled[1].click!();
  expect(quit).toHaveBeenCalled();
  trays[0].handlers.get('click')!();
  expect(win.show).toHaveBeenCalledTimes(2);
  tray.destroy();
  expect(trays[0].destroy).toHaveBeenCalled();
});

test('foreign sender is ignored', () => {
  const win = { isDestroyed: () => false, webContents: { mainFrame: main } } as unknown as BrowserWindow;
  const tray = { update: vi.fn() };
  const top = { parent: null, ...main, url: 'file:///index.html' };
  const deps = { isAppUrl: (url: string) => url.startsWith('file:'), tray };
  expect(handleTrayState({ senderFrame: { ...top, parent: {} } } as never, win, state(1), deps)).toBe(false);
  expect(handleTrayState({ senderFrame: { ...top, url: 'https://x.test/' } } as never, win, state(1), deps)).toBe(false);
  expect(handleTrayState({ senderFrame: top } as never, win, { ...state(1), pending: -1 }, deps)).toBe(false);
  expect(tray.update).not.toHaveBeenCalled();
  expect(handleTrayState({ senderFrame: top } as never, win, state(1), deps)).toBe(true);
  expect(tray.update).toHaveBeenCalledWith(state(1));
});

test('a sender with another routing id is ignored', () => {
  const win = { isDestroyed: () => false, webContents: { mainFrame: main } } as unknown as BrowserWindow;
  const tray = { update: vi.fn() };
  const deps = { isAppUrl: () => true, tray };
  const frame = { parent: null, processId: main.processId, routingId: 99, url: 'file:///index.html' };
  expect(handleTrayState({ senderFrame: frame } as never, win, state(1), deps)).toBe(false);
  expect(handleTrayState({ senderFrame: { ...frame, routingId: main.routingId, processId: 7 } } as never, win, state(1), deps)).toBe(false);
  expect(tray.update).not.toHaveBeenCalled();
});
