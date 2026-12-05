// @vitest-environment jsdom
import { useReducer } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { LanguageContext } from '../i18n';
import { createEditState, makeEditReducer } from './editModel';
import { bundledCatalog } from './floor';
import { templateLayout } from './layout';
import { OfficeEditor } from './OfficeEditor';

const reduce = makeEditReducer(bundledCatalog);
const layout = templateLayout({ providers: ['claude'], roleIds: [] }, bundledCatalog);

function Harness({ lang = 'en' as const }: { lang?: 'en' | 'tr' }) {
  const [state, dispatch] = useReducer(reduce, layout, createEditState);
  return <LanguageContext.Provider value={lang}>
    <OfficeEditor state={state} dispatch={dispatch} catalog={bundledCatalog} onSave={vi.fn()} onCancel={vi.fn()} onReset={vi.fn()}
      saving={false} error={null} />
  </LanguageContext.Provider>;
}

afterEach(cleanup);

test('palette lists every furniture kind and paint from the catalog', () => {
  render(<Harness />);
  const furniture = screen.getByRole('list', { name: 'Furniture' });
  expect(within(furniture).getAllByRole('button').map(button => button.textContent))
    .toEqual(Object.values(bundledCatalog.furniture).map(def => def.names.en));
  const paints = Object.values(bundledCatalog.paints);
  for (const kind of ['floor', 'wall'] as const) {
    const list = screen.getByRole('list', { name: kind === 'floor' ? 'Floor paints' : 'Wall paints' });
    expect(within(list).getAllByRole('button').map(button => button.getAttribute('aria-label')))
      .toEqual(paints.filter(paint => paint.kind === kind).map(paint => paint.names.en));
  }
});

test('pack names use tr when present', () => {
  render(<Harness lang="tr" />);
  const furniture = screen.getByRole('list', { name: 'Mobilya' });
  expect(within(furniture).getAllByRole('button').map(button => button.textContent))
    .toEqual(Object.values(bundledCatalog.furniture).map(def => def.names.tr ?? def.names.en));
});

test('undo and redo buttons follow history', () => {
  const dispatch = vi.fn();
  const view = (state: ReturnType<typeof createEditState>) => <OfficeEditor state={state} dispatch={dispatch} catalog={bundledCatalog}
    onSave={vi.fn()} onCancel={vi.fn()} onReset={vi.fn()} saving={false} error={null} />;
  const buttons = () => ['Undo', 'Redo'].map(name => (screen.getByRole('button', { name }) as HTMLButtonElement).disabled);
  const start = createEditState(layout);
  const { rerender } = render(view(start));
  expect(buttons()).toEqual([true, true]);
  const deleted = reduce(start, { type: 'delete', id: 'plant' });
  rerender(view(deleted));
  expect(buttons()).toEqual([false, true]);
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
  expect(dispatch).toHaveBeenLastCalledWith({ type: 'undo' });
  rerender(view(reduce(deleted, { type: 'undo' })));
  expect(buttons()).toEqual([true, false]);
  fireEvent.click(screen.getByRole('button', { name: 'Redo' }));
  expect(dispatch).toHaveBeenLastCalledWith({ type: 'redo' });
});
