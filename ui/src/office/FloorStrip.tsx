import { useT } from '../i18n';

export interface OfficeFloor {
  id: string;
  name: string;
  running: number;
  approvals: number;
}

interface FloorStripProps {
  floors: OfficeFloor[];
  currentId: string | null;
  onPick: (id: string) => void;
  /** Locked while a floor is being edited: buttons stay focusable but do nothing. */
  disabled?: boolean;
}

export function floorInitials(name: string): string {
  const words = name.trim().split(/[\s\-_.]+/).filter(Boolean);
  const letters = words.length > 1 ? words.slice(0, 2).map(word => [...word][0]) : [...(words[0] ?? '')].slice(0, 2);
  return letters.join('').toLocaleUpperCase() || '?';
}

export function FloorStrip({ floors, currentId, onPick, disabled = false }: FloorStripProps) {
  const t = useT();
  return <nav className="office-floors" aria-label={t('office.floors')}>
    <ul>
      {floors.map(floor => {
        const running = t('office.floor.running', { n: floor.running });
        const approvals = floor.approvals ? t('office.floor.approvals', { n: floor.approvals }) : '';
        const current = floor.id === currentId;
        return <li key={floor.id}>
          <button type="button" className={current ? 'office-floor on' : 'office-floor'} aria-current={current ? 'true' : undefined}
            aria-label={[floor.name, running, approvals].filter(Boolean).join(', ')} title={floor.name}
            aria-disabled={disabled || undefined} onClick={() => { if (!disabled) onPick(floor.id); }}>
            <span className="office-floor-name">{floor.name}</span>
            <span className="office-floor-initials" aria-hidden="true">{floorInitials(floor.name)}</span>
            {floor.approvals > 0 && <span className="office-floor-badge">
              <span className="office-floor-badge-text">{approvals}</span>
              <span className="office-floor-badge-count" aria-hidden="true">{floor.approvals}</span>
            </span>}
            <small>{running}</small>
          </button>
        </li>;
      })}
    </ul>
  </nav>;
}
