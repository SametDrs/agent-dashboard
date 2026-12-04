import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { createDockview, type DockviewApi, type SerializedDockview } from 'dockview';
import 'dockview/dist/styles/dockview.css';
import type { CurrentLayout, LayoutDoc, TemplateId } from '@shared/types';
import { useT } from '../i18n';
import { AgentsPanel } from '../components/panels/AgentsPanel';
import { ChatPanel } from '../components/panels/ChatPanel';
import { DiffPanel } from '../components/panels/DiffPanel';
import { LimitsPanel } from '../components/panels/LimitsPanel';
import { PlaceholderPanel } from '../components/panels/PlaceholderPanel';
import { DockApiContext } from './DockContext';
import { PANEL_IDS, panelTitleKey, type PanelId } from './panels';
import { sanitizeLayout } from './sanitize';
import { applyTemplate } from './templates';

export { usePanelVisible } from './DockContext';

export interface DockHandle {
  applyTemplate(id: TemplateId): void;
  load(doc: LayoutDoc): boolean;
  toDoc(): LayoutDoc;
  reveal(id: PanelId): void;
  closedPanels(): PanelId[];
}

interface DockHostProps {
  initial: CurrentLayout | null;
  onChange(doc: LayoutDoc): void;
  onReady(api: DockHandle): void;
  onReset?(): void;
}

interface PanelMount {
  id: PanelId;
  element: HTMLElement;
}

const components = {
  chat: ChatPanel,
  office: PlaceholderPanel,
  diff: DiffPanel,
  agents: AgentsPanel,
  limits: LimitsPanel,
  terminal: PlaceholderPanel,
};

export function DockHost({ initial, onChange, onReady, onReset }: DockHostProps) {
  const t = useT();
  const container = useRef<HTMLDivElement>(null);
  const handle = useRef<DockHandle>();
  const initialLayout = useRef(initial);
  const callbacks = useRef({ onChange, onReady, t });
  const [api, setApi] = useState<DockviewApi | null>(null);
  const [mounts, setMounts] = useState<PanelMount[]>([]);

  useLayoutEffect(() => { callbacks.current = { onChange, onReady, t }; }, [onChange, onReady, t]);

  useLayoutEffect(() => {
    const host = container.current!;
    const elements = new Map<PanelId, HTMLElement>();
    const dock = createDockview(host, {
      disableAutoResizing: true,
      disableFloatingGroups: true,
      messages: {
        closeTab: title => callbacks.current.t('panel.close', { title }),
        closeTabPlain: () => callbacks.current.t('panel.closeUntitled'),
      },
      // Dockview 8 supplies the DOM binding. Portals keep each panel in App's React tree.
      createComponent: ({ id, name }) => {
        const panelId = PANEL_IDS.find(candidate => candidate === id && candidate === name);
        if (!panelId) throw new Error(`Unknown dock panel: ${id}`);
        const element = document.createElement('div');
        element.className = 'dock-panel';
        element.dataset.panel = panelId;
        element.tabIndex = -1;
        return {
          element,
          init() {
            elements.set(panelId, element);
            setMounts(current => [...current, { id: panelId, element }]);
          },
          dispose() {
            if (elements.get(panelId) === element) elements.delete(panelId);
            setMounts(current => current.filter(mount => mount.element !== element));
          },
        };
      },
    });
    // Docking announcements already have aria-live. Keep app alert and status roles for app messages.
    for (const region of host.querySelectorAll('[aria-live][role="alert"], [aria-live][role="status"]')) {
      region.removeAttribute('role');
    }
    const layout = () => dock.layout(host.clientWidth, host.clientHeight);
    const resize = new ResizeObserver(layout);
    resize.observe(host);
    layout();

    function updateTitles() {
      for (const id of PANEL_IDS) dock.getPanel(id)?.api.setTitle(callbacks.current.t(panelTitleKey(id)));
    }

    const next: DockHandle = {
      applyTemplate(id) {
        applyTemplate(dock, id);
        if (id === 'mixed') {
          // Keep the child tree and worktree reviews in view alongside Chat by default.
          dock.getPanel('agents')?.api.setActive();
          dock.getPanel('chat')?.api.setActive();
        }
        updateTitles();
      },
      load(doc) {
        const clean = sanitizeLayout(doc);
        if (!clean) return false;
        const previous = dock.toJSON();
        try {
          dock.fromJSON(clean.dock as unknown as SerializedDockview);
        } catch {
          if (Object.keys(previous.panels).length) dock.fromJSON(previous);
          else dock.clear();
          return false;
        }
        updateTitles();
        return true;
      },
      toDoc: () => ({ v: 1, dock: { ...dock.toJSON() } }),
      reveal(id) {
        const group = dock.activeGroup;
        const panel = dock.getPanel(id) ?? dock.addPanel({ id, component: id, title: callbacks.current.t(panelTitleKey(id)),
          position: group ? { referenceGroup: group, direction: 'within' } : undefined });
        if (!panel.group.api.isVisible && dock.hasMaximizedGroup()) dock.exitMaximizedGroup();
        if (!panel.group.api.isVisible) panel.group.api.setVisible(true);
        panel.api.setActive();
        elements.get(id)?.focus({ preventScroll: true });
      },
      closedPanels: () => PANEL_IDS.filter(id => !dock.getPanel(id)),
    };
    handle.current = next;
    const start = initialLayout.current;
    if (!start || ('doc' in start && !next.load(start.doc))) next.applyTemplate('mixed');
    else if ('template' in start) next.applyTemplate(start.template);
    const changed = dock.onDidLayoutChange(() => callbacks.current.onChange(next.toDoc()));
    setApi(dock);
    callbacks.current.onReady(next);

    return () => {
      handle.current = undefined;
      changed.dispose();
      resize.disconnect();
      dock.dispose();
    };
  }, []);

  useLayoutEffect(() => {
    for (const id of PANEL_IDS) api?.getPanel(id)?.api.setTitle(t(panelTitleKey(id)));
  }, [api, t]);

  return <div className="dock-host">
    <div className="dock-surface" ref={container} />
    {api && mounts.length === 0 && <div className="dock-empty">
      <p>{t('layout.empty')}</p>
      <button type="button" className="btn" onClick={onReset ?? (() => handle.current?.applyTemplate('mixed'))}>{t('layout.reset')}</button>
    </div>}
    <DockApiContext.Provider value={api}>
      {mounts.map(({ id, element }) => {
        const Panel = components[id];
        return createPortal(<Panel />, element, id);
      })}
    </DockApiContext.Provider>
  </div>;
}
