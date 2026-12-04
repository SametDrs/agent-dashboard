import { useDockView } from '../../layout/DockContext';
import { LimitCards } from '../LimitCards';
import { UsageChart } from '../UsageChart';

export function LimitsPanel() {
  const { limitCards, daily } = useDockView();
  return <div className="limits-panel">
    <LimitCards {...limitCards} />
    <UsageChart daily={daily} now={limitCards.now} />
  </div>;
}
