// @vitest-environment jsdom
import { useReducer } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { OfficeLayout, RoleView } from '@shared/types';
import { createEditState, makeEditReducer, type EditState } from './editModel';
import { bundledCatalog } from './floor';
import { templateLayout, validateLayout } from './layout';
import { EditorInspector, FurnitureList } from './EditorInspector';
import { OfficeEditor } from './OfficeEditor';

const reduce = makeEditReducer(bundledCatalog);
const characters = ['p-claude', 'p-codex', 'a1', 'a2'];
function role(id: string, name: string, appearanceId: string | null = null): RoleView {
  return { id, name, provider: 'claude', model: null, effort: null, instructions: '', allowedTools: null, permissionMode: 'ask',
    workingFolder: 'shared', appearanceId, inactiveReason: null };
}
const roles = [role('coder', 'Coder'), role('tester', 'Tester', 'a2')];
const layout = templateLayout({ providers: ['claude', 'codex'], roleIds: ['coder', 'tester'], spares: 1 }, bundledCatalog);

let latest: EditState;
function Harness({ initial = layout, select = null as string | null, onPickIssue = vi.fn(), roleList = roles }:
  { initial?: OfficeLayout; select?: string | null; onPickIssue?: (issue: unknown) => void; roleList?: RoleView[] }) {
  const [state, dispatch] = useReducer(reduce, initial, layout => reduce(createEditState(layout), { type: 'select', id: select }));
  latest = state;
  return <EditorInspector state={state} dispatch={dispatch} catalog={bundledCatalog} roles={roleList} providers={['claude', 'codex']}
    characters={characters} issues={validateLayout(state.layout, bundledCatalog)} onPickIssue={onPickIssue} />;
}
const usedBy = () => screen.getByLabelText('Used by') as HTMLSelectElement;
const options = (select: HTMLSelectElement) => [...select.options].map(option => option.textContent);

afterEach(cleanup);

test('desk select lists spare, enabled mains and every role', () => {
  render(<Harness select="spare:0" />);
  expect([...usedBy().options].map(option => option.value)).toEqual(['spare', 'main:claude', 'main:codex', 'role:coder', 'role:tester']);
  expect(usedBy().value).toBe('spare');
});

test('assigning a role names the desk it moves from', () => {
  render(<Harness select="spare:0" />);
  const coderDesk = latest.layout.furniture.filter(item => bundledCatalog.furniture[item.kind]?.seat).findIndex(item => item.id === 'role:coder') + 1;
  expect(options(usedBy())).toContain(`Role – Coder (moves from desk ${coderDesk})`);
  fireEvent.change(usedBy(), { target: { value: 'role:coder' } });
  expect(latest.layout.furniture.find(item => item.id === 'spare:0')?.use).toBe('role:coder');
  expect(latest.layout.furniture.find(item => item.id === 'role:coder')?.use).toBeUndefined();
  expect(usedBy().value).toBe('role:coder');
});

test('deleted role shows unknown acts as spare', () => {
  render(<Harness select="role:tester" roleList={[roles[0]]} />);
  expect(usedBy().value).toBe('role:tester');
  expect(usedBy().selectedOptions[0].textContent).toBe('Unknown (acts as spare)');
  expect(screen.getByRole('status').textContent).toBe('Unknown (acts as spare)');
});

test('role without a desk shows the spare hint', () => {
  const initial = { ...layout, furniture: layout.furniture.filter(item => item.id !== 'role:coder') };
  render(<Harness initial={initial} select="spare:0" />);
  expect(screen.getByText(/Coder: no desk on this floor; agents of this role take a spare desk/)).toBeTruthy();
});

test('character select writes the override and Default removes it', () => {
  render(<Harness />);
  const select = screen.getByLabelText('Character for Main – Claude') as HTMLSelectElement;
  expect(select.value).toBe('');
  expect(options(select)).toEqual(['Default (provider default: p-claude)', ...characters]);
  fireEvent.change(select, { target: { value: 'a1' } });
  expect(latest.layout.appearances).toEqual({ 'main:claude': 'a1' });
  fireEvent.change(select, { target: { value: '' } });
  expect(latest.layout.appearances).toEqual({});
});

test('default row shows the role appearance when set', () => {
  render(<Harness />);
  expect((screen.getByLabelText('Character for Tester') as HTMLSelectElement).options[0].textContent).toBe('Default (role setting: a2)');
  expect((screen.getByLabelText('Character for Coder') as HTMLSelectElement).options[0].textContent).toBe('Default (automatic)');
});

test('issues list shows localized text and selects the item', () => {
  const door = layout.furniture.find(item => bundledCatalog.furniture[item.kind]?.door)!;
  const initial = { ...layout, furniture: layout.furniture.filter(item => item.id !== door.id) };
  const onPickIssue = vi.fn();
  render(<Harness initial={initial} onPickIssue={onPickIssue} />);
  const list = screen.getByRole('list', { name: 'Issues' });
  const issue = within(list).getByRole('button', { name: /The floor has no door/ });
  expect(issue.textContent).toContain('blocks saving');
  fireEvent.click(issue);
  expect(onPickIssue).toHaveBeenCalledWith(expect.objectContaining({ code: 'no-door' }));
});

test('blocking count matches validateLayout', () => {
  const door = layout.furniture.find(item => bundledCatalog.furniture[item.kind]?.door)!;
  const desk = layout.furniture.find(item => item.id === 'spare:0')!;
  const broken = { ...layout, furniture: [...layout.furniture.filter(item => item.id !== door.id),
    { ...desk, id: 'f-9', use: undefined }] };
  const blocking = validateLayout(broken, bundledCatalog).filter(issue => issue.blocking).length;
  expect(blocking).toBeGreaterThan(1);
  render(<OfficeEditor state={createEditState(broken)} dispatch={vi.fn()} catalog={bundledCatalog} onSave={vi.fn()} onCancel={vi.fn()}
    onReset={vi.fn()} saving={false} error={null} roles={roles} providers={['claude']} characters={characters} />);
  expect(screen.getByText(`Blocking issues: ${blocking}`)).toBeTruthy();
  expect(within(screen.getByRole('list', { name: 'Issues' })).getAllByRole('button').filter(button => button.textContent?.includes('blocks saving')))
    .toHaveLength(blocking);
});

test('hidden list has one button per furniture item', () => {
  const onSelect = vi.fn();
  render(<FurnitureList layout={layout} selectedId="spare:0" catalog={bundledCatalog} onSelect={onSelect} />);
  const buttons = within(screen.getByRole('list', { name: 'Floor furniture' })).getAllByRole('button');
  expect(buttons).toHaveLength(layout.furniture.length);
  const desk = layout.furniture.find(item => item.id === 'spare:0')!;
  const button = buttons.find(item => item.getAttribute('aria-pressed') === 'true')!;
  expect(button.textContent).toBe(`Desk · spare:0 (${desk.x}, ${desk.y}) ${desk.rot}°`);
  fireEvent.click(button);
  expect(onSelect).toHaveBeenCalledWith('spare:0');
});

test('a saved override missing from the atlas shows as unknown', () => {
  render(<Harness initial={{ ...layout, appearances: { 'main:claude': 'gone-1' } }} />);
  const select = screen.getByLabelText('Character for Main – Claude') as HTMLSelectElement;
  expect(select.value).toBe('gone-1');
  expect(select.selectedOptions[0].textContent).toBe('Unknown (gone-1)');
});

test('unused overrides are listed and can be removed', () => {
  render(<Harness initial={{ ...layout, appearances: { 'role:old': 'a1', 'main:agy': 'a2', 'main:claude': 'a1' } }} />);
  const list = screen.getByRole('list', { name: 'Unused overrides' });
  expect(within(list).getAllByRole('listitem')).toHaveLength(2);
  fireEvent.click(within(list).getByRole('button', { name: 'Remove override for role:old' }));
  expect(latest.layout.appearances).toEqual({ 'main:agy': 'a2', 'main:claude': 'a1' });
});

test('desk numbers skip desks out of bounds like the floor', () => {
  const desk = layout.furniture.find(item => item.id === 'spare:0')!;
  render(<Harness select="spare:0" />);
  const plain = screen.getByText(/^Desk \d+$/).textContent;
  cleanup();
  render(<Harness initial={{ ...layout, furniture: [{ ...desk, id: 'f-9', x: layout.cols + 2, use: undefined }, ...layout.furniture] }} select="spare:0" />);
  expect(screen.getByText(/^Desk \d+$/).textContent).toBe(plain);
});

test('an unknown kind can be deleted from the inspector', () => {
  render(<Harness initial={{ ...layout, furniture: [...layout.furniture, { id: 'f-9', kind: 'ghost', x: 3, y: 8, rot: 0 }] }} select="f-9" />);
  expect(screen.getByText('ghost')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Delete this item' }));
  expect(latest.layout.furniture.some(item => item.id === 'f-9')).toBe(false);
});
