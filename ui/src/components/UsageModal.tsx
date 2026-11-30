import type { DailyTokens } from '@shared/types';
import { UsageChart } from './UsageChart';
import { useT } from '../i18n';

export function UsageModal({ daily, now, onClose, onBack }: {
  daily: DailyTokens[];
  now: number;
  onClose: () => void;
  onBack: () => void;
}) {
  const t = useT();
  return (
    <div className="shade open" id="ushade" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="settings" style={{ width: 'min(820px,100%)' }} role="dialog" aria-modal="true" aria-labelledby="usage-title">
        <div className="sh">
          <h3 id="usage-title"><button type="button" className="x" aria-label={t('usage.back')} style={{ fontSize: 15, marginRight: 6 }} onClick={onBack}>‹</button>{t('usage.title')}</h3>
          <button type="button" className="x" aria-label={t('settings.close')} autoFocus onClick={onClose}>×</button>
        </div>
        <UsageChart daily={daily} now={now} />
      </div>
    </div>
  );
}
