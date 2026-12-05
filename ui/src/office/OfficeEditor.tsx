import { useContext, useMemo } from 'react';
import type { CSSProperties, KeyboardEvent } from 'react';
import type { Provider, RoleView } from '@shared/types';
import { LanguageContext, useT } from '../i18n';
import type { FurnitureCatalog, Rect } from './atlas';
import atlasJson from './assets/atlas.json';
import type { EditAction, EditState } from './editModel';
import { validateLayout, type LayoutIssue } from './layout';
import { EditorInspector } from './EditorInspector';
import { ErrorNote } from '../components/ui/State';

const atlasUrl = new URL('./assets/atlas.png', import.meta.url).href;
const spriteRects = atlasJson.sprites as Record<string, Rect>;
const thumb = 28;

/** Arrow keys, Home and End move focus between the enabled toolbar buttons. */
function toolbarKey(event: KeyboardEvent<HTMLDivElement>) {
  const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
  const edge = event.key === 'Home' || event.key === 'End';
  if (step === undefined && !edge) return;
  const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
  const index = buttons.indexOf(event.target as HTMLButtonElement);
  if (index < 0) return;
  const next = edge ? (event.key === 'Home' ? 0 : buttons.length - 1) : (index + step! + buttons.length) % buttons.length;
  event.preventDefault();
  buttons[next].focus();
}

interface OfficeEditorProps {
  state: EditState;
  dispatch: (action: EditAction) => void;
  catalog: FurnitureCatalog;
  onSave: () => void;
  onCancel: () => void;
  onReset: () => void;
  saving: boolean;
  error: string | null;
  /** False while the stored layout is unknown; Save then stays off whatever the draft says. */
  canSave?: boolean;
  /** True while the stored layout is unknown (loading or failed): Save explains why it is off. */
  saveUnavailable?: boolean;
  roles?: RoleView[];
  /** Enabled providers. */
  providers?: Provider[];
  /** Atlas character keys. */
  characters?: string[];
  onPickIssue?: (issue: LayoutIssue) => void;
}

function Thumb({ sprite }: { sprite: string | undefined }) {
  const rect = sprite && Object.hasOwn(spriteRects, sprite) ? spriteRects[sprite] : undefined;
  if (!rect) return <span className="office-thumb" aria-hidden="true" />;
  const zoom = Math.min(1, thumb / Math.max(rect.w, rect.h));
  const style: CSSProperties = {
    width: rect.w, height: rect.h, backgroundImage: `url("${atlasUrl}")`, backgroundPosition: `-${rect.x}px -${rect.y}px`,
    transform: `scale(${zoom})`,
  };
  return <span className="office-thumb" aria-hidden="true"><span style={style} /></span>;
}

export function OfficeEditor({ state, dispatch, catalog, onSave, onCancel, onReset, saving, error, canSave = true,
  saveUnavailable = false, roles = [], providers = [], characters = [], onPickIssue }: OfficeEditorProps) {
  const t = useT();
  const lang = useContext(LanguageContext);
  const name = (names: { en: string; tr?: string }) => (lang === 'tr' && names.tr) || names.en;
  const issues = useMemo(() => validateLayout(state.layout, catalog), [state.layout, catalog]);
  const blockingCount = issues.filter(issue => issue.blocking).length;
  const blocking = blockingCount > 0;
  const pickIssue = (issue: LayoutIssue) => {
    if (issue.furnitureId !== undefined) dispatch({ type: 'select', id: issue.furnitureId });
    onPickIssue?.(issue);
  };
  const paints = Object.entries(catalog.paints);
  const { tool, brush, selectedId } = state;
  const pick = (kind: string) => {
    dispatch({ type: 'brush', kind, paint: null });
    dispatch({ type: 'tool', tool: 'place' });
  };
  const swatch = (paint: string) => {
    dispatch({ type: 'brush', kind: null, paint });
    dispatch({ type: 'tool', tool: 'paint' });
  };
  const toolButton = (value: 'select' | 'paint', label: string) =>
    <button type="button" className={tool === value ? 'btn on' : 'btn'} aria-pressed={tool === value} disabled={saving}
      onClick={() => dispatch({ type: 'tool', tool: value })}>{label}</button>;

  return <section className="office-editor" aria-label={t('office.editor')}>
    <div className="office-editor-tools" role="toolbar" aria-label={t('office.editor')}
      onKeyDown={toolbarKey}>
      {toolButton('select', t('office.tool.select'))}
      {toolButton('paint', t('office.tool.paint'))}
      <button type="button" className="btn" disabled={saving || (!selectedId && !brush.kind)}
        onClick={() => dispatch(selectedId ? { type: 'rotate', id: selectedId } : { type: 'rotate' })}>{t('office.rotate')}</button>
      <button type="button" className="btn" disabled={saving || !selectedId}
        onClick={() => selectedId && dispatch({ type: 'delete', id: selectedId })}>{t('office.delete')}</button>
      <button type="button" className="btn" disabled={saving || (!state.past.length && !state.stroke)}
        onClick={() => dispatch({ type: 'undo' })}>{t('office.undo')}</button>
      <button type="button" className="btn" disabled={saving || !state.future.length}
        onClick={() => dispatch({ type: 'redo' })}>{t('office.redo')}</button>
      <button type="button" className="btn" disabled={saving} onClick={onReset}>{t('office.reset')}</button>
      <span className="office-editor-gap" />
      <button type="button" className="btn" disabled={saving} onClick={onCancel}>{t('office.cancel')}</button>
      {blocking && <span className="office-blocking-count">{t('office.blockingCount', { n: blockingCount })}</span>}
      <button type="button" className="btn primary" disabled={saving || blocking || !canSave}
        title={saveUnavailable ? t('office.saveUnavailable') : undefined} onClick={onSave}>
        {saving ? t('office.saving') : t('office.save')}</button>
    </div>
    {blocking && <p className="office-editor-hint" role="status">{t('office.blocking')}</p>}
    {saveUnavailable && <p className="office-editor-hint" role="status">{t('office.saveUnavailable')}</p>}
    {error && <ErrorNote>{error}</ErrorNote>}
    <EditorInspector state={state} dispatch={dispatch} catalog={catalog} roles={roles} providers={providers} characters={characters}
      disabled={saving} issues={issues} onPickIssue={pickIssue} />
    <div className="office-palette">
      <h3>{t('office.furniture')}</h3>
      <ul aria-label={t('office.furniture')}>
        {Object.entries(catalog.furniture).map(([kind, def]) => <li key={kind}>
          <button type="button" className={brush.kind === kind && tool === 'place' ? 'office-item on' : 'office-item'}
            aria-pressed={brush.kind === kind && tool === 'place'} disabled={saving} title={name(def.names)} onClick={() => pick(kind)}>
            <Thumb sprite={def.sprites[0]} /><span>{name(def.names)}</span>
          </button>
        </li>)}
      </ul>
      {(['floor', 'wall'] as const).map(kind => <div key={kind}>
        <h3>{t(`office.paints.${kind}`)}</h3>
        <ul aria-label={t(`office.paints.${kind}`)} className="office-swatches">
          {paints.filter(([, def]) => def.kind === kind).map(([id, def]) => <li key={id}>
            <button type="button" className={brush.paint === id && tool === 'paint' ? 'office-item on' : 'office-item'}
              aria-pressed={brush.paint === id && tool === 'paint'} disabled={saving} title={name(def.names)} aria-label={name(def.names)}
              onClick={() => swatch(id)}>
              <Thumb sprite={def.sprite} />
            </button>
          </li>)}
        </ul>
      </div>)}
    </div>
  </section>;
}
