// @vitest-environment jsdom
import { act, cleanup, createEvent, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Agent, OfficeLayout, PendingApproval } from '@shared/types';
import { OfficePanel } from './OfficePanel';
import { DockContext, type DockView } from '../../layout/DockContext';
import { controlledSession } from '../testSession';
import { OfficeSim } from '../../office/sim';
import { getDraft, pruneDrafts } from '../../office/editorState';
import atlasJson from '../../office/assets/atlas.json';

vi.mock('../term/TermView', () => ({ TermView: ({ terminalId }: { terminalId: string }) => <div role="group" aria-label={terminalId} /> }));
const panel = vi.hoisted(() => ({ visible: true }));
vi.mock('../../layout/DockContext', async importOriginal => ({
  ...await importOriginal<typeof import('../../layout/DockContext')>(),
  usePanelVisible: () => panel.visible,
}));

const pending: PendingApproval = {
  id: 'older', sessionId: 'root', createdAt: 1, tool: 'Edit', kind: 'tool', summary: '', detail: '', canAllowSession: false,
};
const root = controlledSession({ id: 'root', workspaceId: 'floor', nativeId: 'native-root', title: 'Root chat',
  status: 'running', pending: [{ ...pending, id: 'newer', createdAt: 2 }, pending] });
const native: Agent = {
  id: 'native', provider: 'claude', status: 'run', task: 'Inspect files', now: '', model: null,
  longToolCall: false, tokens: null, steps: 0, startedAt: 2, lastEventAt: 3, endedAt: null,
  sessionId: 'claude:native-root', link: 'exact', cwd: null, diff: { files: 0, added: 0, removed: 0 },
};

let view: DockView;
let frames: Map<number, FrameRequestCallback>;
let frame: number;
let visibility: DocumentVisibilityState;
let atlasImage: EventTarget;
let viewportWidth: number;
let viewportHeight: number;
let drawImage: ReturnType<typeof vi.fn>;

function element() { return <DockContext.Provider value={view}><OfficePanel /></DockContext.Provider>; }
function canvas() { return screen.getByRole('img') as HTMLCanvasElement; }

function advance(time: number) {
  act(() => {
    const callbacks = [...frames.values()];
    frames.clear();
    callbacks.forEach(callback => callback(time));
  });
}

function mount() {
  const result = render(element());
  act(() => { atlasImage.dispatchEvent(new Event('load')); });
  return result;
}

beforeEach(() => {
  panel.visible = true;
  frames = new Map();
  frame = 0;
  visibility = 'visible';
  viewportWidth = 500;
  viewportHeight = 300;
  drawImage = vi.fn();
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => viewportWidth);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => viewportHeight);
  vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 384, 224));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    clearRect: vi.fn(), drawImage, fillRect: vi.fn(),
    save: vi.fn(), restore: vi.fn(), translate: vi.fn(), scale: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  vi.stubGlobal('Image', class extends EventTarget {
    naturalWidth = 240;
    naturalHeight = 416;
    constructor() { super(); atlasImage = this; }
  });
  vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => {
    frames.set(++frame, callback);
    return frame;
  }));
  vi.stubGlobal('cancelAnimationFrame', vi.fn((id: number) => frames.delete(id)));
  view = {
    terminal: { list: [], open: vi.fn(), close: vi.fn(), activeWorkspaceId: 'other' },
    office: { sessions: [root], native: [], roles: [], runs: [], layouts: {},
      loadOfficeLayout: vi.fn(() => Promise.resolve()), saveOfficeLayout: vi.fn(), resetOfficeLayout: vi.fn() },
    officeFloorId: 'floor', workspaces: [{ id: 'floor', name: 'Studio', archived: false }],
    limitCards: { enabledProviders: null },
    pickSession: vi.fn(), changeDialog: vi.fn(), openApproval: vi.fn(),
  } as unknown as DockView;
});

afterEach(() => { cleanup(); pruneDrafts([]); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

test('shows an atlas error and retries when the panel mounts again', () => {
  const first = render(element());
  const failedImage = atlasImage;
  act(() => { failedImage.dispatchEvent(new Event('error')); });
  const error = screen.queryByRole('alert')?.textContent;
  first.unmount();
  mount();
  expect(error).toMatch(/office artwork/i);
  expect(atlasImage).not.toBe(failedImage);
  expect(screen.queryByRole('alert')).toBeNull();
  advance(0);
  expect(drawImage).toHaveBeenCalled();
});

test.each([
  { width: 750, height: 500, backing: [1344, 784] },
  { width: 1200, height: 650, backing: [1536, 896] },
  { width: 750, height: 320, backing: [960, 560] },
  { width: 300, height: 200, backing: [768, 448] },
])('canvas fits $width by $height with a DPR-aware backing store', ({ width, height, backing }) => {
  viewportWidth = width;
  viewportHeight = height;
  vi.stubGlobal('devicePixelRatio', 2);
  mount();
  advance(0);
  expect(screen.getByRole('img', { name: /Studio.*1.*agent/i })).toBe(canvas());
  expect([canvas().width, canvas().height, canvas().dataset.frames]).toEqual([...backing, '1']);
});

test('bubble click opens that approval', () => {
  mount();
  advance(0);
  fireEvent.click(canvas(), { clientX: 200, clientY: 183 });
  expect(view.openApproval).toHaveBeenCalledExactlyOnceWith({ id: pending.id, sessionId: root.id });
});

function clickDrawerTerminal() {
  mount();
  fireEvent.click(screen.getByRole('button', { name: /Root chat/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
}

test("drawer terminal opens a shell for the actor's workspace", async () => {
  vi.mocked(view.terminal.open).mockImplementation(async () => {
    view.terminal.list = [{ id: 'new', kind: 'shell', workspaceId: 'floor', cwd: '/floor', title: 'Floor', provider: null,
      cols: 80, rows: 24, createdAt: 1, exited: false, exitCode: null }];
    return { type: 'ctlReply', requestId: 1, ok: true, terminalId: 'new' };
  });
  clickDrawerTerminal();
  expect(view.terminal.open).toHaveBeenCalledWith({ kind: 'shell', workspaceId: 'floor' }, { cols: 80, rows: 24 });
  expect(await screen.findByRole('group', { name: 'new' })).toBeDefined();
});

test('drawer reuses a live terminal of that workspace', () => {
  const shell = { id: 'existing', kind: 'shell' as const, workspaceId: 'floor', cwd: '/floor', title: 'Floor', provider: null,
    cols: 80, rows: 24, createdAt: 1, exited: false, exitCode: null };
  view.terminal.list = [{ ...shell, id: 'ended', exited: true }, { ...shell, id: 'other', workspaceId: 'other' }, shell];
  clickDrawerTerminal();
  expect(screen.getByRole('group', { name: 'existing' })).toBeDefined();
  expect(view.terminal.open).not.toHaveBeenCalled();
});

test('clicking an actor opens the drawer with Chat, Terminal and Diff', () => {
  mount();
  advance(0);
  fireEvent.click(canvas(), { clientX: 200, clientY: 202 });
  const drawer = screen.getByRole('dialog', { name: root.title });
  expect(within(drawer).getByText('Claude')).toBeDefined();
  expect(within(drawer).getByRole('button', { name: 'Chat' })).toBeDefined();
  expect((within(drawer).getByRole('button', { name: 'Terminal' }) as HTMLButtonElement).disabled).toBe(false);
  expect(within(drawer).getByRole('button', { name: 'Diff' })).toBeDefined();
  // The actor's own desk, numbered like the editor inspector.
  expect(within(drawer).getByText('Desk 1')).toBeDefined();
  fireEvent.keyDown(drawer, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('Escape typed inside the drawer terminal keeps the drawer open; on the toggle it closes', () => {
  const shell = { id: 'existing', kind: 'shell' as const, workspaceId: 'floor', cwd: '/floor', title: 'Floor', provider: null,
    cols: 80, rows: 24, createdAt: 1, exited: false, exitCode: null };
  view.terminal.list = [shell];
  clickDrawerTerminal();
  const term = screen.getByRole('group', { name: 'existing' });
  term.className = 'pty-view';
  fireEvent.keyDown(term, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).not.toBeNull();
  fireEvent.keyDown(screen.getByRole('button', { name: 'Terminal' }), { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('an unoccupied desk shows its provider and dismisses on outside click', () => {
  mount();
  advance(0);
  fireEvent.click(canvas(), { clientX: 38, clientY: 56 });
  const drawer = screen.getByRole('dialog', { name: 'Claude' });
  expect(within(drawer).queryByRole('button', { name: 'Chat' })).toBeNull();
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('Chat uses the session action that selects it and reveals the chat panel', () => {
  mount();
  fireEvent.click(screen.getByRole('button', { name: /Root chat/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Chat' }));
  expect(view.pickSession).toHaveBeenCalledExactlyOnceWith(root.id);
});

test('Diff opens the session dialog on the diff tab', () => {
  mount();
  fireEvent.click(screen.getByRole('button', { name: /Root chat/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Diff' }));
  expect(view.changeDialog).toHaveBeenCalledExactlyOnceWith({ type: 'session', id: root.id, tab: 'diff' });
});

test('native actor Chat opens the agent dialog', () => {
  view.office.native = [{ agent: native, parentSessionId: root.id }];
  mount();
  fireEvent.click(screen.getByRole('button', { name: /Inspect files/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Chat' }));
  expect(view.changeDialog).toHaveBeenCalledExactlyOnceWith({ type: 'agent', id: native.id, tab: 'conv', parentId: root.id });
});

test('loop stops when the panel or document is not visible', () => {
  panel.visible = false;
  const { rerender } = mount();
  expect(requestAnimationFrame).not.toHaveBeenCalled();
  panel.visible = true;
  rerender(element());
  expect(frames.size).toBe(1);
  visibility = 'hidden';
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(frames.size).toBe(0);
  fireEvent.pointerMove(canvas());
  expect(frames.size).toBe(0);
});

test('loop sleeps after 2 s without movement and wakes on a state change', () => {
  view.office.sessions = [];
  const { rerender } = mount();
  advance(0);
  advance(1000);
  advance(1999);
  expect(frames.size).toBe(1);
  advance(2001);
  expect(frames.size).toBe(0);
  view = { ...view, office: { ...view.office, sessions: [root] } };
  rerender(element());
  expect(frames.size).toBe(1);
});

test('sleeping loop wakes at the lounge and wander deadlines and clears its timer when hidden or unmounted', () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  const idle = { ...root, status: 'idle' as const, pending: [] };
  view.office.sessions = [{ ...root, pending: [] }];
  const { rerender, unmount } = mount();
  const pass = (ms: number) => {
    act(() => { vi.advanceTimersByTime(ms); });
    advance(performance.now());
  };
  const animate = (ms: number) => {
    for (let elapsed = 0; elapsed < ms; elapsed += 50) pass(50);
  };
  const animateUntilSleep = () => {
    for (let i = 0; i < 300 && frames.size; i++) pass(50);
  };
  advance(0);
  animate(8_000);
  view = { ...view, office: { ...view.office, sessions: [idle] } };
  rerender(element());
  animate(2_150);
  expect(frames.size).toBe(0);
  expect(vi.getTimerCount()).toBe(1);
  act(() => { vi.advanceTimersByTime(849); });
  expect(frames.size).toBe(0);
  act(() => { vi.advanceTimersByTime(1); });
  expect(frames.size).toBe(1);
  advance(performance.now());
  animateUntilSleep();
  expect(frames.size).toBe(0);
  expect(vi.getTimerCount()).toBe(1);

  const beforeWander = canvas().dataset.frames;
  act(() => { vi.advanceTimersToNextTimer(); });
  expect(frames.size).toBe(1);
  advance(performance.now());
  expect(canvas().dataset.frames).not.toBe(beforeWander);
  animateUntilSleep();
  expect(frames.size).toBe(0);
  expect(vi.getTimerCount()).toBe(1);

  visibility = 'hidden';
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(vi.getTimerCount()).toBe(0);
  visibility = 'visible';
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  animate(2_150);
  expect(vi.getTimerCount()).toBe(1);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});

test('hidden action list has one button per actor', () => {
  view.office.native = [{ agent: native, parentSessionId: root.id }];
  mount();
  expect(within(screen.getByRole('list', { name: 'Office actors' })).getAllByRole('button')).toHaveLength(2);
});

function walkToDesk() {
  for (let time = 0; time <= 8000; time += 50) advance(time);
}

test('keeps the seated actor and its open drawer when unchanged desk definitions are republished', () => {
  const { rerender } = mount();
  walkToDesk();
  fireEvent.click(screen.getByRole('button', { name: /Root chat/ }));
  const drawer = screen.getByRole('dialog');
  view = { ...view, office: { ...view.office, roles: [] } };
  rerender(element());
  expect(screen.getByRole('dialog')).toBe(drawer);
  expect(canvas().dataset.settled).toBe('true');
});

test('other floors and unrelated record changes do not wake the canvas', () => {
  view.office.sessions = [];
  const { rerender } = mount();
  [0, 1000, 2001].forEach(advance);
  expect(frames.size).toBe(0);
  view = { ...view, office: { ...view.office, sessions: [{ ...root, workspaceId: 'elsewhere' }] } };
  rerender(element());
  expect(frames.size).toBe(0);
});

test('caps the delta passed to the simulation after a renderer stall', () => {
  const tick = vi.spyOn(OfficeSim.prototype, 'tick');
  mount();
  advance(0);
  advance(30000);
  expect(tick.mock.lastCall?.[0]).toBeLessThanOrEqual(1000);
});

test('re-measures DPR on resolution changes and re-subscribes at the new DPR', () => {
  const resolution = new EventTarget();
  vi.stubGlobal('matchMedia', vi.fn(() => resolution));
  mount();
  const originalWidth = canvas().width;
  vi.stubGlobal('devicePixelRatio', 2);
  act(() => { resolution.dispatchEvent(new Event('change')); });
  expect(canvas().width).toBe(originalWidth * 2);
  expect(matchMedia).toHaveBeenCalledWith('(resolution: 2dppx)');
});

test('Escape from the actor list closes the drawer and returns focus to its opener', () => {
  mount();
  const opener = screen.getByRole('button', { name: /Root chat/ });
  fireEvent.click(opener);
  opener.focus();
  fireEvent.keyDown(opener, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(opener);
});

test('outside dismissal restores focus to the keyboard opener after the click', async () => {
  mount();
  const opener = screen.getByRole('button', { name: /Root chat/ });
  fireEvent.click(opener);
  const press = createEvent.pointerDown(document.body);
  fireEvent(document.body, press);
  expect(press.defaultPrevented).toBe(false);
  expect(screen.queryByRole('dialog')).toBeNull();
  // The browser moves focus to the body during the pointer press; focus returns once it ends.
  act(() => { (document.activeElement as HTMLElement | null)?.blur(); });
  await vi.waitFor(() => expect(document.activeElement).toBe(opener));
});

test('outside dismissal on another control leaves focus there', async () => {
  mount();
  const other = document.body.appendChild(document.createElement('button'));
  try {
    fireEvent.click(screen.getByRole('button', { name: /Root chat/ }));
    fireEvent.pointerDown(other);
    other.focus();
    expect(screen.queryByRole('dialog')).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(document.activeElement).toBe(other);
  } finally {
    other.remove();
  }
});

test('a tall drawer stays within the viewport and follows the actor as it enters', () => {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(200);
  mount();
  advance(0);
  fireEvent.click(screen.getByRole('button', { name: /Root chat/ }));
  const drawer = screen.getByRole('dialog');
  expect(drawer.style.top).toBe('0px');
  for (let time = 50; time <= 5000; time += 50) advance(time);
  expect(parseFloat(drawer.style.top)).toBeGreaterThan(0);
  expect(parseFloat(drawer.style.top) + 200).toBeLessThanOrEqual(viewportHeight);
});

test('scene readiness follows actor positions and the empty hint waits for departures', () => {
  const { rerender } = mount();
  advance(0);
  expect(canvas().dataset.settled).toBe('false');
  walkToDesk();
  expect(canvas().dataset.settled).toBe('true');
  view = { ...view, office: { ...view.office, sessions: [] } };
  rerender(element());
  advance(8050);
  expect(canvas().dataset.settled).toBe('false');
  expect(screen.queryByText('No agents on this floor yet.')).toBeNull();
  for (let time = 8100; time <= 16000; time += 50) advance(time);
  expect(canvas().dataset.settled).toBe('true');
  expect(screen.getByText('No agents on this floor yet.')).toBeTruthy();
});

test('a seated typing actor repaints only when its 4 fps sprite changes', () => {
  view.office.sessions = [{ ...root, pending: [] }];
  mount();
  walkToDesk();
  const before = Number(canvas().dataset.frames);
  for (let time = 8007; time <= 9000; time += 7) advance(time);
  expect(Number(canvas().dataset.frames) - before).toBe(4);
});

const secondFloor = { id: 'second', name: 'Quiet Room', archived: false } as DockView['workspaces'][number];

test('counts every pending approval on other floors without switching floors', () => {
  view.workspaces.push(secondFloor);
  const { rerender } = mount();
  const second = screen.getByRole('button', { name: /^Quiet Room/ });
  expect(within(second).queryByText('2 approvals')).toBeNull();
  view = { ...view, office: { ...view.office, sessions: [{ ...root, workspaceId: secondFloor.id }] } };
  rerender(element());
  expect(within(second).getByText('2 approvals')).toBeTruthy();
  expect(screen.getByRole('button', { name: /^Studio/ }).getAttribute('aria-current')).toBe('true');
  expect(canvas().getAttribute('aria-label')).toMatch(/^Studio/);
});

test.each([
  { elevator: true, reduced: false, calls: 1 },
  { elevator: false, reduced: false, calls: 0 },
  { elevator: true, reduced: true, calls: 0 },
])('elevator follows elevator=$elevator and reduced motion=$reduced', ({ elevator, reduced, calls }) => {
  const animate = vi.fn(function (this: Element) { return { cancel: vi.fn() }; });
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({ matches: query.includes('reduced') && reduced,
    addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'animate');
  Object.defineProperty(Element.prototype, 'animate', { configurable: true, value: animate });
  try {
    view = { ...view, workspaces: [...view.workspaces, secondFloor], ...{ officeElevator: elevator } };
    const { rerender } = mount();
    expect(animate).not.toHaveBeenCalled();
    view = { ...view, officeFloorId: secondFloor.id };
    rerender(element());
    expect(animate).toHaveBeenCalledTimes(calls);
    if (calls) expect(animate.mock.lastCall).toEqual([expect.any(Array), expect.objectContaining({ duration: 400 })]);
    // The clipped stage hides the slide; moving the scrolling viewport avoids a scrollbar and a rescale.
    if (calls) expect((animate.mock.contexts[0] as Element).classList.contains('office-viewport')).toBe(true);
  } finally {
    if (descriptor) Object.defineProperty(Element.prototype, 'animate', descriptor);
    else Reflect.deleteProperty(Element.prototype, 'animate');
  }
});

test('the strip collapses to name initials below 520 px of panel width', () => {
  viewportWidth = 520;
  view.workspaces.push(secondFloor);
  mount();
  const strip = screen.getByRole('navigation', { name: 'Office floors' });
  expect(strip.closest('.office-compact')).toBeNull();
  viewportWidth = 519;
  fireEvent(window, new Event('resize'));
  expect(strip.closest('.office-compact')).toBeTruthy();
  expect(within(strip).getByText('QR')).toBeTruthy();
  expect(within(strip).getByRole('button', { name: /^Quiet Room/ })).toBeTruthy();
});

function savedRoom(): OfficeLayout {
  const cols = 16;
  const rows = 12;
  const tiles = Array.from({ length: cols * rows }, (_, i) => {
    const x = i % cols;
    const y = Math.floor(i / cols);
    return x === 0 || y === 0 || x === cols - 1 || y === rows - 1 ? 'w' : 'f';
  }).join('');
  return {
    v: 1, cols, rows, tiles, palette: ['woodWarm', 'wallCream'], paint: Array.from(tiles, kind => kind === 'w' ? 1 : 0),
    furniture: [{ id: 'door', kind: 'door', x: 8, y: 11, rot: 0 }, { id: 'main:claude', kind: 'desk', x: 3, y: 3, rot: 0, use: 'main:claude' }],
    appearances: {},
  };
}

test('saved layout replaces the template', () => {
  view.office.layouts = { floor: { layout: savedRoom(), corrupt: false } };
  mount();
  advance(0);
  // 16×12 tiles at scale 1.5 instead of the 24×14 template at 1.25.
  expect([canvas().width, canvas().height]).toEqual([384, 288]);
  expect(view.office.loadOfficeLayout).not.toHaveBeenCalled();
  expect(screen.queryByText(/could not be read/)).toBeNull();
});

test('corrupt layout shows the template and a notice', () => {
  view.office.layouts = { floor: { layout: null, corrupt: true } };
  mount();
  advance(0);
  expect([canvas().width, canvas().height]).toEqual([480, 280]);
  expect(screen.getByText(/could not be read/)).toBeTruthy();
});

test('layout is requested once per floor', () => {
  view.workspaces.push(secondFloor);
  const { rerender } = mount();
  expect(view.office.loadOfficeLayout).toHaveBeenCalledExactlyOnceWith('floor');
  view = { ...view, office: { ...view.office, sessions: [] } };
  rerender(element());
  advance(0);
  expect(view.office.loadOfficeLayout).toHaveBeenCalledTimes(1);
  view = { ...view, officeFloorId: secondFloor.id };
  rerender(element());
  expect(view.office.loadOfficeLayout).toHaveBeenCalledTimes(2);
  expect(view.office.loadOfficeLayout).toHaveBeenLastCalledWith('second');
});

// Review fixes (Task 3) and the editor (Task 5).

function known(layout: OfficeLayout | null = null) {
  view.office.layouts = { floor: { layout, corrupt: false } };
}

/** Client point at the centre of a template tile: the mocked 384 px wide canvas shows 24 tiles of 16 px. */
function at(x: number, y: number) { return { clientX: x * 16 + 8, clientY: y * 16 + 8 }; }
function editList() { return screen.queryByRole('list', { name: 'Floor furniture' }); }
function item(id: string) { return within(editList()!).queryByRole('button', { name: new RegExp(`· ${id} \\(`) }); }
function startEditing() {
  mount();
  advance(0);
  fireEvent.click(screen.getByRole('button', { name: 'Edit floor' }));
}
function button(name: string) { return screen.getByRole('button', { name }) as HTMLButtonElement; }

test('saved layout with a blocking issue shows the template and a notice', () => {
  const room = savedRoom();
  room.furniture.push({ id: 'plant', kind: 'plant', x: 8, y: 10, rot: 0 });
  known(room);
  mount();
  advance(0);
  expect([canvas().width, canvas().height]).toEqual([480, 280]);
  expect(screen.getByText(/has problems/)).toBeTruthy();
});

test('a failed layout read shows a notice with retry and keeps editing off', () => {
  view.office.layouts = { floor: { layout: null, corrupt: false, failed: true } };
  mount();
  expect(button('Edit floor').disabled).toBe(true);
  expect(screen.getByText(/could not be loaded/)).toBeTruthy();
  fireEvent.click(button('Retry'));
  expect(view.office.loadOfficeLayout).toHaveBeenCalledWith('floor');
});

test('edit stays off while the stored layout is still loading', () => {
  mount();
  expect(button('Edit floor').disabled).toBe(true);
});

test('a layout arriving after mount that matches the template keeps the seated actor', () => {
  const { rerender } = mount();
  walkToDesk();
  expect(canvas().dataset.settled).toBe('true');
  known();
  view = { ...view, office: { ...view.office } };
  rerender(element());
  expect(canvas().dataset.settled).toBe('true');
});

test('an officeLayout broadcast replaces the floor', () => {
  known();
  const { rerender } = mount();
  advance(0);
  view = { ...view, office: { ...view.office, layouts: { floor: { layout: savedRoom(), corrupt: false } } } };
  rerender(element());
  expect([canvas().width, canvas().height]).toEqual([384, 288]);
});

test('switching to a floor with a saved layout shows that layout', () => {
  view.workspaces.push(secondFloor);
  known();
  view.office.layouts.second = { layout: savedRoom(), corrupt: false };
  const { rerender } = mount();
  expect([canvas().width, canvas().height]).toEqual([480, 280]);
  view = { ...view, officeFloorId: secondFloor.id };
  rerender(element());
  expect([canvas().width, canvas().height]).toEqual([384, 288]);
});

test('a provider toggle that only changes desk metadata keeps the seated actor', () => {
  const room = savedRoom();
  room.furniture.push({ id: 'main:codex', kind: 'desk', x: 7, y: 3, rot: 0, use: 'main:codex' });
  known(room);
  const build = vi.spyOn(OfficeSim.prototype, 'setDesks');
  const { rerender } = mount();
  walkToDesk();
  expect(canvas().dataset.settled).toBe('true');
  view = { ...view, limitCards: { enabledProviders: { claude: true, codex: false, agy: true } } } as DockView;
  rerender(element());
  expect(build).toHaveBeenCalledTimes(1);
  expect(canvas().dataset.settled).toBe('true');
});

test('edit button enters edit mode and hides actors', () => {
  known();
  mount();
  walkToDesk();
  const characterSources = new Set(Object.values(atlasJson.characters['p-claude']).map(({ x, y }) => `${x},${y}`));
  expect(drawImage.mock.calls.some(([, x, y]) => characterSources.has(`${x},${y}`))).toBe(true);
  drawImage.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Edit floor' }));
  expect(editList()).toBeTruthy();
  expect(screen.queryByRole('list', { name: 'Office actors' })).toBeNull();
  expect(screen.getByRole('toolbar', { name: 'Floor editor' })).toBeTruthy();
  expect(drawImage).toHaveBeenCalled();
  expect(drawImage.mock.calls.some(([, x, y]) => characterSources.has(`${x},${y}`))).toBe(false);
  expect(frames.size).toBe(0);
});

test('floor strip is locked while editing', () => {
  view.workspaces.push(secondFloor);
  view.pickFloor = vi.fn();
  known();
  startEditing();
  const other = screen.getByRole('button', { name: /^Quiet Room/ });
  expect(other.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(other);
  expect(view.pickFloor).not.toHaveBeenCalled();
});

test('click with a brush places furniture', () => {
  known();
  startEditing();
  fireEvent.click(within(screen.getByRole('list', { name: 'Furniture' })).getByRole('button', { name: 'Plant' }));
  fireEvent.mouseMove(canvas(), at(4, 10));
  fireEvent.click(canvas(), at(4, 10));
  expect(item('f-1')?.textContent).toMatch(/Plant · f-1 \(4, 10\)/);
});

test('drag moves the selected item in one step', () => {
  known();
  startEditing();
  fireEvent.mouseDown(canvas(), at(6, 6));
  fireEvent.mouseMove(canvas(), { ...at(6, 8), buttons: 1 });
  fireEvent.mouseMove(canvas(), { ...at(6, 10), buttons: 1 });
  fireEvent.mouseUp(canvas(), at(6, 10));
  expect(item('spare:2')?.textContent).toMatch(/\(6, 10\)/);
  fireEvent.click(button('Undo'));
  expect(item('spare:2')?.textContent).toMatch(/\(6, 6\)/);
  expect(button('Undo').disabled).toBe(true);
});

test('paint drag is one stroke', () => {
  known();
  startEditing();
  fireEvent.click(screen.getByRole('button', { name: 'Dark wood' }));
  fireEvent.mouseDown(canvas(), at(3, 10));
  fireEvent.mouseMove(canvas(), { ...at(4, 10), buttons: 1 });
  fireEvent.mouseMove(canvas(), { ...at(5, 10), buttons: 1 });
  fireEvent.mouseUp(canvas(), at(5, 10));
  expect(button('Undo').disabled).toBe(false);
  fireEvent.click(button('Undo'));
  expect(button('Undo').disabled).toBe(true);
  expect(button('Redo').disabled).toBe(false);
});

test('keyboard rotate, delete, undo, redo', () => {
  known();
  startEditing();
  const desk = item('spare:2')!;
  fireEvent.click(desk);
  fireEvent.keyDown(desk, { key: 'r' });
  expect(item('spare:2')?.textContent).toMatch(/90°/);
  fireEvent.keyDown(item('spare:2')!, { key: 'ArrowDown' });
  expect(item('spare:2')?.textContent).toMatch(/\(6, 7\)/);
  fireEvent.keyDown(item('spare:2')!, { key: 'Delete' });
  expect(item('spare:2')).toBeNull();
  fireEvent.keyDown(editList()!, { key: 'z', ctrlKey: true });
  expect(item('spare:2')).toBeTruthy();
  fireEvent.keyDown(editList()!, { key: 'y', ctrlKey: true });
  expect(item('spare:2')).toBeNull();
  fireEvent.keyDown(editList()!, { key: 'z', ctrlKey: true });
  fireEvent.keyDown(editList()!, { key: 'Z', ctrlKey: true, shiftKey: true });
  expect(item('spare:2')).toBeNull();
  fireEvent.keyDown(editList()!, { key: 'Escape' });
  expect(editList()).toBeTruthy();
});

test('save is disabled while a blocking issue exists', () => {
  known();
  startEditing();
  // The lounge plant dragged onto the tile inside the door walls the room off.
  fireEvent.mouseDown(canvas(), at(22, 8));
  fireEvent.mouseUp(canvas(), at(12, 12));
  expect(item('plant')?.textContent).toMatch(/\(12, 12\)/);
  expect(button('Save').disabled).toBe(true);
  expect(screen.getByText(/Fix the marked problems/)).toBeTruthy();
});

test('save stays off while the stored layout becomes unknown during editing', () => {
  known();
  const { rerender } = mount();
  fireEvent.click(button('Edit floor'));
  view = { ...view, office: { ...view.office, layouts: {} } };
  rerender(element());
  expect(button('Save').disabled).toBe(true);
});

test('save sends the layout and leaves edit mode', async () => {
  known();
  view.office.saveOfficeLayout = vi.fn(() => Promise.resolve({ type: 'ctlReply', requestId: 1, ok: true } as const));
  startEditing();
  fireEvent.click(item('plant')!);
  fireEvent.keyDown(item('plant')!, { key: 'Delete' });
  await act(async () => { fireEvent.click(button('Save')); });
  expect(view.office.saveOfficeLayout).toHaveBeenCalledOnce();
  const [id, layout] = vi.mocked(view.office.saveOfficeLayout).mock.calls[0];
  expect(id).toBe('floor');
  expect(layout.furniture.some(entry => entry.id === 'plant')).toBe(false);
  expect(editList()).toBeNull();
  expect(screen.getByRole('list', { name: 'Office actors' })).toBeTruthy();
});

test('failed save keeps edit mode and the draft', async () => {
  known();
  view.office.saveOfficeLayout = vi.fn(() => Promise.resolve(
    { type: 'ctlReply', requestId: 1, ok: false, error: 'office-storage-failed' } as const));
  startEditing();
  fireEvent.click(item('plant')!);
  fireEvent.keyDown(item('plant')!, { key: 'Delete' });
  await act(async () => { fireEvent.click(button('Save')); });
  expect(screen.getByRole('alert').textContent).toMatch(/could not be stored/);
  expect(editList()).toBeTruthy();
  expect(item('plant')).toBeNull();
});

test('draft survives closing and reopening the panel', () => {
  known();
  startEditing();
  fireEvent.click(item('plant')!);
  fireEvent.keyDown(item('plant')!, { key: 'Delete' });
  cleanup();
  mount();
  expect(editList()).toBeTruthy();
  expect(item('plant')).toBeNull();
  expect(button('Undo').disabled).toBe(false);
});

test('cancel with changes asks first', () => {
  known();
  startEditing();
  fireEvent.click(button('Cancel'));
  expect(editList()).toBeNull();
  fireEvent.click(button('Edit floor'));
  fireEvent.click(item('plant')!);
  fireEvent.keyDown(item('plant')!, { key: 'Delete' });
  fireEvent.click(button('Cancel'));
  const confirm = screen.getByRole('alertdialog', { name: /Discard your changes/ });
  expect(editList()).toBeTruthy();
  fireEvent.click(within(confirm).getByRole('button', { name: 'Keep editing' }));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  fireEvent.click(button('Cancel'));
  fireEvent.click(button('Discard'));
  expect(editList()).toBeNull();
  fireEvent.click(button('Edit floor'));
  expect(item('plant')).toBeTruthy();
});

test('reset then save sends ctlOfficeReset', async () => {
  known(savedRoom());
  view.office.resetOfficeLayout = vi.fn(() => Promise.resolve({ type: 'ctlReply', requestId: 1, ok: true } as const));
  startEditing();
  fireEvent.click(button('Reset to template'));
  expect(item('plant')).toBeTruthy();
  await act(async () => { fireEvent.click(button('Save')); });
  expect(view.office.resetOfficeLayout).toHaveBeenCalledExactlyOnceWith('floor');
  expect(view.office.saveOfficeLayout).not.toHaveBeenCalled();
  expect(editList()).toBeNull();
});

test('hidden actor and furniture lists sit inside the stage, clear of the floor strip', () => {
  view.workspaces.push(secondFloor);
  known();
  mount();
  expect(screen.getByRole('list', { name: 'Office actors' }).closest('.office-stage')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Edit floor' }));
  expect(editList()!.closest('.office-stage')).toBeTruthy();
  expect(editList()!.closest('.office-floors')).toBeNull();
});

// Task 5 review fixes.

const okReply = { type: 'ctlReply', requestId: 1, ok: true } as const;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function deletePlant() {
  fireEvent.click(item('plant')!);
  fireEvent.keyDown(item('plant')!, { key: 'Delete' });
}

test('edits and cancel are ignored while a save is in flight', async () => {
  known();
  const reply = deferred<typeof okReply>();
  view.office.saveOfficeLayout = vi.fn(() => reply.promise);
  startEditing();
  deletePlant();
  fireEvent.click(button('Save'));
  fireEvent.click(item('spare:2')!);
  fireEvent.keyDown(item('spare:2')!, { key: 'Delete' });
  fireEvent.click(button('Reset to template'));
  expect(item('spare:2')).toBeTruthy();
  expect(item('plant')).toBeNull();
  fireEvent.click(button('Cancel'));
  expect(editList()).toBeTruthy();
  expect(screen.queryByRole('alertdialog')).toBeNull();
  await act(async () => { reply.resolve(okReply); });
  expect(editList()).toBeNull();
});

function editThenChangeElsewhere() {
  known();
  view.office.saveOfficeLayout = vi.fn(() => Promise.resolve(okReply));
  const { rerender } = mount();
  fireEvent.click(button('Edit floor'));
  deletePlant();
  view = { ...view, office: { ...view.office, layouts: { floor: { layout: savedRoom(), corrupt: false } } } };
  rerender(element());
  fireEvent.click(button('Save'));
  return screen.getByRole('alertdialog', { name: /changed elsewhere/ });
}

test('save asks before overwriting a layout changed elsewhere', async () => {
  const ask = editThenChangeElsewhere();
  expect(view.office.saveOfficeLayout).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(within(ask).getByRole('button', { name: 'Overwrite' })); });
  expect(view.office.saveOfficeLayout).toHaveBeenCalledOnce();
  expect(editList()).toBeNull();
});

test('discarding the draft after a change elsewhere leaves edit mode without saving', () => {
  const ask = editThenChangeElsewhere();
  fireEvent.click(within(ask).getByRole('button', { name: 'Discard my draft' }));
  expect(view.office.saveOfficeLayout).not.toHaveBeenCalled();
  expect(editList()).toBeNull();
});

test('a failed layout read during editing shows retry and why Save is off', () => {
  known();
  const { rerender } = mount();
  fireEvent.click(button('Edit floor'));
  deletePlant();
  view = { ...view, office: { ...view.office, layouts: { floor: { layout: null, corrupt: false, failed: true } } } };
  rerender(element());
  expect(button('Save').disabled).toBe(true);
  expect(button('Save').title).toMatch(/until the saved layout/);
  expect(screen.getByText(/Retry before saving/)).toBeTruthy();
  fireEvent.click(button('Retry'));
  expect(view.office.loadOfficeLayout).toHaveBeenCalledWith('floor');
});

test('editor keys are ignored on form fields', () => {
  known();
  startEditing();
  fireEvent.click(item('spare:2')!);
  const fields = screen.getAllByRole('combobox');
  expect(fields.length).toBeGreaterThan(0);
  for (const field of fields) fireEvent.keyDown(field, { key: 'ArrowDown' });
  expect(item('spare:2')?.textContent).toMatch(/\(6, 6\) 0°/);
});

test('a keyboard cursor places furniture and paints without the mouse', () => {
  known();
  startEditing();
  fireEvent.click(within(screen.getByRole('list', { name: 'Furniture' })).getByRole('button', { name: 'Plant' }));
  const room = canvas();
  expect(room.tabIndex).toBe(0);
  for (let i = 0; i < 3; i++) fireEvent.keyDown(room, { key: 'ArrowDown' });
  fireEvent.keyDown(room, { key: 'Enter' });
  expect(item('f-1')?.textContent).toMatch(/Plant · f-1 \(12, 10\)/);
  fireEvent.click(screen.getByRole('button', { name: 'Dark wood' }));
  fireEvent.keyDown(room, { key: 'ArrowLeft' });
  fireEvent.keyDown(room, { key: 'Enter' });
  fireEvent.click(button('Undo'));
  expect(item('f-1')).toBeTruthy();
  fireEvent.click(button('Undo'));
  expect(item('f-1')).toBeNull();
});

test('arrow keys move focus along the editor toolbar', () => {
  known();
  startEditing();
  const select = button('Select');
  select.focus();
  fireEvent.keyDown(select, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(button('Paint'));
  fireEvent.keyDown(button('Paint'), { key: 'ArrowLeft' });
  expect(document.activeElement).toBe(select);
});

test('save error and the cancel prompt reset when the floor changes', async () => {
  view.workspaces.push(secondFloor);
  known();
  view.office.saveOfficeLayout = vi.fn(() => Promise.resolve(
    { type: 'ctlReply', requestId: 1, ok: false, error: 'office-storage-failed' } as const));
  const { rerender } = mount();
  fireEvent.click(button('Edit floor'));
  deletePlant();
  await act(async () => { fireEvent.click(button('Save')); });
  fireEvent.click(button('Cancel'));
  expect(screen.getByRole('alertdialog')).toBeTruthy();
  view = { ...view, officeFloorId: secondFloor.id };
  rerender(element());
  view = { ...view, officeFloorId: 'floor' };
  rerender(element());
  expect(editList()).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('alertdialog')).toBeNull();
});

test('a drag released just past the canvas edge still moves the item', () => {
  known();
  startEditing();
  fireEvent.mouseDown(canvas(), at(6, 6));
  fireEvent.mouseMove(canvas(), { ...at(6, 10), buttons: 1 });
  fireEvent.mouseLeave(canvas());
  fireEvent.mouseUp(document.body);
  expect(item('spare:2')?.textContent).toMatch(/\(6, 10\)/);
});

test('a paint stroke cut by unmount is closed', () => {
  known();
  startEditing();
  fireEvent.click(screen.getByRole('button', { name: 'Dark wood' }));
  fireEvent.mouseDown(canvas(), at(3, 10));
  expect(getDraft('floor')?.stroke).toBeTruthy();
  cleanup();
  expect(getDraft('floor')?.stroke).toBeNull();
  expect(getDraft('floor')?.past.length).toBe(1);
});

test('save stays off until the draft changes', () => {
  known();
  startEditing();
  expect(button('Save').disabled).toBe(true);
  deletePlant();
  expect(button('Save').disabled).toBe(false);
});

test('the canvas label says editing in edit mode', () => {
  known();
  startEditing();
  expect(canvas().getAttribute('aria-label')).toMatch(/Studio.*editing/);
});

// Task 5 review fixes, round 2.

test('arrows move the cursor, not the selection, while a brush is picked', () => {
  known();
  startEditing();
  fireEvent.click(item('spare:2')!);
  fireEvent.click(within(screen.getByRole('list', { name: 'Furniture' })).getByRole('button', { name: 'Plant' }));
  fireEvent.keyDown(canvas(), { key: 'ArrowRight' });
  fireEvent.keyDown(canvas(), { key: 'ArrowDown' });
  expect(item('spare:2')?.textContent).toMatch(/\(6, 6\)/);
  fireEvent.click(button('Select'));
  fireEvent.keyDown(canvas(), { key: 'ArrowDown' });
  expect(item('spare:2')?.textContent).toMatch(/\(6, 7\)/);
});

test('R and Delete work on the editor toolbar and palette buttons, not on other buttons', () => {
  known();
  startEditing();
  fireEvent.click(item('spare:2')!);
  fireEvent.keyDown(button('Undo'), { key: 'r' });
  expect(item('spare:2')?.textContent).toMatch(/90°/);
  fireEvent.keyDown(within(screen.getByRole('list', { name: 'Furniture' })).getByRole('button', { name: 'Plant' }), { key: 'ArrowDown' });
  expect(item('spare:2')?.textContent).toMatch(/\(6, 7\)/);
  fireEvent.keyDown(button('Undo'), { key: 'ArrowDown' });
  expect(item('spare:2')?.textContent).toMatch(/\(6, 7\)/);
  fireEvent.keyDown(button('Undo'), { key: 'Delete' });
  expect(item('spare:2')).toBeNull();
});

test('a save in flight survives closing the panel and a floor round trip', async () => {
  view.workspaces.push(secondFloor);
  known();
  const reply = deferred<typeof okReply>();
  view.office.saveOfficeLayout = vi.fn(() => reply.promise);
  startEditing();
  deletePlant();
  fireEvent.click(button('Save'));
  cleanup();
  const { rerender } = mount();
  expect((screen.getByRole('button', { name: /Saving/ }) as HTMLButtonElement).disabled).toBe(true);
  view = { ...view, officeFloorId: secondFloor.id };
  rerender(element());
  view = { ...view, officeFloorId: 'floor' };
  rerender(element());
  expect((screen.getByRole('button', { name: /Saving/ }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(item('spare:2')!);
  fireEvent.keyDown(item('spare:2')!, { key: 'Delete' });
  expect(item('spare:2')).toBeTruthy();
  await act(async () => { reply.resolve(okReply); });
  expect(editList()).toBeNull();
  expect(view.office.saveOfficeLayout).toHaveBeenCalledOnce();
});

test('undo, reset, cancel and the inspector are disabled while saving', async () => {
  known();
  const reply = deferred<typeof okReply>();
  view.office.saveOfficeLayout = vi.fn(() => reply.promise);
  startEditing();
  fireEvent.click(item('spare:2')!);
  expect(screen.getAllByRole('combobox').every(field => !(field as HTMLSelectElement).disabled)).toBe(true);
  deletePlant();
  fireEvent.click(button('Save'));
  for (const name of ['Undo', 'Redo', 'Reset to template', 'Cancel', 'Select', 'Paint']) expect(button(name).disabled).toBe(true);
  expect(screen.getAllByRole('combobox').every(field => (field as HTMLSelectElement).disabled)).toBe(true);
  await act(async () => { reply.resolve(okReply); });
});

test('a save that timed out but landed counts as saved on retry', async () => {
  known();
  view.office.saveOfficeLayout = vi.fn(() => Promise.reject(new Error('timeout')));
  const { rerender } = mount();
  fireEvent.click(button('Edit floor'));
  deletePlant();
  await act(async () => { fireEvent.click(button('Save')); });
  expect(screen.getByRole('alert')).toBeTruthy();
  view = { ...view, office: { ...view.office, layouts: { floor: { layout: getDraft('floor')!.layout, corrupt: false } } } };
  rerender(element());
  fireEvent.click(button('Save'));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(view.office.saveOfficeLayout).toHaveBeenCalledOnce();
  expect(editList()).toBeNull();
});

test('losing the window or the button mid-drag ends the drag and the stroke', () => {
  known();
  startEditing();
  fireEvent.mouseDown(canvas(), at(6, 6));
  fireEvent.mouseMove(canvas(), { ...at(6, 10), buttons: 1 });
  fireEvent(window, new Event('blur'));
  expect(item('spare:2')?.textContent).toMatch(/\(6, 10\)/);
  fireEvent.click(screen.getByRole('button', { name: 'Dark wood' }));
  fireEvent.mouseDown(canvas(), at(3, 10));
  fireEvent.mouseMove(canvas(), { ...at(4, 10), buttons: 1 });
  expect(getDraft('floor')?.stroke).toBeTruthy();
  fireEvent.mouseMove(document.body, { buttons: 0 });
  expect(getDraft('floor')?.stroke).toBeNull();
});
