import type { MessageKey } from '../i18n/en';

const panelIds = ['chat', 'office', 'diff', 'agents', 'limits', 'terminal'] as const;

export type PanelId = (typeof panelIds)[number];
export const PANEL_IDS: readonly PanelId[] = panelIds;

export function panelTitleKey(id: PanelId): Extract<MessageKey, `panel.${PanelId}`> {
  return `panel.${id}`;
}
