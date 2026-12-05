import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ProviderInfo } from '@shared/types';
import { request } from '../coreStore';
import type { CtlReply } from '../coreStore';
import { NewSession } from './NewSession';

vi.mock('../coreStore', () => ({ request: vi.fn() }));

const createReply = { type: 'ctlReply', requestId: 1, ok: true, sessionId: 'c9' } as const;
const pendingList = new Promise<CtlReply>(() => {});
const mockRequest = vi.mocked(request);

beforeEach(() => {
  mockRequest.mockImplementation(message => message.type === 'ctlModelList' ? pendingList : Promise.resolve(createReply));
});
afterEach(() => { cleanup(); vi.resetAllMocks(); delete (window as { core?: unknown }).core; });

const providers: ProviderInfo[] = [
  {
    provider: 'claude', available: true, efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    capabilities: { permissionModes: ['ask', 'acceptEdits', 'plan', 'bypass'], liveModel: true, liveEffort: false, livePermissionMode: true, allowSession: true, chooseSessionId: true },
  },
  {
    provider: 'codex', available: true, efforts: ['low', 'medium', 'high', 'xhigh'],
    capabilities: { permissionModes: ['ask', 'bypass'], liveModel: true, liveEffort: true, livePermissionMode: true, allowSession: true, chooseSessionId: false },
  },
  {
    provider: 'agy', available: true, efforts: ['low', 'medium', 'high', 'xhigh'],
    capabilities: { permissionModes: ['ask', 'acceptEdits', 'plan', 'bypass'], liveModel: true, liveEffort: true, livePermissionMode: true, allowSession: false, chooseSessionId: false },
  },
];

const props = { connected: true, providers, onClose: () => {}, onSettings: () => {} };

test('no provider shows the setup empty state', () => {
  const onSetup = vi.fn();
  render(<NewSession {...props} enabledProviders={{ claude: false, codex: false, agy: false }} onCreated={vi.fn()} onSetup={onSetup} />);
  expect(screen.getByText('No provider enabled')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Open setup' }));
  expect(onSetup).toHaveBeenCalledOnce();
});

test('no provider focuses the setup action', () => {
  render(<NewSession {...props} enabledProviders={{ claude: false, codex: false, agy: false }} onCreated={vi.fn()} onSetup={vi.fn()} />);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Open setup' }));
});

test('no provider without setup offers Open Settings', () => {
  const onSettings = vi.fn();
  render(<NewSession {...props} enabledProviders={{ claude: false, codex: false, agy: false }} onCreated={vi.fn()} onSettings={onSettings} />);
  const action = screen.getByRole('button', { name: 'Open Settings' });
  expect(document.activeElement).toBe(action);
  fireEvent.click(action);
  expect(onSettings).toHaveBeenCalledOnce();
});

test('keeps the initial folder captured when the dialog opens', async () => {
  const onCreated = vi.fn();
  const { rerender } = render(<NewSession {...props} initialCwd="/work/first" onCreated={onCreated} />);
  const folder = screen.getByLabelText<HTMLInputElement>('Folder');
  expect(folder.value).toBe('/work/first');
  fireEvent.change(folder, { target: { value: '/work/edited' } });
  rerender(<NewSession {...props} initialCwd="/work/second" onCreated={onCreated} />);
  expect(folder.value).toBe('/work/edited');
  fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ type: 'ctlCreate', cwd: '/work/edited' }));
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith('c9'));
});

test('a model with a leading dash is rejected client-side', () => {
  render(<NewSession {...props} onCreated={() => {}} />);
  fireEvent.change(screen.getByLabelText(/^Folder/), { target: { value: 'C:/work/demo' } });
  fireEvent.change(modelInput(), { target: { value: '--evil' } });
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Start session' }).hasAttribute('disabled')).toBe(true);
  expect(request).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'ctlCreate' }));
});

test('does not call onCreated after the dialog unmounted', async () => {
  let resolve: (v: CtlReply) => void = () => {};
  mockRequest.mockImplementation(message => message.type === 'ctlCreate'
    ? new Promise(r => { resolve = r; }) : pendingList);
  const onCreated = vi.fn();
  const { unmount } = render(<NewSession {...props} onCreated={onCreated} />);
  fireEvent.change(screen.getByLabelText(/^Folder/), { target: { value: 'C:/work/demo' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
  unmount();
  await act(async () => { resolve({ type: 'ctlReply', requestId: 1, ok: true, sessionId: 'c9' }); });
  expect(onCreated).not.toHaveBeenCalled();
});

test('Browse is disabled while a folder dialog is open', async () => {
  let resolve: (v: string | null) => void = () => {};
  (window as { core?: unknown }).core = { pickFolder: () => new Promise<string | null>(r => { resolve = r; }) };
  render(<NewSession {...props} onCreated={() => {}} />);
  const browse = screen.getByRole('button', { name: 'Browse…' });
  fireEvent.click(browse);
  await waitFor(() => expect(browse.hasAttribute('disabled')).toBe(true));
  await act(async () => { resolve('C:/picked'); });
  expect(browse.hasAttribute('disabled')).toBe(false);
  expect(screen.getByLabelText<HTMLInputElement>(/^Folder/).value).toBe('C:/picked');
});

test('unavailable provider disabled with settings link', () => {
  const onSettings = vi.fn();
  const list = providers.map(p => (p.provider === 'codex' ? { ...p, available: false } : p));
  render(<NewSession {...props} providers={list} onSettings={onSettings} onCreated={() => {}} />);
  const codex = screen.getByRole<HTMLButtonElement>('button', { name: 'Codex' });
  expect(codex.disabled).toBe(true);
  expect(screen.getByText(/Not found — set the path in Settings/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }));
  expect(onSettings).toHaveBeenCalledTimes(1);
});

test('unsupported modes disabled', () => {
  render(<NewSession {...props} onCreated={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
  const select = screen.getByLabelText<HTMLSelectElement>('Permissions');
  const acceptEdits = select.querySelector<HTMLOptionElement>('option[value="acceptEdits"]')!;
  const plan = select.querySelector<HTMLOptionElement>('option[value="plan"]')!;
  const ask = select.querySelector<HTMLOptionElement>('option[value="ask"]')!;
  expect(acceptEdits.disabled).toBe(true);
  expect(acceptEdits.title).toBe('Not available for Codex');
  expect(plan.disabled).toBe(true);
  expect(plan.title).toBe('Not available for Codex');
  expect(ask.disabled).toBe(false);
});

test('sends ctlCreate with provider', async () => {
  const onCreated = vi.fn();
  render(<NewSession {...props} onCreated={onCreated} />);
  fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
  fireEvent.change(screen.getByLabelText(/^Folder/), { target: { value: 'C:/work/demo' } });
  fireEvent.change(screen.getByLabelText('Effort'), { target: { value: 'medium' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
  expect(request).toHaveBeenCalledWith({
    type: 'ctlCreate', provider: 'codex', cwd: 'C:/work/demo', model: null, effort: 'medium', permissionMode: 'ask',
  });
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith('c9'));
});

const models = [
  { value: 'test-model', label: 'Test Model', efforts: ['low', 'high'], isDefault: true },
  { value: 'test-mini', label: 'Test Mini', efforts: ['low'] },
  { value: 'test-fast', label: 'Test Fast' },
];
const catalog: CtlReply = {
  type: 'ctlReply', requestId: 2, ok: true, models, modelSource: 'live', modelsAt: 1,
};

function modelInput() {
  return screen.getByRole<HTMLInputElement>('combobox', { name: /^Model/ });
}

function modelToggle() {
  return screen.getByRole<HTMLButtonElement>('button', { name: 'Show model options' });
}

function modelOptions() {
  return within(screen.getByRole('listbox')).getAllByRole('option');
}

test('the toggle opens all catalog options for Codex and agy', async () => {
  mockRequest.mockImplementation(async message => message.type === 'ctlModelList' && message.provider === 'agy'
    ? { ...catalog, modelSource: 'cache' } : catalog);
  render(<NewSession {...props} onCreated={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
  await screen.findByText('From the CLI');
  expect(screen.queryByRole('listbox')).toBeNull();
  fireEvent.click(modelToggle());
  expect(modelInput().getAttribute('aria-expanded')).toBe('true');
  const options = modelOptions();
  expect(options).toHaveLength(models.length);
  models.forEach(({ value, label }, index) => {
    expect(within(options[index]).getByText(label)).toBeTruthy();
    expect(within(options[index]).getByText(value)).toBeTruthy();
  });
  expect(within(options[0]).getByText('default')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'agy' }));
  await screen.findByText(/^Saved list, /);
  expect(screen.queryByRole('listbox')).toBeNull();
  fireEvent.click(modelToggle());
  expect(modelOptions()).toHaveLength(models.length);
});

test('typing filters options case-insensitively by label or id', async () => {
  mockRequest.mockResolvedValue(catalog);
  render(<NewSession {...props} onCreated={() => {}} />);
  await screen.findByText('From the CLI');
  modelInput().focus();
  fireEvent.change(modelInput(), { target: { value: 'TEST mINI' } });
  expect(modelOptions()).toEqual([screen.getByRole('option', { name: 'Test Mini test-mini' })]);
  fireEvent.change(modelInput(), { target: { value: 'TEST-Fast' } });
  expect(modelOptions()).toEqual([screen.getByRole('option', { name: 'Test Fast test-fast' })]);
  fireEvent.change(modelInput(), { target: { value: 'CustomModel' } });
  expect(screen.queryByRole('listbox')).toBeNull();
});

test('arrow keys activate options and Enter fills the model without submitting', async () => {
  mockRequest.mockResolvedValue(catalog);
  render(<NewSession {...props} initialCwd="/work/demo" onCreated={() => {}} />);
  await screen.findByText('From the CLI');
  const input = modelInput();
  fireEvent.click(modelToggle());
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  expect(input.getAttribute('aria-activedescendant')).toBe(modelOptions()[0].id);
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  expect(within(screen.getByRole('listbox')).getByRole('option', { selected: true })).toBe(modelOptions()[1]);
  fireEvent.keyDown(input, { key: 'ArrowUp' });
  expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
  expect(input.value).toBe('test-model');
  expect(input.getAttribute('aria-expanded')).toBe('false');
  expect(request).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'ctlCreate' }));
});

test('Enter closes an open list without a highlight and allows implicit form submission', async () => {
  mockRequest.mockImplementation(async message => message.type === 'ctlModelList' ? catalog : createReply);
  const onCreated = vi.fn();
  render(<NewSession {...props} initialCwd="/work/demo" onCreated={onCreated} />);
  await screen.findByText('From the CLI');
  const input = modelInput();
  input.focus();
  fireEvent.change(input, { target: { value: 'TEST-Model' } });
  expect(modelOptions()).toHaveLength(1);
  expect(input.getAttribute('aria-activedescendant')).toBeNull();
  expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(true);
  expect(screen.queryByRole('listbox')).toBeNull();
  // JSDOM does not perform the browser's implicit click on the submit button.
  fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ type: 'ctlCreate', model: 'TEST-Model' }));
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith('c9'));
});

test('keyboard navigation highlights each option when model values repeat', async () => {
  mockRequest.mockResolvedValue({ ...catalog, models: [models[0], { ...models[0], label: 'Alternate label' }, models[1]] });
  render(<NewSession {...props} onCreated={() => {}} />);
  await screen.findByText('From the CLI');
  fireEvent.click(modelToggle());
  const input = modelInput();
  const options = modelOptions();
  for (const option of options) {
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe(option.id);
    expect(within(screen.getByRole('listbox')).getByRole('option', { selected: true })).toBe(option);
  }
});

test('Escape closes the model list before the dialog', async () => {
  mockRequest.mockResolvedValue(catalog);
  const onEscape = vi.fn();
  render(<div onKeyDown={event => { if (event.key === 'Escape') onEscape(); }}>
    <NewSession {...props} onCreated={() => {}} />
  </div>);
  await screen.findByText('From the CLI');
  fireEvent.click(modelToggle());
  fireEvent.keyDown(modelInput(), { key: 'Escape' });
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(onEscape).not.toHaveBeenCalled();
  fireEvent.keyDown(modelInput(), { key: 'Escape' });
  expect(onEscape).toHaveBeenCalledTimes(1);
});

test('moving focus to another field dismisses the list and leaves Escape to the dialog', async () => {
  mockRequest.mockResolvedValue(catalog);
  const onEscape = vi.fn();
  render(<div onKeyDown={event => { if (event.key === 'Escape') onEscape(); }}>
    <NewSession {...props} onCreated={() => {}} />
  </div>);
  await screen.findByText('From the CLI');
  fireEvent.click(modelToggle());
  const input = modelInput();
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  const folder = screen.getByLabelText<HTMLInputElement>('Folder');
  act(() => folder.focus());
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(input.getAttribute('aria-activedescendant')).toBeNull();
  fireEvent.keyDown(folder, { key: 'Escape' });
  expect(onEscape).toHaveBeenCalledTimes(1);
});

test('Tab and outside clicks dismiss the list, and clicking an option selects it', async () => {
  mockRequest.mockResolvedValue(catalog);
  render(<NewSession {...props} onCreated={() => {}} />);
  await screen.findByText('From the CLI');
  fireEvent.click(modelToggle());
  expect(fireEvent.keyDown(modelInput(), { key: 'Tab' })).toBe(true);
  expect(screen.queryByRole('listbox')).toBeNull();
  fireEvent.click(modelToggle());
  fireEvent.click(screen.getByLabelText('Folder'));
  expect(screen.queryByRole('listbox')).toBeNull();
  fireEvent.click(modelToggle());
  fireEvent.click(modelOptions()[1]);
  expect(modelInput().value).toBe('test-mini');
  expect(screen.queryByRole('listbox')).toBeNull();
});

test.each([
  { value: 'TEST-Model', matches: true },
  { value: 'My-CustomModel ', matches: false },
])('sends the model exactly as typed ($value)', async ({ value, matches }) => {
  mockRequest.mockImplementation(async message => message.type === 'ctlModelList' ? catalog : createReply);
  const onCreated = vi.fn();
  render(<NewSession {...props} initialCwd="/work/demo" onCreated={onCreated} />);
  fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
  await screen.findByText('From the CLI');
  fireEvent.change(modelInput(), { target: { value } });
  if (matches) expect(modelOptions()).toHaveLength(1);
  else expect(screen.queryByRole('listbox')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ type: 'ctlCreate', model: value }));
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith('c9'));
});

test('a late model reply for another provider is ignored', async () => {
  let resolve: (v: CtlReply) => void = () => {};
  const codexList = new Promise<CtlReply>(r => { resolve = r; });
  const agyModel = { value: 'test-agy', label: 'Test Antigravity' };
  mockRequest.mockImplementation(message => {
    if (message.type !== 'ctlModelList' || message.provider === 'claude') return pendingList;
    if (message.provider === 'codex') return codexList;
    return Promise.resolve({ ...catalog, models: [agyModel], modelSource: 'cache' });
  });
  render(<NewSession {...props} onCreated={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
  fireEvent.click(screen.getByRole('button', { name: 'agy' }));
  await screen.findByText(/^Saved list, /);
  await act(async () => { resolve(catalog); });
  fireEvent.click(modelToggle());
  expect(modelOptions()).toEqual([screen.getByRole('option', { name: 'Test Antigravity test-agy' })]);
  expect(screen.queryByText('From the CLI')).toBeNull();
});

test('an out-of-range cache timestamp leaves the model list usable', async () => {
  mockRequest.mockResolvedValue({ ...catalog, modelSource: 'cache', modelsAt: 8_640_000_000_000_001 });
  await act(async () => { render(<NewSession {...props} onCreated={() => {}} />); });
  expect(screen.getByRole('status').textContent).toBe('Saved list');
  fireEvent.click(modelToggle());
  expect(modelOptions()).toHaveLength(models.length);
});

test('list failure keeps free text and shows the none hint', async () => {
  mockRequest.mockImplementation(async message => {
    if (message.type !== 'ctlModelList') return createReply;
    if (message.refresh) throw new Error('timeout');
    return { type: 'ctlReply', requestId: 2, ok: false, error: 'cli-not-found', detail: 'codex' };
  });
  const onCreated = vi.fn();
  render(<NewSession {...props} initialCwd="/work/demo" onCreated={onCreated} />);
  fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
  const none = 'No list available — type a model name';
  await screen.findByText(none);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh model list' }));
  expect(screen.getByText('Loading model list…')).toBeTruthy();
  await screen.findByText(none);
  expect(modelToggle().disabled).toBe(true);
  expect(screen.queryByRole('listbox')).toBeNull();
  fireEvent.change(modelInput(), { target: { value: 'CustomModel' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ type: 'ctlCreate', model: 'CustomModel' }));
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith('c9'));
});

test('refresh asks core with refresh: true', async () => {
  let resolve: (v: CtlReply) => void = () => {};
  const refreshed = new Promise<CtlReply>(r => { resolve = r; });
  mockRequest.mockImplementation(message => message.type === 'ctlModelList' && message.refresh
    ? refreshed : Promise.resolve(catalog));
  render(<NewSession {...props} onCreated={() => {}} />);
  await screen.findByText('From the CLI');
  const refresh = screen.getByRole<HTMLButtonElement>('button', { name: 'Refresh model list' });
  fireEvent.click(refresh);
  expect(request).toHaveBeenCalledWith({ type: 'ctlModelList', provider: 'claude', refresh: true });
  expect(refresh.disabled).toBe(true);
  await act(async () => { resolve(catalog); });
  expect(refresh.disabled).toBe(false);
});

test('model efforts narrow the effort select', async () => {
  mockRequest.mockResolvedValue(catalog);
  render(<NewSession {...props} onCreated={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
  await screen.findByText('From the CLI');
  const effort = screen.getByLabelText<HTMLSelectElement>('Effort');
  fireEvent.change(effort, { target: { value: 'medium' } });
  fireEvent.change(modelInput(), { target: { value: 'test-model' } });
  expect(Array.from(effort.options, option => option.value)).toEqual(['', 'low', 'high']);
  expect(effort.value).toBe('');
  fireEvent.change(modelInput(), { target: { value: 'test-fast' } });
  expect(Array.from(effort.options, option => option.value)).toEqual(['', 'low', 'medium', 'high', 'xhigh']);
  expect(effort.value).toBe('');
});

test('model efforts exclude values the provider does not accept at creation', async () => {
  const model = { ...models[0], efforts: ['low', 'high', 'ultra'] };
  mockRequest.mockResolvedValue({ ...catalog, models: [model] });
  render(<NewSession {...props} onCreated={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
  await screen.findByText('From the CLI');
  fireEvent.change(modelInput(), { target: { value: model.value } });
  const effort = screen.getByLabelText<HTMLSelectElement>('Effort');
  expect(Array.from(effort.options, option => option.value)).toEqual(['', 'low', 'high']);
});

test('create error is an alert', async () => {
  mockRequest.mockImplementation(async (message) => message.type === 'ctlCreate'
    ? { type: 'ctlReply', requestId: 1, ok: false, error: 'busy' } : pendingList);
  const { container } = render(<NewSession {...props} initialCwd="/work/demo" onCreated={() => {}} />);
  fireEvent.submit(container.querySelector('form')!);
  const alert = await screen.findByRole('alert');
  expect(alert.classList.contains('state-error')).toBe(true);
});
