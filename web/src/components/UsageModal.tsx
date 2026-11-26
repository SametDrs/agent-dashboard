import type { DailyTokens } from '@shared/types';
import { UsageChart } from './UsageChart';

export function UsageModal({ daily, now, onClose, onBack }: {
  daily: DailyTokens[];
  now: number;
  onClose: () => void;
  onBack: () => void;
}) {
  return (
    <div className="shade open" id="ushade" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="settings" style={{ width: 'min(820px,100%)' }} role="dialog" aria-modal="true" aria-labelledby="usage-title">
        <div className="sh">
          <h3 id="usage-title"><button type="button" className="x" aria-label="Ayarlara dön" style={{ fontSize: 15, marginRight: 6 }} onClick={onBack}>‹</button>Token kullanımı</h3>
          <button type="button" className="x" aria-label="Kapat" autoFocus onClick={onClose}>×</button>
        </div>
        <UsageChart daily={daily} now={now} />
      </div>
    </div>
  );
}
