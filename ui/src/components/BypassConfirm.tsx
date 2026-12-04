import { useEffect, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import type { Provider } from '@shared/types';
import { useT } from '../i18n';
import { providerName } from './SessionGrid';

/** Red confirmation before "full auto" (bypassPermissions) is ever sent. Escape closes only this dialog. */
export function BypassConfirm({ provider = 'claude', onConfirm, onCancel }: { provider?: Provider; onConfirm: () => void; onCancel: () => void }) {
  const t = useT();
  const shade = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  const opener = useRef<Element | null>(null);

  useLayoutEffect(() => {
    if (!shade.current?.contains(document.activeElement)) opener.current = document.activeElement;
    cancel.current?.focus();
    const background = Array.from(document.body.children)
      .filter(element => element !== shade.current)
      .map(element => ({ element, inert: element.hasAttribute('inert'), hidden: element.getAttribute('aria-hidden') }));
    for (const { element } of background) {
      element.setAttribute('inert', '');
      element.setAttribute('aria-hidden', 'true');
    }
    return () => {
      for (const { element, inert, hidden } of background) {
        element.toggleAttribute('inert', inert);
        if (hidden === null) element.removeAttribute('aria-hidden');
        else element.setAttribute('aria-hidden', hidden);
      }
    };
  }, []);

  useEffect(() => () => {
    if (!shade.current && document.activeElement === document.body && opener.current instanceof HTMLElement) {
      opener.current.focus({ preventScroll: true });
    }
  }, []);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.isComposing || (event.key !== 'Escape' && event.key !== 'Tab')) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') {
        onCancel();
      } else {
        const active = document.activeElement;
        const next = active === cancel.current || (active !== confirm.current && event.shiftKey) ? confirm : cancel;
        next.current?.focus();
      }
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onCancel]);

  return createPortal(
    <div ref={shade} className="shade open" style={{ zIndex: 35 }} onClick={event => event.stopPropagation()}>
      <div className="settings danger" role="alertdialog" aria-modal="true" aria-labelledby="bypass-title" aria-describedby="bypass-body">
        <div className="sh"><h3 id="bypass-title">{t('bypass.title')}</h3></div>
        <div className="sb">
          <p id="bypass-body">{t('bypass.warning', { provider: providerName[provider] })}</p>
          <div className="opt">
            <button type="button" className="btn" ref={cancel} onClick={onCancel}>{t('bypass.dismiss')}</button>
            <button type="button" className="btn btn-danger" ref={confirm} onClick={onConfirm}>{t('bypass.confirm')}</button>
          </div>
        </div>
      </div>
    </div>, document.body,
  );
}
