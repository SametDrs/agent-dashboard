// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Agent, PendingApproval } from '@shared/types';
import { OfficePanel } from './OfficePanel';
import { DockContext, type DockView } from '../../layout/DockContext';
import { controlledSession } from '../testSession';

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
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => viewportWidth);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => viewportHeight);
  vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 384, 224));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    clearRect: vi.fn(), drawImage: vi.fn(), fillRect: vi.fn(),
    save: vi.fn(), restore: vi.fn(), translate: vi.fn(), scale: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  vi.stubGlobal('Image', class extends EventTarget {
    naturalWidth = 240;
    naturalHeight = 368;
    constructor() { super(); atlasImage = this; }
  });
  vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => {
    frames.set(++frame, callback);
    return frame;
  }));
  vi.stubGlobal('cancelAnimationFrame', vi.fn((id: number) => frames.delete(id)));
  view = {
    office: { sessions: [root], native: [], roles: [], runs: [] },
    officeFloorId: 'floor', workspaces: [{ id: 'floor', name: 'Studio', archived: false }],
    limitCards: { enabledProviders: null },
    pickSession: vi.fn(), changeDialog: vi.fn(), openApproval: vi.fn(),
  } as unknown as DockView;
});

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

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
