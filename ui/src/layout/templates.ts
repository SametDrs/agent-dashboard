import type { DockviewApi } from 'dockview-core';
import type { TemplateId } from '@shared/types';
import type { PanelId } from './panels';

export function applyTemplate(api: DockviewApi, id: TemplateId): void {
  const { width, height } = api;
  api.clear();

  const addPanel = (panelId: PanelId, position?: { referencePanel: PanelId; direction: 'right' | 'below' | 'within' }) =>
    api.addPanel({ id: panelId, component: panelId, position });

  const addTabs = (referencePanel: PanelId, tabs: readonly PanelId[]) => {
    for (const tab of tabs) addPanel(tab, { referencePanel, direction: 'within' });
    api.getPanel(referencePanel)?.api.setActive();
  };

  switch (id) {
    case 'mixed': {
      const chat = addPanel('chat');
      addPanel('office', { referencePanel: 'chat', direction: 'right' });
      addPanel('diff', { referencePanel: 'office', direction: 'below' });
      addTabs('diff', ['agents', 'limits', 'terminal']);
      api.layout(width, height);
      chat.group.api.setSize({ width: width * 0.55 });
      chat.api.setActive();
      break;
    }
    case 'office': {
      const office = addPanel('office');
      const chat = addPanel('chat', { referencePanel: 'office', direction: 'right' });
      addTabs('chat', ['diff', 'terminal']);
      api.layout(width, height);
      chat.group.api.setSize({ width: width * 0.30 });
      office.api.setActive();
      break;
    }
    case 'simple': {
      const chat = addPanel('chat');
      addPanel('agents', { referencePanel: 'chat', direction: 'right' });
      addTabs('agents', ['diff', 'limits']);
      api.layout(width, height);
      chat.group.api.setSize({ width: width * 0.65 });
      chat.api.setActive();
      break;
    }
  }
}
