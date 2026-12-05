import { useContext, useId } from 'react';
import type { CSSProperties } from 'react';
import type { OfficeDeskUse, OfficeFurniture, OfficeLayout, Provider, RoleView } from '@shared/types';
import { LanguageContext, useT } from '../i18n';
import type { FurnitureCatalog, FurnitureDef, Rect } from './atlas';
import atlasJson from './assets/atlas.json';
import type { EditAction, EditState } from './editModel';
import { placedInside, type LayoutIssue } from './layout';
import { providerName } from '../components/SessionGrid';

const atlasUrl = new URL('./assets/atlas.png', import.meta.url).href;
const characterRects = atlasJson.characters as Record<string, Record<string, Rect>>;

type Names = { en: string; tr?: string };

function useName() {
  const lang = useContext(LanguageContext);
  return (names: Names) => (lang === 'tr' && names.tr) || names.en;
}

function defOf(catalog: FurnitureCatalog, kind: string): FurnitureDef | undefined {
  return Object.hasOwn(catalog.furniture, kind) ? catalog.furniture[kind] : undefined;
}

/** Desks in layout order, skipping those buildFloor skips; the 1-based index is the desk number shown to the user. */
function desksOf(layout: OfficeLayout, catalog: FurnitureCatalog): OfficeFurniture[] {
  return layout.furniture.filter(item => defOf(catalog, item.kind)?.seat && placedInside(layout, catalog, item));
}

function CharacterPreview({ character }: { character: string | null }) {
  const frames = character && Object.hasOwn(characterRects, character) ? characterRects[character] : undefined;
  const rect = frames?.['idle'] ?? (frames ? Object.values(frames)[0] : undefined);
  if (!rect) return <span className="office-char-preview" aria-hidden="true" />;
  const style: CSSProperties = {
    width: rect.w, height: rect.h, backgroundImage: `url("${atlasUrl}")`, backgroundPosition: `-${rect.x}px -${rect.y}px`,
  };
  return <span className="office-char-preview" aria-hidden="true" data-character={character}><span style={style} /></span>;
}

interface EditorInspectorProps {
  state: EditState;
  dispatch: (action: EditAction) => void;
  catalog: FurnitureCatalog;
  roles: RoleView[];
  /** Enabled providers only. */
  providers: Provider[];
  /** Atlas character keys. */
  characters: string[];
  issues: LayoutIssue[];
  onPickIssue: (issue: LayoutIssue) => void;
  /** True while a save is in flight: every control is off. */
  disabled?: boolean;
}

export function EditorInspector({ state, dispatch, catalog, roles, providers, characters, issues, onPickIssue, disabled = false }: EditorInspectorProps) {
  const t = useT();
  const name = useName();
  const selectId = useId();
  const { layout } = state;
  const selected = layout.furniture.find(item => item.id === state.selectedId);
  const selectedDef = selected && defOf(catalog, selected.kind);
  const desks = desksOf(layout, catalog);
  const deskNumber = (id: string) => desks.findIndex(desk => desk.id === id) + 1;
  const kindName = (kind: string) => { const def = defOf(catalog, kind); return def ? name(def.names) : kind; };

  const uses: { use: OfficeDeskUse; label: string }[] = [
    { use: 'spare', label: t('office.inspector.spare') },
    ...providers.map(provider => ({ use: `main:${provider}` as OfficeDeskUse, label: t('office.inspector.main', { provider: providerName[provider] }) })),
    ...roles.map(role => ({ use: `role:${role.id}` as OfficeDeskUse, label: t('office.inspector.role', { name: role.name }) })),
  ];
  const holder = (use: OfficeDeskUse) => use === 'spare' ? undefined : desks.find(desk => desk.use === use);
  const deskless = roles.filter(role => !holder(`role:${role.id}`));

  const characterRows = [
    ...providers.map(provider => ({ key: `main:${provider}`, label: t('office.inspector.main', { provider: providerName[provider] }),
      fallback: characters.includes(`p-${provider}`) ? `p-${provider}` : null, fromRole: false })),
    ...roles.map(role => ({ key: `role:${role.id}`, label: role.name,
      fallback: role.appearanceId && characters.includes(role.appearanceId) ? role.appearanceId : null, fromRole: true })),
  ];
  // Overrides for a deleted role or a disabled provider: invisible above, yet they count toward the cap.
  const unused = Object.keys(layout.appearances).filter(key => !characterRows.some(row => row.key === key));

  return <div className="office-inspector">
    <h3>{t('office.inspector')}</h3>
    {!selected && <p className="office-inspector-hint">{t('office.inspector.nothing')}</p>}
    {selected && selectedDef?.seat && (() => {
      const current = selected.use ?? 'spare';
      const known = uses.some(entry => entry.use === current);
      return <div className="office-inspector-desk">
        <p><strong>{t('office.inspector.desk', { n: deskNumber(selected.id) })}</strong> · {kindName(selected.kind)}</p>
        <label htmlFor={selectId}>{t('office.inspector.usedBy')}</label>
        <select id={selectId} value={current} disabled={disabled}
          onChange={event => dispatch({ type: 'assignDesk', id: selected.id, use: event.currentTarget.value as OfficeDeskUse })}>
          {!known && <option value={current}>{t('office.inspector.unknown')}</option>}
          {uses.map(entry => {
            const from = holder(entry.use);
            return <option key={entry.use} value={entry.use}>
              {from && from.id !== selected.id ? t('office.inspector.movesFrom', { label: entry.label, n: deskNumber(from.id) }) : entry.label}
            </option>;
          })}
        </select>
        {!known && <p className="office-inspector-hint" role="status">{t('office.inspector.unknown')}</p>}
        {deskless.length > 0 && <p className="office-inspector-hint">
          {t('office.inspector.deskless', { names: deskless.map(role => role.name).join(', ') })}</p>}
      </div>;
    })()}
    {selected && selectedDef && !selectedDef.seat && <div className="office-inspector-item">
      <dl>
        <dt>{t('office.inspector.kind')}</dt><dd>{kindName(selected.kind)}</dd>
        <dt>{t('office.inspector.rotation')}</dt><dd>{selected.rot}°</dd>
      </dl>
      <button type="button" className="btn" disabled={disabled} onClick={() => dispatch({ type: 'delete', id: selected.id })}>
        {t('office.inspector.delete')}</button>
    </div>}
    {selected && !selectedDef && <div className="office-inspector-item">
      <p className="office-inspector-hint">{selected.kind}</p>
      <button type="button" className="btn" disabled={disabled} onClick={() => dispatch({ type: 'delete', id: selected.id })}>
        {t('office.inspector.delete')}</button>
    </div>}

    <h3>{t('office.characters')}</h3>
    <ul className="office-characters" aria-label={t('office.characters')}>
      {characterRows.map(row => {
        const override = Object.hasOwn(layout.appearances, row.key) ? layout.appearances[row.key] : null;
        const shown = override ?? row.fallback;
        const defaultLabel = t('office.character.default', {
          name: row.fallback === null ? t('office.character.auto')
            : t(row.fromRole ? 'office.character.roleSetting' : 'office.character.providerDefault', { name: row.fallback }),
        });
        return <li key={row.key}>
          <CharacterPreview character={shown} />
          <label>
            <span>{row.label}</span>
            <select value={override ?? ''} disabled={disabled} aria-label={t('office.character.for', { name: row.label })}
              onChange={event => dispatch({ type: 'appearance', key: row.key, character: event.currentTarget.value || null })}>
              <option value="">{defaultLabel}</option>
              {override !== null && !characters.includes(override)
                && <option value={override}>{t('office.character.unknown', { id: override })}</option>}
              {characters.map(key => <option key={key} value={key}>{key}</option>)}
            </select>
          </label>
        </li>;
      })}
    </ul>
    {unused.length > 0 && <>
      <h4>{t('office.character.unused')}</h4>
      <ul className="office-characters" aria-label={t('office.character.unused')}>
        {unused.map(key => <li key={key}>
          <span>{key} · {layout.appearances[key]}</span>
          <button type="button" className="btn" disabled={disabled} aria-label={t('office.character.removeFor', { key })}
            onClick={() => dispatch({ type: 'appearance', key, character: null })}>{t('office.character.remove')}</button>
        </li>)}
      </ul>
    </>}

    <h3>{t('office.issues')}</h3>
    {issues.length === 0 ? <p className="office-inspector-hint">{t('office.issues.none')}</p>
      : <ul className="office-issues" aria-label={t('office.issues')}>
        {issues.map((issue, index) => {
          const item = issue.furnitureId === undefined ? undefined : layout.furniture.find(entry => entry.id === issue.furnitureId);
          const where = item ? ` · ${kindName(item.kind)} (${item.x}, ${item.y})`
            : issue.x !== undefined && issue.y !== undefined ? ` (${issue.x}, ${issue.y})` : '';
          return <li key={`${issue.code}-${issue.furnitureId ?? ''}-${issue.x ?? ''}-${issue.y ?? ''}-${index}`}>
            <button type="button" className={issue.blocking ? 'office-issue blocking' : 'office-issue'} onClick={() => onPickIssue(issue)}>
              {t(`office.issue.${issue.code}`)}{where}{issue.blocking ? ` · ${t('office.issue.blocking')}` : ''}
            </button>
          </li>;
        })}
      </ul>}
  </div>;
}

/** Visually hidden furniture list for keyboard and screen reader users; one button per item. */
export function FurnitureList({ layout, selectedId, catalog, onSelect }: {
  layout: OfficeLayout; selectedId: string | null; catalog: FurnitureCatalog; onSelect: (id: string) => void;
}) {
  const t = useT();
  const name = useName();
  // data-edit-keys: editor keys (R, Delete, arrows) still apply while a list button has focus.
  return <ul className="office-actor-list" aria-label={t('office.editList')} data-edit-keys="">
    {layout.furniture.map(item => {
      const def = defOf(catalog, item.kind);
      return <li key={item.id}><button type="button" className="btn" aria-pressed={selectedId === item.id} onClick={() => onSelect(item.id)}>
        {def ? name(def.names) : item.kind} · {item.id} ({item.x}, {item.y}) {item.rot}°
      </button></li>;
    })}
  </ul>;
}
