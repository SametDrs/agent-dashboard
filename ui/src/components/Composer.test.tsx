import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { HandoffDoneMsg, ProviderInfo } from '@shared/types';
import { onHandoffDone, request } from '../coreStore';
import type { CtlReply } from '../coreStore';
import { LanguageContext } from '../i18n';
import { Composer, parseComposerCommand } from './Composer';
import { ComposerStateContext, useComposerState } from './composerState';
import { controlledSession } from './testSession';

vi.mock('../coreStore', () => ({
  send: vi.fn(),
  request: vi.fn(async () => ({ type: 'ctlReply', requestId: 1, ok: true })),
  onHandoffDone: vi.fn(),
}));

afterEach(() => { cleanup(); vi.resetAllMocks(); });

const codex: ProviderInfo = { provider: 'codex', available: true, efforts: [], capabilities: controlledSession().capabilities };
const done: HandoffDoneMsg = { type: 'handoffDone', requestId: 1, sourceSessionId: 'c1', targetSessionId: 'c2', error: null };

function listenForHandoff() {
  const listeners = new Set<(message: HandoffDoneMsg) => void>();
  vi.mocked(onHandoffDone).mockImplementation(notify => {
    listeners.add(notify);
    return () => { listeners.delete(notify); };
  });
  return (message: HandoffDoneMsg) => listeners.forEach(notify => notify(message));
}

function enter(text: string) {
  const box = screen.getByRole<HTMLTextAreaElement>('textbox');
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: 'Enter' });
  return box;
}

test.each(['menu', 'slash command'])('handoff %s uses ctlHandoff and selects the target only for the accepted request', async route => {
  const emit = listenForHandoff();
  const onHandoff = vi.fn();
  render(<Composer session={controlledSession()} providers={[codex]} onSettings={() => {}} onHandoff={onHandoff} />);
  if (route === 'menu') fireEvent.click(screen.getByLabelText('Session menu'));
  await act(async () => {
    if (route === 'menu') {
      fireEvent.click(screen.getByRole('button', { name: 'Hand off to Codex' }));
    } else enter('/handoff CoDeX');
  });
  expect(request).toHaveBeenCalledExactlyOnceWith({ type: 'ctlHandoff', sessionId: 'c1', provider: 'codex' });
  await act(async () => {
    emit({ ...done, requestId: 99 });
    emit({ ...done, sourceSessionId: 'c9' });
  });
  expect(onHandoff).not.toHaveBeenCalled();
  await act(async () => { emit(done); });
  await act(async () => { emit(done); });
  expect(onHandoff).toHaveBeenCalledExactlyOnceWith('c2');
});

test('/new opens the preset dialog callback and unsupported app syntax stays local', () => {
  const onNew = vi.fn();
  render(<Composer session={controlledSession()} onSettings={() => {}} onNew={onNew} />);
  enter('/new');
  expect(onNew).toHaveBeenCalledOnce();
  for (const text of ['/handoff', '/handoff codex extra', '/handoff other', '/new extra']) {
    const box = enter(text);
    expect(box.value).toBe(text);
    expect(screen.getByRole('alert').textContent).toMatch(/\/new|\/handoff/);
  }
  expect(onNew).toHaveBeenCalledOnce();
  expect(request).not.toHaveBeenCalled();
});

test('provider commands keep their send route', async () => {
  render(<Composer session={controlledSession()} onSettings={() => {}} />);
  await act(async () => { enter('/compact'); });
  expect(request).toHaveBeenCalledExactlyOnceWith({ type: 'ctlSend', sessionId: 'c1', text: '/compact' });
});

test('role command is local and preserves provider commands', async () => {
  const onRole = vi.fn();
  render(<LanguageContext.Provider value="tr"><Composer session={controlledSession()} onSettings={() => {}} onRole={onRole} /></LanguageContext.Provider>);
  enter('/RoLe');
  enter('/role Editor');
  enter('/role Editor Update  the guide');
  expect(onRole.mock.calls).toEqual([[], ['Editor'], ['Editor', 'Update  the guide']]);
  expect(enter('/role invalid!').value).toBe('/role invalid!');
  expect(screen.getByRole('alert').textContent).toContain('tek satırda kullan');
  await act(async () => { enter('/compact'); });
  expect(request).toHaveBeenCalledExactlyOnceWith({ type: 'ctlSend', sessionId: 'c1', text: '/compact' });
});

test('a child cannot launch another role from its composer', () => {
  const onRole = vi.fn();
  render(<Composer session={controlledSession({ parentId: 'parent' })} onSettings={() => {}} onRole={onRole} />);
  expect(enter('/role editor Update docs').value).toBe('/role editor Update docs');
  expect(screen.getByRole('alert').textContent).toBe('Only parent sessions can start child agents.');
  expect(onRole).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

test('a disconnected role command reports the error and preserves the draft', () => {
  const onRole = vi.fn();
  function DisconnectedComposer() {
    const composer = useComposerState({ connected: false });
    return <ComposerStateContext.Provider value={composer}>
      <Composer session={controlledSession()} onSettings={() => {}} onRole={onRole} />
    </ComposerStateContext.Provider>;
  }
  render(<DisconnectedComposer />);
  expect(enter('/role editor').value).toBe('/role editor');
  expect(screen.getByRole('alert').textContent).toBe('The core is not connected.');
  expect(onRole).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

test('the parser reserves only exact app command names', () => {
  expect(parseComposerCommand(' /handoff\tCLAUDE ')).toEqual({ type: 'handoff', provider: 'claude' });
  for (const text of ['/new-project', '/handoff-now codex', '/NEW', 'explain /handoff']) {
    expect(parseComposerCommand(text)).toEqual({ type: 'send', text });
  }
});

test.each(['/handoff\ncodex', '/new\n', '/new\r\nextra', '/role\neditor'])('multiline text %j is sent to the provider', async text => {
  const onNew = vi.fn();
  render(<Composer session={controlledSession()} providers={[codex]} onSettings={() => {}} onNew={onNew} />);
  await act(async () => { enter(text); });
  expect(request).toHaveBeenCalledExactlyOnceWith({ type: 'ctlSend', sessionId: 'c1', text: text.replaceAll('\r\n', '\n').trim() });
  expect(onNew).not.toHaveBeenCalled();
});

test('a hand-off without a provider snapshot surfaces the disconnection from request', async () => {
  vi.mocked(request).mockRejectedValueOnce(new Error('disconnected'));
  render(<Composer session={controlledSession()} providers={[]} onSettings={() => {}} />);
  await act(async () => { enter('/handoff codex'); });
  expect(screen.getByRole('alert').textContent).toBe('The core is not connected.');
  expect(screen.queryByRole('button', { name: 'Open Settings' })).toBeNull();
  expect(request).toHaveBeenCalledExactlyOnceWith({ type: 'ctlHandoff', sessionId: 'c1', provider: 'codex' });
});

test.each([
  ['en', 'Choose a different provider for the hand-off.'],
  ['tr', 'Devretmek için farklı bir sağlayıcı seç.'],
] as const)('handing off to the source provider explains the restriction in %s', (language, message) => {
  render(<LanguageContext.Provider value={language}><Composer session={controlledSession()} onSettings={() => {}} /></LanguageContext.Provider>);
  enter('/handoff claude');
  expect(screen.getByRole('alert').textContent).toBe(message);
  expect(request).not.toHaveBeenCalled();
});

test.each([
  ['/handoff', '/handoff <claude|codex|agy> komutunu kullan.'],
  ['/new extra', '/new komutunu tek başına kullan.'],
])('Turkish usage for %s uses the informal register', (command, message) => {
  render(<LanguageContext.Provider value="tr"><Composer session={controlledSession()} onSettings={() => {}} /></LanguageContext.Provider>);
  enter(command);
  expect(screen.getByRole('alert').textContent).toBe(message);
});

test('pending hand-off disables Send across remounts and keeps Stop usable', async () => {
  const session = controlledSession({ status: 'running', handoffPending: true });
  const { unmount } = render(<Composer session={session} onSettings={() => {}} />);
  unmount();
  render(<Composer session={session} onSettings={() => {}} />);
  enter('a draft');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send' }).disabled).toBe(true);
  expect(request).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Stop' })); });
  expect(request).toHaveBeenCalledExactlyOnceWith({ type: 'ctlInterrupt', sessionId: 'c1' });
});

test('capture has an accessible status and clears it on completion', () => {
  const session = controlledSession({ handoffPending: true });
  const { rerender } = render(<Composer session={session} onSettings={() => {}} />);
  expect(screen.getByRole('status').textContent).toBe('Hand-off in progress…');
  rerender(<Composer session={{ ...session, handoffPending: false }} onSettings={() => {}} />);
  expect(screen.queryByText('Hand-off in progress…')).toBeNull();
});

test('unavailable and unsupported targets cannot be selected from the menu or slash command', () => {
  const providers: ProviderInfo[] = [
    { ...codex, provider: 'claude' }, { ...codex, available: false },
    { ...codex, provider: 'agy', capabilities: { ...codex.capabilities, permissionModes: ['bypass'] } },
  ];
  render(<Composer session={controlledSession()} providers={providers} onSettings={() => {}} />);
  fireEvent.click(screen.getByLabelText('Session menu'));
  expect(screen.queryByRole('button', { name: 'Hand off to Claude' })).toBeNull();
  for (const name of ['Hand off to Codex', 'Hand off to agy']) {
    expect(screen.getByRole<HTMLButtonElement>('button', { name }).disabled).toBe(true);
  }
  for (const text of ['/handoff codex', '/handoff agy', '/handoff claude']) {
    expect(enter(text).value).toBe(text);
    expect(screen.getByRole('alert')).toBeTruthy();
  }
  expect(request).not.toHaveBeenCalled();
});

test('disabled hand-off targets give separate reasons for an unavailable CLI and missing ask support', () => {
  render(<Composer session={controlledSession()} onSettings={() => {}} providers={[
    { ...codex, available: false },
    { ...codex, provider: 'agy', capabilities: { ...codex.capabilities, permissionModes: ['bypass'] } },
  ]} />);
  fireEvent.click(screen.getByLabelText('Session menu'));
  const cli = screen.getByRole('button', { name: 'Hand off to Codex' });
  const ask = screen.getByRole('button', { name: 'Hand off to agy' });
  expect(cli.getAttribute('title')).toMatch(/Codex CLI was not found/);
  expect(ask.getAttribute('title')).toMatch(/agy does not support Ask permissions/);
});

test('hand-off locks both entry points until acceptance and preserves a refused command', async () => {
  listenForHandoff();
  let accept!: (reply: CtlReply) => void;
  vi.mocked(request).mockReturnValueOnce(new Promise(resolve => { accept = resolve; }));
  render(<Composer session={controlledSession()} providers={[codex]} onSettings={() => {}} />);
  const box = enter('/handoff codex');
  fireEvent.keyDown(box, { key: 'Enter' });
  fireEvent.click(screen.getByLabelText('Session menu'));
  fireEvent.click(screen.getByRole('button', { name: 'Hand off to Codex' }));
  expect(request).toHaveBeenCalledOnce();
  await act(async () => { accept({ type: 'ctlReply', requestId: 1, ok: false, error: 'busy' }); });
  expect(box.value).toBe('/handoff codex');
  expect(screen.getByRole('alert').textContent).toContain('session is busy');
});

test('acceptance keeps hand-off entry points locked before the pending session update commits', async () => {
  const emit = listenForHandoff();
  const onHandoff = vi.fn();
  const onNew = vi.fn();
  render(<Composer session={controlledSession()} providers={[codex]} onSettings={() => {}} onHandoff={onHandoff} onNew={onNew} />);
  await act(async () => { enter('/handoff codex'); });
  enter('/new');
  expect(onNew).not.toHaveBeenCalled();
  enter('/handoff codex');
  fireEvent.click(screen.getByLabelText('Session menu'));
  const handoff = screen.getByRole<HTMLButtonElement>('button', { name: 'Hand off to Codex' });
  expect(handoff.disabled).toBe(true);
  fireEvent.click(handoff);
  expect(request).toHaveBeenCalledOnce();
  await act(async () => { emit(done); });
  expect(onHandoff).toHaveBeenCalledExactlyOnceWith('c2');
});

test('a completion error uses the ctl error path even when the reply and completion arrive together', async () => {
  const emit = listenForHandoff();
  const onHandoff = vi.fn();
  const onSettings = vi.fn();
  let accept!: (reply: CtlReply) => void;
  vi.mocked(request).mockReturnValueOnce(new Promise(resolve => { accept = resolve; }));
  render(<Composer session={controlledSession()} providers={[codex]} onSettings={onSettings} onHandoff={onHandoff} />);
  enter('/handoff codex');
  await act(async () => {
    accept({ type: 'ctlReply', requestId: 1, ok: true });
    emit({ ...done, targetSessionId: null, error: 'cli-not-found', detail: 'codex' });
  });
  expect(screen.getByRole('alert').textContent).toContain('Codex');
  fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }));
  expect(onSettings).toHaveBeenCalledOnce();
  expect(onHandoff).not.toHaveBeenCalled();
});

test.each(['Stop', 'End session', 'Model'] as const)('a newer %s failure replaces an older hand-off failure', async command => {
  const emit = listenForHandoff();
  let refuse!: (reply: CtlReply) => void;
  const refusal = new Promise<CtlReply>(resolve => { refuse = resolve; });
  vi.mocked(request).mockImplementation(async message =>
    message.type === 'ctlHandoff' ? { type: 'ctlReply', requestId: 1, ok: true } : refusal);
  render(<Composer session={controlledSession({ status: 'running' })} providers={[codex]} onSettings={() => {}} />);
  if (command === 'Model') fireEvent.change(screen.getByLabelText(command), { target: { value: 'opus' } });
  await act(async () => { enter('/handoff codex'); });
  if (command === 'End session') fireEvent.click(screen.getByLabelText('Session menu'));
  if (command !== 'Model') fireEvent.click(screen.getByRole('button', { name: command }));
  await act(async () => { emit({ ...done, error: 'cli-not-found', detail: 'codex', targetSessionId: null }); });
  expect(screen.getByRole('alert').textContent).toContain('Codex CLI was not found.');
  expect(screen.getByRole('button', { name: 'Open Settings' })).toBeTruthy();
  await act(async () => { refuse({ type: 'ctlReply', requestId: 2, ok: false, error: 'busy' }); });
  expect(screen.getByRole('alert').textContent).toBe('The session is busy. Try again in a moment.');
  expect(screen.queryByRole('button', { name: 'Open Settings' })).toBeNull();
});

test('clearing an untouched failure or the last draft leaves no registry entry', () => {
  const { result } = renderHook(() => useComposerState());
  act(() => { result.current.setFailure('c1', null); });
  expect(result.current.sessions.size).toBe(0);
  act(() => { result.current.setDraft('c1', 'a draft'); });
  expect(result.current.sessions.get('c1')?.draft).toBe('a draft');
  act(() => { result.current.setDraft('c1', ''); });
  expect(result.current.sessions.size).toBe(0);
});

test('acceptance preserves text edited during the request', async () => {
  listenForHandoff();
  let accept!: (reply: CtlReply) => void;
  vi.mocked(request).mockReturnValueOnce(new Promise(resolve => { accept = resolve; }));
  render(<Composer session={controlledSession()} providers={[codex]} onSettings={() => {}} />);
  const box = enter('/handoff codex');
  fireEvent.change(box, { target: { value: 'new draft' } });
  await act(async () => { accept({ type: 'ctlReply', requestId: 1, ok: true }); });
  expect(box.value).toBe('new draft');
});

test('Enter sends ctlSend, Shift+Enter does not', async () => {
  render(<Composer session={controlledSession()} onSettings={() => {}} />);
  const box = screen.getByRole<HTMLTextAreaElement>('textbox');
  fireEvent.change(box, { target: { value: 'hello' } });
  fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
  expect(request).not.toHaveBeenCalled();
  fireEvent.keyDown(box, { key: 'Enter' });
  expect(request).toHaveBeenCalledWith({ type: 'ctlSend', sessionId: 'c1', text: 'hello' });
  await waitFor(() => expect(box.value).toBe(''));
});

test('an empty message is not sent', () => {
  render(<Composer session={controlledSession()} onSettings={() => {}} />);
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
  expect(request).not.toHaveBeenCalled();
});

test('bypass needs confirmation', () => {
  render(<Composer session={controlledSession()} onSettings={() => {}} />);
  fireEvent.change(screen.getByLabelText('Permissions'), { target: { value: 'bypass' } });
  expect(request).not.toHaveBeenCalled();
  expect(screen.getByRole('alertdialog')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(request).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Permissions'), { target: { value: 'bypass' } });
  fireEvent.click(screen.getByRole('button', { name: 'Turn on full auto' }));
  expect(request).toHaveBeenCalledWith({ type: 'ctlSet', sessionId: 'c1', permissionMode: 'bypass' });
});

test('capture dismisses full-auto confirmation without reopening it when capture finishes', () => {
  const session = controlledSession();
  const { rerender } = render(<Composer session={session} onSettings={() => {}} />);
  fireEvent.change(screen.getByLabelText('Permissions'), { target: { value: 'bypass' } });
  expect(screen.getByRole('alertdialog')).toBeTruthy();
  rerender(<Composer session={{ ...session, handoffPending: true }} onSettings={() => {}} />);
  expect(screen.queryByRole('alertdialog')).toBeNull();
  rerender(<Composer session={session} onSettings={() => {}} />);
  expect(screen.queryByRole('alertdialog')).toBeNull();
});

test.each(['Escape', 'outside click', 'End refusal'])('the session menu closes on %s', async dismissal => {
  render(<Composer session={controlledSession()} onSettings={() => {}} />);
  const summary = screen.getByLabelText('Session menu');
  const menu = summary.closest('details')!;
  fireEvent.click(summary);
  expect(menu.open).toBe(true);
  if (dismissal === 'Escape') fireEvent.keyDown(document, { key: 'Escape' });
  else if (dismissal === 'outside click') fireEvent.click(screen.getByRole('textbox'));
  else {
    vi.mocked(request).mockResolvedValueOnce({ type: 'ctlReply', requestId: 1, ok: false, error: 'busy' });
    fireEvent.click(screen.getByRole('button', { name: 'End session' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
  }
  expect(menu.open).toBe(false);
});

test('the menu escapes the dock and flips inside the viewport near its top-right edge', () => {
  const { container, unmount } = render(<div className="dock-panel"><Composer session={controlledSession()} onSettings={() => {}} /></div>);
  const trigger = screen.getByLabelText('Session menu');
  const anchor = new DOMRect(window.innerWidth - 40, 12, 24, 28);
  const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this === trigger) return anchor;
    if (this.classList.contains('cmenu-actions')) return new DOMRect(0, 0, 152, 78);
    return new DOMRect();
  });
  try {
    fireEvent.click(trigger);
    const end = screen.getByRole('button', { name: 'End session' });
    const menu = end.closest<HTMLElement>('.cmenu-actions')!;
    expect(menu.parentElement).toBe(document.body);
    expect(container.contains(menu)).toBe(false);
    expect(parseFloat(menu.style.left) + 152).toBe(anchor.right);
    expect(parseFloat(menu.style.top)).toBeGreaterThanOrEqual(anchor.bottom);
    expect(parseFloat(menu.style.top) + 78).toBeLessThanOrEqual(window.innerHeight);
    unmount();
    expect(menu.isConnected).toBe(false);
  } finally {
    bounds.mockRestore();
  }
});

test.each(['scroll', 'panel resize'])('the portaled menu follows its visible trigger on %s', event => {
  let resized: ResizeObserverCallback;
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: ResizeObserverCallback) { resized = callback; }
    observe() {}
    disconnect() {}
  });
  try {
    const { container } = render(<div className="dock-panel"><Composer session={controlledSession()} onSettings={() => {}} /></div>);
    const dock = container.querySelector('.dock-panel')!;
    const trigger = screen.getByLabelText('Session menu');
    vi.spyOn(dock, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 300, 400));
    const bounds = vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 300, 24, 28));

    fireEvent.click(trigger);
    const menu = screen.getByRole('button', { name: 'End session' }).closest<HTMLElement>('.cmenu-actions')!;
    const initialTop = parseFloat(menu.style.top);
    bounds.mockReturnValue(new DOMRect(40, 280, 24, 28));
    if (event === 'panel resize') act(() => resized([], {} as ResizeObserver));
    else fireEvent.scroll(dock);

    expect(menu.isConnected).toBe(true);
    expect(parseFloat(menu.style.top)).toBe(initialTop - 20);

    bounds.mockReturnValue(new DOMRect(40, 450, 24, 28));
    fireEvent.scroll(dock);
    expect(menu.isConnected).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('the portaled menu closes on window resize', () => {
  render(<Composer session={controlledSession()} onSettings={() => {}} />);
  fireEvent.click(screen.getByLabelText('Session menu'));
  expect(screen.getByRole('button', { name: 'End session' })).toBeTruthy();
  fireEvent.resize(window);
  expect(screen.queryByRole('button', { name: 'End session' })).toBeNull();
});

test('Tab reaches the portaled actions and Escape returns focus to the trigger', () => {
  render(<Composer session={controlledSession()} onSettings={() => {}} />);
  const trigger = screen.getByLabelText('Session menu');
  trigger.focus();
  fireEvent.click(trigger);
  fireEvent.keyDown(trigger, { key: 'Tab' });
  const end = screen.getByRole('button', { name: 'End session' });
  expect(document.activeElement).toBe(end);
  fireEvent.keyDown(end, { key: 'Escape' });
  expect(document.activeElement).toBe(trigger);
  expect(screen.queryByRole('button', { name: 'End session' })).toBeNull();
});

test('model and effort changes send ctlSet', () => {
  render(<Composer session={controlledSession()} onSettings={() => {}} />);
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'opus' } });
  expect(request).toHaveBeenCalledWith({ type: 'ctlSet', sessionId: 'c1', model: 'opus' });
  fireEvent.change(screen.getByLabelText('Effort'), { target: { value: 'low' } });
  expect(request).toHaveBeenCalledWith({ type: 'ctlSet', sessionId: 'c1', effort: 'low' });
});

test('Stop visible only while running or waiting', () => {
  const { rerender } = render(<Composer session={controlledSession({ status: 'idle' })} onSettings={() => {}} />);
  expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  rerender(<Composer session={controlledSession({ status: 'running' })} onSettings={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
  expect(request).toHaveBeenCalledWith({ type: 'ctlInterrupt', sessionId: 'c1' });
  rerender(<Composer session={controlledSession({ status: 'waiting' })} onSettings={() => {}} />);
  expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy();
});

test('Restart on error, End session in the menu, errors are shown', async () => {
  vi.mocked(request).mockResolvedValueOnce({ type: 'ctlReply', requestId: 1, ok: false, error: 'busy' });
  const { rerender } = render(<Composer session={controlledSession({ status: 'error' })} onSettings={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Restart' }));
  expect(request).toHaveBeenCalledWith({ type: 'ctlRestart', sessionId: 'c1' });
  await screen.findByRole('alert');
  rerender(<Composer session={controlledSession()} onSettings={() => {}} />);
  fireEvent.click(screen.getByLabelText('Session menu'));
  fireEvent.click(screen.getByRole('button', { name: 'End session' }));
  expect(request).toHaveBeenCalledWith({ type: 'ctlEnd', sessionId: 'c1' });
});

test('after a timeout the text is not restored (it may have been sent)', async () => {
  vi.mocked(request).mockRejectedValueOnce(new Error('timeout'));
  render(<Composer session={controlledSession()} onSettings={() => {}} />);
  const box = screen.getByRole<HTMLTextAreaElement>('textbox');
  fireEvent.change(box, { target: { value: 'hello' } });
  fireEvent.keyDown(box, { key: 'Enter' });
  await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
  expect(box.value).toBe('');
});

test('a refused send restores the text', async () => {
  vi.mocked(request).mockResolvedValueOnce({ type: 'ctlReply', requestId: 1, ok: false, error: 'busy' });
  render(<Composer session={controlledSession()} onSettings={() => {}} />);
  const box = screen.getByRole<HTMLTextAreaElement>('textbox');
  fireEvent.change(box, { target: { value: 'hello' } });
  fireEvent.keyDown(box, { key: 'Enter' });
  await waitFor(() => expect(box.value).toBe('hello'));
});

test('a message over the core limit cannot be sent', () => {
  render(<Composer session={controlledSession()} onSettings={() => {}} />);
  const box = screen.getByRole<HTMLTextAreaElement>('textbox');
  fireEvent.change(box, { target: { value: 'x'.repeat(200_001) } });
  expect(screen.getByRole('alert').textContent).toContain('200000');
  expect(screen.getByRole('button', { name: 'Send' }).hasAttribute('disabled')).toBe(true);
  fireEvent.keyDown(box, { key: 'Enter' });
  expect(request).not.toHaveBeenCalled();
});

test('effort hidden when provider has none', () => {
  render(<Composer session={controlledSession({ provider: 'agy', efforts: [], effort: null })} onSettings={() => {}} />);
  expect(screen.queryByLabelText('Effort')).toBeNull();
  expect(screen.getByText('Effort not available for agy')).toBeTruthy();
});

test('codex disables acceptEdits', () => {
  const codex = controlledSession({
    provider: 'codex',
    capabilities: { permissionModes: ['ask', 'bypass'], liveModel: true, liveEffort: true, livePermissionMode: true, allowSession: true, chooseSessionId: false },
  });
  render(<Composer session={codex} onSettings={() => {}} />);
  const select = screen.getByLabelText<HTMLSelectElement>('Permissions');
  const acceptEdits = select.querySelector<HTMLOptionElement>('option[value="acceptEdits"]')!;
  const plan = select.querySelector<HTMLOptionElement>('option[value="plan"]')!;
  const bypass = select.querySelector<HTMLOptionElement>('option[value="bypass"]')!;
  expect(acceptEdits.disabled).toBe(true);
  expect(acceptEdits.title).toBe('Not available for Codex');
  expect(plan.disabled).toBe(true);
  expect(bypass.disabled).toBe(false);
});

test('send is primary and stop is danger while running', () => {
  render(<Composer session={controlledSession({ status: 'running' })} onSettings={() => {}} />);
  expect(screen.getByRole('button', { name: 'Send' }).classList.contains('primary')).toBe(true);
  expect(screen.getByRole('button', { name: 'Stop' }).classList.contains('btn-danger')).toBe(true);
});
