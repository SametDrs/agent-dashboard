import { useT } from '../../i18n';
import { EmptyState } from '../ui/State';

export function PlaceholderPanel() {
  const t = useT();
  return <EmptyState compact title={t('panel.notYet')} />;
}
