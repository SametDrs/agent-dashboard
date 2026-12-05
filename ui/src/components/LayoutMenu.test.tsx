import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { requestLayout } from '../coreStore';
import { LanguageContext } from '../i18n';
import { LayoutMenu } from './LayoutMenu';

vi.mock('../coreStore', () => ({ requestLayout: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test('save as, rename and delete round-trip with localized errors', async () => {
  const doc = { v: 1 as const, dock: {} };
  const loaded = { id: 'layout-1', name: 'Focus', updatedAt: 1 };
  for (const strings of [
    { language: 'en', menu: 'Layout', saveAs: 'Save as…', name: 'Layout name', save: 'Save', rename: 'Rename', delete: 'Delete',
      taken: 'A layout with this name already exists.', invalid: 'Enter a layout name of 1–64 characters without control characters.' },
    { language: 'tr', menu: 'Yerleşim', saveAs: 'Farklı kaydet…', name: 'Yerleşim adı', save: 'Kaydet', rename: 'Yeniden adlandır', delete: 'Sil',
      taken: 'Bu adda bir yerleşim zaten var.', invalid: 'Kontrol karakteri içermeyen 1–64 karakterlik bir yerleşim adı girin.' },
  ] as const) {
    const props = {
      ready: true, connected: true, closedPanels: ['office' as const], getDoc: () => doc,
      onLoad: vi.fn(), onTemplate: vi.fn(), onReset: vi.fn(), onReveal: vi.fn(), onSaved: vi.fn(), onDeleted: vi.fn(),
    };
    function view(layouts: typeof loaded[] = []) {
      return <LanguageContext.Provider value={strings.language}>
        <LayoutMenu {...props} layouts={layouts} loadedLayout={layouts[0]} />
      </LanguageContext.Provider>;
    }
    const app = render(view());
    const trigger = screen.getByRole('button', { name: strings.menu });
    fireEvent.click(trigger);
    expect(screen.queryByRole('button', { name: strings.save })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: strings.saveAs }));
    const dialog = within(screen.getByRole('dialog'));
    const name = dialog.getByRole('textbox', { name: strings.name });
    fireEvent.change(name, { target: { value: 'Focus' } });
    vi.mocked(requestLayout).mockResolvedValueOnce({ type: 'ctlReply', requestId: 1, ok: false, error: 'layout-name-taken' });
    fireEvent.click(dialog.getByRole('button', { name: strings.save }));
    expect((await dialog.findByRole('alert')).textContent).toBe(strings.taken);
    expect(requestLayout).toHaveBeenLastCalledWith({ type: 'ctlLayoutSave', id: null, name: 'Focus', doc });
    vi.mocked(requestLayout).mockResolvedValueOnce({ type: 'ctlReply', requestId: 2, ok: true, layoutId: loaded.id });
    fireEvent.click(dialog.getByRole('button', { name: strings.save }));
    await screen.findByRole('button', { name: strings.menu });
    expect(props.onSaved).toHaveBeenCalledWith(loaded.id, doc);
    app.rerender(view([loaded]));
    fireEvent.click(trigger);
    vi.mocked(requestLayout).mockResolvedValueOnce({ type: 'ctlReply', requestId: 3, ok: true, layoutId: loaded.id });
    fireEvent.click(screen.getByRole('button', { name: strings.save }));
    expect(requestLayout).toHaveBeenLastCalledWith({ type: 'ctlLayoutSave', id: loaded.id, name: 'Focus', doc });
    await waitFor(() => expect(trigger.getAttribute('aria-expanded')).toBe('false'));
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: strings.rename }));
    const rename = within(screen.getByRole('dialog'));
    const newName = rename.getByRole('textbox', { name: strings.name });
    fireEvent.change(newName, { target: { value: '' } });
    vi.mocked(requestLayout).mockResolvedValueOnce({ type: 'ctlReply', requestId: 4, ok: false, error: 'layout-name-invalid' });
    fireEvent.click(rename.getByRole('button', { name: strings.rename }));
    expect((await rename.findByRole('alert')).textContent).toBe(strings.invalid);
    fireEvent.change(newName, { target: { value: 'Review' } });
    vi.mocked(requestLayout).mockResolvedValueOnce({ type: 'ctlReply', requestId: 5, ok: true });
    fireEvent.click(rename.getByRole('button', { name: strings.rename }));
    await screen.findByRole('button', { name: strings.menu });
    expect(requestLayout).toHaveBeenLastCalledWith({ type: 'ctlLayoutRename', id: loaded.id, name: 'Review' });
    app.rerender(view([{ ...loaded, name: 'Review' }]));
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: strings.delete }));
    expect(requestLayout).toHaveBeenLastCalledWith({ type: 'ctlLayoutRename', id: loaded.id, name: 'Review' });
    const confirm = within(screen.getByRole('dialog'));
    vi.mocked(requestLayout).mockResolvedValueOnce({ type: 'ctlReply', requestId: 6, ok: true });
    fireEvent.click(confirm.getByRole('button', { name: strings.delete }));
    await screen.findByRole('button', { name: strings.menu });
    expect(requestLayout).toHaveBeenLastCalledWith({ type: 'ctlLayoutDelete', id: loaded.id });
    expect(props.onDeleted).toHaveBeenCalledWith(loaded.id);
    app.unmount();
  }
});

test('a pending editor keeps keyboard focus and returns it to the name field on failure', async () => {
  const doc = { v: 1 as const, dock: {} };
  let reply!: (value: Awaited<ReturnType<typeof requestLayout>>) => void;
  vi.mocked(requestLayout).mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
  render(<LayoutMenu ready connected layouts={[]} closedPanels={[]} getDoc={() => doc}
    onLoad={vi.fn()} onTemplate={vi.fn()} onReset={vi.fn()} onReveal={vi.fn()} onSaved={vi.fn()} onDeleted={vi.fn()} />);
  const menu = screen.getByRole('button', { name: 'Layout' });
  fireEvent.click(menu);
  fireEvent.click(screen.getByRole('button', { name: 'Save as…' }));
  const dialog = screen.getByRole('dialog');
  const button = within(dialog).getByRole('button', { name: 'Save' });
  button.focus();
  fireEvent.click(button);
  expect(dialog.contains(document.activeElement)).toBe(true);
  expect(document.activeElement?.matches(':disabled')).toBe(false);
  fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
  expect(dialog.contains(document.activeElement)).toBe(true);
  reply({ type: 'ctlReply', requestId: 1, ok: false, error: 'layout-name-invalid' });
  await within(dialog).findByRole('alert');
  expect(document.activeElement).toBe(within(dialog).getByRole('textbox'));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(document.activeElement).toBe(menu);
});

test('puts load and save failures beside their respective action', async () => {
  const layout = { id: 'saved', name: 'Saved', updatedAt: 1 };
  vi.mocked(requestLayout).mockResolvedValueOnce({ type: 'ctlReply', requestId: 1, ok: false, error: 'layout-not-found' });
  render(<LayoutMenu ready connected layouts={[layout]} loadedLayout={layout} closedPanels={[]}
    getDoc={() => ({ v: 1, dock: {} })} onLoad={async () => 'layout.loadFailed' as const}
    onTemplate={vi.fn()} onReset={vi.fn()} onReveal={vi.fn()} onSaved={vi.fn()} onDeleted={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Layout' }));
  const row = screen.getByRole('group', { name: 'Saved' });
  const load = within(row).getByRole('button', { name: 'Saved' });
  fireEvent.click(load);
  expect(await within(row).findByRole('alert')).toBeTruthy();
  expect(document.activeElement).toBe(load);
  const save = screen.getByRole('button', { name: 'Save' });
  fireEvent.click(save);
  const alert = await screen.findByRole('alert');
  expect(save.parentElement?.contains(alert)).toBe(true);
  expect(document.activeElement).toBe(save);
});

test('layout error is an alert', async () => {
  const layout = { id: 'saved', name: 'Saved', updatedAt: 1 };
  render(<LayoutMenu ready connected layouts={[layout]} loadedLayout={layout} closedPanels={[]}
    getDoc={() => ({ v: 1, dock: {} })} onLoad={async () => 'layout.loadFailed' as const}
    onTemplate={vi.fn()} onReset={vi.fn()} onReveal={vi.fn()} onSaved={vi.fn()} onDeleted={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Layout' }));
  const row = screen.getByRole('group', { name: 'Saved' });
  fireEvent.click(within(row).getByRole('button', { name: 'Saved' }));
  const alert = await within(row).findByRole('alert');
  expect(alert.classList.contains('state-error')).toBe(true);
});
