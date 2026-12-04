import { useT } from '../../i18n';

export function PlaceholderPanel() {
  const t = useT();
  return <p className="dock-placeholder">{t('panel.notYet')}</p>;
}
