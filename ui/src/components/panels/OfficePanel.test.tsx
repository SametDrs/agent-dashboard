// @vitest-environment jsdom
import { act, cleanup, createEvent, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Agent, OfficeLayout, PendingApproval } from '@shared/types';
import { OfficePanel } from './OfficePanel';
import { DockContext, type DockView } from '../../layout/DockContext';
import { controlledSession } from '../testSession';
import { OfficeSim } from '../../office/sim';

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
    office: { sessions: [root], native: [], roles: [], runs: [], layouts: {},
      loadOfficeLayout: vi.fn(() => Promise.resolve()), saveOfficeLayout: vi.fn(), resetOfficeLayout: vi.fn() },
    officeFloorId: 'floor', workspaces: [{ id: 'floor', name: 'Studio', archived: false }],
    limitCards: { enabledProviders: null },
    pickSession: vi.fn(), changeDialog: vi.fn(), openApproval: vi.fn(),
  } as unknown as DockView;
});

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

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

test('clicking an actor opens the drawer with Chat, Terminal (disabled) and Diff', () => {
  mount();
  advance(0);
  fireEvent.click(canvas(), { clientX: 200, clientY: 202 });
  const drawer = screen.getByRole('dialog', { name: root.title });
  expect(within(drawer).getByText('Claude')).toBeDefined();
  expect(within(drawer).getByRole('button', { name: 'Chat' })).toBeDefined();
  expect((within(drawer).getByRole('button', { name: 'Terminal' }) as HTMLButtonElement).disabled).toBe(true);
  expect(within(drawer).getByRole('button', { name: 'Diff' })).toBeDefined();
  fireEvent.keyDown(drawer, { key: 'Escape' });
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
