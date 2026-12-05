import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { createDockview, type DockviewApi, type DockviewMessages, type DockviewPanelApi, type SerializedDockview } from 'dockview';
import 'dockview/dist/styles/dockview.css';
import type { CurrentLayout, LayoutDoc, TemplateId } from '@shared/types';
import { useT, type T } from '../i18n';
import { AgentsPanel } from '../components/panels/AgentsPanel';
import { ChatPanel } from '../components/panels/ChatPanel';
import { DiffPanel } from '../components/panels/DiffPanel';
import { LimitsPanel } from '../components/panels/LimitsPanel';
import { OfficePanel } from '../components/panels/OfficePanel';
import { PlaceholderPanel } from '../components/panels/PlaceholderPanel';
import { EmptyState } from '../components/ui/State';
import { DockApiContext } from './DockContext';
import { PANEL_IDS, panelTitleKey, type PanelId } from './panels';
import { sanitizeLayout } from './sanitize';
import { applyTemplate } from './templates';

export { usePanelVisible } from './DockContext';

export interface DockHandle {
  applyTemplate(id: TemplateId): void;
  load(doc: LayoutDoc): boolean;
  toDoc(): LayoutDoc;
  reveal(id: PanelId, focus?: boolean): void;
  closedPanels(): PanelId[];
}

interface DockHostProps {
  initial: CurrentLayout | null;
  onChange(doc: LayoutDoc): void;
  onResize?(doc: LayoutDoc): void;
  onReady(api: DockHandle): void;
  onReset?(): void;
}

interface PanelMount {
  id: PanelId;
  element: HTMLElement;
}

const components = {
  chat: ChatPanel,
  office: OfficePanel,
  diff: DiffPanel,
  agents: AgentsPanel,
  limits: LimitsPanel,
  terminal: PlaceholderPanel,
};

function dockMessages(translate: () => T): DockviewMessages {
  return {
    closeTab: title => translate()('panel.close', { title }),
    closeTabPlain: () => translate()('panel.closeUntitled'),
    panelOpened: title => translate()('dock.opened', { title }),
    panelClosed: title => translate()('dock.closed', { title }),
    groupMaximized: title => translate()('dock.maximized', { title }),
    groupRestored: title => translate()('dock.restored', { title }),
    groupFloated: title => translate()('dock.floated', { title }),
    groupDocked: title => translate()('dock.docked', { title }),
    groupPoppedOut: title => translate()('dock.poppedOut', { title }),
    movePickTarget: (source, target, current, total) => translate()('dock.moveTarget', { source, target, current, total }),
    movePickEdge: (position, target) => translate()('dock.moveEdge', { where: translate()(`dock.drop.${position}`, { target }) }),
    moveCommitted: (source, target, position) => translate()('dock.moveCommitted', { source, where: translate()(`dock.drop.${position}`, { target }) }),
    moveCancelled: () => translate()('dock.moveCancelled'),
    moveNotAllowed: () => translate()('dock.moveNotAllowed'),
    moveFloated: title => translate()('dock.floated', { title }),
  };
}

export function DockHost({ initial, onChange, onResize, onReady, onReset }: DockHostProps) {
  const t = useT();
  const container = useRef<HTMLDivElement>(null);
  const handle = useRef<DockHandle>();
  const initialLayout = useRef(initial);
  const callbacks = useRef({ onChange, onResize, onReady, t });
  const [api, setApi] = useState<DockviewApi | null>(null);
  const [mounts, setMounts] = useState<PanelMount[]>([]);

  useLayoutEffect(() => { callbacks.current = { onChange, onResize, onReady, t }; }, [onChange, onResize, onReady, t]);

  useLayoutEffect(() => {
    const host = container.current!;
    const elements = new Map<DockviewPanelApi, PanelMount>();
    let disposed = false;
    let loading = false;
    let finalDoc: LayoutDoc = { v: 1, dock: {} };
    const dock = createDockview(host, {
      disableAutoResizing: true,
      disableFloatingGroups: true,
      // Explicit token theme (styles.css .dockview-theme-ad); the default abyss theme forced dark colors in light mode.
      theme: { name: 'agent-dashboard', className: 'dockview-theme-ad' },
      messages: dockMessages(() => callbacks.current.t),
      // Dockview 8 supplies the DOM binding. Portals keep each panel in App's React tree.
      createComponent: ({ id, name }) => {
        const panelId = PANEL_IDS.find(candidate => candidate === id && candidate === name);
        if (!panelId) throw new Error(`Unknown dock panel: ${id}`);
        const element = document.createElement('div');
        element.className = 'dock-panel';
        element.dataset.panel = panelId;
        element.tabIndex = -1;
        let panelApi: DockviewPanelApi | undefined;
        return {
          element,
          init({ api }) {
            if (disposed) return;
            panelApi = api;
            const mount = { id: panelId, element };
            elements.set(api, mount);
            if (!loading) setMounts(current => [...current, mount]);
          },
          dispose() {
            if (panelApi) elements.delete(panelApi);
            if (!disposed && !loading) setMounts(current => current.filter(mount => mount.element !== element));
          },
        };
      },
    });
    // Docking announcements already have aria-live. Keep app alert and status roles for app messages.
    for (const region of host.querySelectorAll('[aria-live][role="alert"], [aria-live][role="status"]')) {
      region.removeAttribute('role');
    }
    dock.layout(host.clientWidth, host.clientHeight);

    function updateTitles() {
      for (const id of PANEL_IDS) dock.getPanel(id)?.api.setTitle(callbacks.current.t(panelTitleKey(id)));
    }

    function reconcileMounts() {
      const live = new Set(dock.panels.map(panel => panel.api));
      for (const key of elements.keys()) if (!live.has(key)) elements.delete(key);
      setMounts([...elements.values()]);
    }

    const next: DockHandle = {
      applyTemplate(id) {
        if (disposed) return;
        applyTemplate(dock, id);
        if (id === 'mixed') {
          // Keep the child tree and worktree reviews in view alongside Chat by default.
          dock.getPanel('agents')?.api.setActive();
          dock.getPanel('chat')?.api.setActive();
        }
        updateTitles();
      },
      load(doc) {
        if (disposed) return false;
        const clean = sanitizeLayout(doc);
        if (!clean) return false;
        const previous = dock.toJSON();
        loading = true;
        try {
          dock.fromJSON(clean.dock as unknown as SerializedDockview);
        } catch {
          try {
            if (Object.keys(previous.panels).length) dock.fromJSON(previous);
            else dock.clear();
          } catch {
            dock.clear();
          }
          return false;
        } finally {
          loading = false;
          reconcileMounts();
        }
        updateTitles();
        return true;
      },
      toDoc: () => disposed ? finalDoc : { v: 1, dock: { ...dock.toJSON() } },
      reveal(id, focus = true) {
        if (disposed) return;
        const group = dock.activeGroup;
        const panel = dock.getPanel(id) ?? dock.addPanel({ id, component: id, title: callbacks.current.t(panelTitleKey(id)),
          position: group ? { referenceGroup: group, direction: 'within' } : undefined });
        if (!panel.group.api.isVisible && dock.hasMaximizedGroup()) dock.exitMaximizedGroup();
        if (!panel.group.api.isVisible) panel.group.api.setVisible(true);
        panel.api.setActive();
        if (focus) elements.get(panel.api)?.element.focus({ preventScroll: true });
      },
      closedPanels: () => disposed ? [] : PANEL_IDS.filter(id => !dock.getPanel(id)),
    };
    handle.current = next;
    const start = initialLayout.current;
    if (!start || ('doc' in start && !next.load(start.doc))) next.applyTemplate('mixed');
    else if ('template' in start) next.applyTemplate(start.template);
    reconcileMounts();
    const changed = dock.onDidLayoutChange(() => { if (!disposed) callbacks.current.onChange(next.toDoc()); });
    const resize = new ResizeObserver(() => {
      if (disposed) return;
      const { clientWidth: width, clientHeight: height } = host;
      if (width === dock.width && height === dock.height) return;
      // Capture edits that share the observer's turn, then take the new viewport
      // as the baseline even if Dockview clamped a split to a group minimum.
      callbacks.current.onChange(next.toDoc());
      dock.layout(width, height);
      callbacks.current.onResize?.(next.toDoc());
    });
    resize.observe(host);
    setApi(dock);
    callbacks.current.onReady(next);

    return () => {
      finalDoc = next.toDoc();
      disposed = true;
      handle.current = undefined;
      changed.dispose();
      resize.disconnect();
      dock.dispose();
      elements.clear();
    };
  }, []);

  useLayoutEffect(() => {
    for (const id of PANEL_IDS) api?.getPanel(id)?.api.setTitle(t(panelTitleKey(id)));
    // Dockview's default tab updates its accessible name on title changes only.
    // Refresh the main tabs and any open overflow tabs even when the title is unchanged.
    const tabs = new Set<Element>(container.current?.querySelectorAll('.dv-default-tab'));
    for (const panel of api?.panels ?? []) tabs.add(panel.view.tab.element);
    for (const tab of tabs) {
      const title = tab.querySelector('.dv-default-tab-content')?.textContent;
      tab.querySelector('.dv-default-tab-action')?.setAttribute('aria-label', title
        ? t('panel.close', { title }) : t('panel.closeUntitled'));
    }
  }, [api, t]);

  return <div className="dock-host">
    <div className="dock-surface" ref={container} />
    {api && mounts.length === 0 && <div className="dock-empty">
      <EmptyState live title={t('layout.empty')} action={<button type="button" className="btn primary"
        onClick={onReset ?? (() => handle.current?.applyTemplate('mixed'))}>{t('layout.reset')}</button>} />
    </div>}
    <DockApiContext.Provider value={api}>
      {mounts.map(({ id, element }) => {
        const Panel = components[id];
        return createPortal(<Panel />, element, id);
      })}
    </DockApiContext.Provider>
  </div>;
}
