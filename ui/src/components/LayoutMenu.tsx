import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import type { LayoutCtlError, LayoutDoc, LayoutReplyMsg, LayoutView, TemplateId } from '@shared/types';
import { requestLayout } from '../coreStore';
import { useT, type MessageKey } from '../i18n';
import { panelTitleKey, type PanelId } from '../layout/panels';
import { requestErrorKey } from './ctlError';

const templates: readonly TemplateId[] = ['mixed', 'office', 'simple'];
const layoutErrors: Record<LayoutCtlError, MessageKey> = {
  'layout-name-invalid': 'layout.error.layout-name-invalid',
  'layout-name-taken': 'layout.error.layout-name-taken',
  'layout-too-large': 'layout.error.layout-too-large',
  'layout-limit': 'layout.error.layout-limit',
  'layout-not-found': 'layout.error.layout-not-found',
};

export function layoutErrorKey(error: LayoutReplyMsg['error']): MessageKey {
  if (!error) return 'ctl.error.unknown';
  return error === 'invalid-input' ? 'ctl.error.invalid-input' : layoutErrors[error] ?? 'ctl.error.unknown';
}

interface LayoutMenuProps {
  layouts: LayoutView[];
  loadedLayout?: LayoutView;
  ready: boolean;
  connected: boolean;
  closedPanels: PanelId[];
  getDoc(): LayoutDoc | undefined;
  onTemplate(id: TemplateId): void;
  onReset(): void;
  onLoad(id: string): Promise<MessageKey | null>;
  onReveal(id: PanelId): void;
  onSaved(id: string, doc: LayoutDoc): void;
  onDeleted(id: string): void;
}

type LayoutDialog = { kind: 'saveAs' } | { kind: 'rename' | 'delete'; layout: LayoutView };

export function LayoutMenu({ layouts, loadedLayout, ready, connected, closedPanels, getDoc, onTemplate, onReset, onLoad,
  onReveal, onSaved, onDeleted }: LayoutMenuProps) {
  const t = useT();
  const popupId = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState<LayoutDialog>();
  const [name, setName] = useState('');
  const [error, setError] = useState<MessageKey>();
  const [busy, setBusy] = useState(false);
  const canUseSaved = ready && connected && !busy;

  useEffect(() => {
    if (!open || dialog) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open, dialog]);

  function closeMenu() {
    setOpen(false);
    trigger.current?.focus();
  }

  function closeDialog() {
    setDialog(undefined);
    setError(undefined);
  }

  function openDialog(next: LayoutDialog) {
    setName(next.kind === 'rename' ? next.layout.name : '');
    setError(undefined);
    setDialog(next);
    setOpen(false);
  }

  async function run(action: () => Promise<MessageKey | null>) {
    if (!canUseSaved) return;
    setBusy(true);
    setError(undefined);
    try {
      const failure = await action();
      if (failure) setError(failure);
      else {
        closeDialog();
        closeMenu();
      }
    } catch (failure) {
      setError(requestErrorKey(failure));
    } finally {
      setBusy(false);
    }
  }

  async function save(layout?: LayoutView) {
    const doc = getDoc();
    if (!doc) return 'layout.loadFailed';
    const reply = await requestLayout({ type: 'ctlLayoutSave', id: layout?.id ?? null, name: layout?.name ?? name, doc });
    if (!reply.ok || !reply.layoutId) return layoutErrorKey(reply.error);
    onSaved(reply.layoutId, doc);
    return null;
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!dialog) return;
    void run(async () => {
      if (dialog.kind === 'saveAs') return save();
      const { id } = dialog.layout;
      const reply = dialog.kind === 'rename'
        ? await requestLayout({ type: 'ctlLayoutRename', id, name })
        : await requestLayout({ type: 'ctlLayoutDelete', id });
      if (!reply.ok) return layoutErrorKey(reply.error);
      if (dialog.kind === 'delete') onDeleted(id);
      return null;
    });
  }

  return <div className="layout-menu" ref={root}
    onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
    onKeyDown={event => {
      if (!dialog && open && event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeMenu();
      }
    }}>
    <button type="button" className="btn" ref={trigger} aria-expanded={open} aria-controls={popupId}
      onClick={() => { setError(undefined); setOpen(value => !value); }}>{t('layout.menu')}</button>
    <div className="layout-menu-popover" id={popupId} hidden={!open}>
      <h3>{t('layout.templates')}</h3>
      <div className="layout-menu-row">
        {templates.map(id => <button type="button" className="btn" key={id} disabled={!ready || busy}
          onClick={() => { closeMenu(); onTemplate(id); }}>{t(`layout.template.${id}`)}</button>)}
      </div>
      <button type="button" className="btn" disabled={!ready || busy}
        onClick={() => { closeMenu(); onReset(); }}>{t('layout.resetTemplate')}</button>
      <h3>{t('layout.saved')}</h3>
      {layouts.map(layout => <div className="layout-menu-row layout-saved-row" key={layout.id} role="group" aria-label={layout.name}>
        <button type="button" className="btn layout-saved-name" disabled={!canUseSaved}
          aria-current={layout.id === loadedLayout?.id || undefined} title={layout.name}
          onClick={() => { void run(() => onLoad(layout.id)); }}>{layout.name}</button>
        <button type="button" className="btn" disabled={!canUseSaved}
          onClick={() => openDialog({ kind: 'rename', layout })}>{t('layout.rename')}</button>
        <button type="button" className="btn" disabled={!canUseSaved}
          onClick={() => openDialog({ kind: 'delete', layout })}>{t('layout.delete')}</button>
      </div>)}
      <div className="layout-menu-row">
        <button type="button" className="btn" disabled={!canUseSaved}
          onClick={() => openDialog({ kind: 'saveAs' })}>{t('layout.saveAs')}</button>
        {loadedLayout && <button type="button" className="btn" disabled={!canUseSaved}
          onClick={() => { void run(() => save(loadedLayout)); }}>{t('layout.save')}</button>}
      </div>
      <h3>{t('layout.panels')}</h3>
      <div className="layout-menu-row">
        {closedPanels.map(id => <button type="button" className="btn" key={id} disabled={busy} onClick={() => {
          setOpen(false);
          onReveal(id);
        }}>{t('layout.reopenPanel', { panel: t(panelTitleKey(id)) })}</button>)}
        {!closedPanels.length && <p>{t('layout.allPanelsOpen')}</p>}
      </div>
      {!dialog && error && <p className="layout-error" role="alert">{t(error)}</p>}
    </div>
    {dialog && <LayoutEditor key={dialog.kind} dialog={dialog} name={name} onName={value => { setName(value); setError(undefined); }}
      error={error} busy={busy} connected={connected} onClose={closeDialog} onSubmit={submit} restoreFocus={() => trigger.current?.focus()} />}
  </div>;
}

function LayoutEditor({ dialog, name, onName, error, busy, connected, onClose, onSubmit, restoreFocus }: {
  dialog: LayoutDialog; name: string; onName(value: string): void; error?: MessageKey; busy: boolean; connected: boolean;
  onClose(): void; onSubmit(event: FormEvent<HTMLFormElement>): void; restoreFocus(): void;
}) {
  const t = useT();
  const shade = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const heading = useId();
  const description = useId();
  const errorId = useId();
  const deleting = dialog.kind === 'delete';

  useLayoutEffect(() => {
    const background = Array.from(document.body.children).filter(element => element !== shade.current)
      .map(element => ({ element, inert: element.hasAttribute('inert'), hidden: element.getAttribute('aria-hidden') }));
    for (const { element } of background) {
      element.setAttribute('inert', '');
      element.setAttribute('aria-hidden', 'true');
    }
    form.current?.querySelector<HTMLElement>('input, button')?.focus();
    return () => {
      for (const { element, inert, hidden } of background) {
        element.toggleAttribute('inert', inert);
        if (hidden === null) element.removeAttribute('aria-hidden');
        else element.setAttribute('aria-hidden', hidden);
      }
      restoreFocus();
    };
  }, []);

  function handleKey(event: KeyboardEvent) {
    if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      if (!busy) onClose();
    }
    if (event.key === 'Tab') {
      const controls = form.current?.querySelectorAll<HTMLElement>('input:not(:disabled), button:not(:disabled)');
      const first = controls?.[0];
      const last = controls?.[controls.length - 1];
      if (!first || !last || document.activeElement === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    }
  }

  return createPortal(<div className="shade open layout-shade" ref={shade}>
    <div className={deleting ? 'settings danger' : 'settings'} role="dialog" aria-modal="true"
      aria-labelledby={heading} aria-describedby={deleting ? description : undefined} onKeyDown={handleKey}>
      <div className="sh"><h3 id={heading}>{t(`layout.${dialog.kind}`)}</h3></div>
      <form className="sb layout-editor" ref={form} onSubmit={onSubmit} aria-busy={busy}>
        {deleting ? <p id={description}>{t('layout.deleteConfirm', { name: dialog.layout.name })}</p>
          : <label>{t('layout.name')}<input value={name} onChange={event => onName(event.target.value)} disabled={busy}
            aria-invalid={!!error} aria-describedby={error ? errorId : undefined} /></label>}
        {error && <p className="layout-error" id={errorId} role="alert">{t(error)}</p>}
        <div className="layout-menu-row">
          <button type="button" className="btn" disabled={busy} onClick={onClose}>{t('layout.cancel')}</button>
          <button type="submit" className={deleting ? 'btn btn-danger' : 'btn'} disabled={busy || !connected}>
            {t(dialog.kind === 'saveAs' ? 'layout.save' : `layout.${dialog.kind}`)}
          </button>
        </div>
      </form>
    </div>
  </div>, document.body);
}
