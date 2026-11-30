import { useEffect } from 'react';
import { useT } from '../i18n';

/** Red confirmation before "full auto" (bypassPermissions) is ever sent. Escape closes only this dialog. */
export function BypassConfirm({ onConfirm, onCancel }: { onConfirm: () => void; onCancel: () => void }) {
  const t = useT();
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onCancel]);

  return (
    <div className="shade open" style={{ zIndex: 20 }} onClick={event => event.stopPropagation()}>
      <div className="settings danger" role="alertdialog" aria-modal="true" aria-labelledby="bypass-title" aria-describedby="bypass-body">
        <div className="sh"><h3 id="bypass-title">{t('bypass.title')}</h3></div>
        <div className="sb">
          <p id="bypass-body">{t('bypass.warning')}</p>
          <div className="opt">
            <button type="button" className="btn" autoFocus onClick={onCancel}>{t('bypass.dismiss')}</button>
            <button type="button" className="btn btn-danger" onClick={onConfirm}>{t('bypass.confirm')}</button>
          </div>
        </div>
      </div>
    </div>
  );
}
