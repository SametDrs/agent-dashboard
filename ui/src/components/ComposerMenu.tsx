import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { usePanelVisible } from '../layout/DockContext';

const gap = 6;
const inset = 8;

function positionMenu(anchor: DOMRect, menu: HTMLElement) {
  const { clientWidth, clientHeight } = document.documentElement;
  const viewportWidth = clientWidth || window.innerWidth;
  const viewportHeight = clientHeight || window.innerHeight;
  const { width, height } = menu.getBoundingClientRect();
  const left = anchor.left + width <= viewportWidth - inset ? anchor.left : anchor.right - width;
  const above = anchor.top - gap - height;
  const below = anchor.bottom + gap;
  const fitsBelow = below + height <= viewportHeight - inset;
  const hasMoreRoomAbove = anchor.top > viewportHeight - anchor.bottom;
  const top = above >= inset || (!fitsBelow && hasMoreRoomAbove) ? above : below;
  menu.style.left = `${Math.max(inset, Math.min(left, viewportWidth - inset - width))}px`;
  menu.style.top = `${Math.max(inset, Math.min(top, viewportHeight - inset - height))}px`;
}

export function ComposerMenu({ label, children }: { label: string; children: (close: () => void) => ReactNode }) {
  const id = useId();
  const trigger = useRef<HTMLElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const visible = usePanelVisible('chat');

  useLayoutEffect(() => {
    if (open && !visible) setOpen(false);
    if (trigger.current && actions.current) positionMenu(trigger.current.getBoundingClientRect(), actions.current);
  });

  useEffect(() => {
    const anchor = trigger.current;
    const menu = actions.current;
    if (!open || !visible || !anchor || !menu) return;
    const panel = anchor.closest('.dock-panel');
    const chat = anchor.closest('.workspace-chat');
    const contains = (target: Node | null) => anchor.contains(target) || menu.contains(target);
    const dismiss = (restoreFocus = false) => {
      setOpen(false);
      if (restoreFocus && menu.contains(document.activeElement)) anchor.focus({ preventScroll: true });
    };
    function dismissOutside(event: Event) {
      if (event.target instanceof Node && !contains(event.target)) dismiss();
    }
    function onEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      dismiss(true);
    }
    const reposition = () => {
      const bounds = anchor.getBoundingClientRect();
      let left = Math.max(bounds.left, 0);
      let top = Math.max(bounds.top, 0);
      let right = Math.min(bounds.right, document.documentElement.clientWidth || window.innerWidth);
      let bottom = Math.min(bounds.bottom, document.documentElement.clientHeight || window.innerHeight);
      for (const container of [panel, chat]) {
        if (!container) continue;
        const clip = container.getBoundingClientRect();
        left = Math.max(left, clip.left);
        top = Math.max(top, clip.top);
        right = Math.min(right, clip.right);
        bottom = Math.min(bottom, clip.bottom);
      }
      if (left >= right || top >= bottom) dismiss(true);
      else positionMenu(bounds, menu);
    };
    function onScroll(event: Event) {
      const target = event.target;
      if (target === window || (target instanceof Node && target.contains(anchor))) reposition();
    }
    const resize = () => dismiss(true);
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(reposition);
    if (panel) observer?.observe(panel);
    if (chat) observer?.observe(chat);
    observer?.observe(anchor);
    document.addEventListener('pointerdown', dismissOutside, true);
    document.addEventListener('click', dismissOutside, true);
    document.addEventListener('focusin', dismissOutside);
    document.addEventListener('keydown', onEscape, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', resize);
    return () => {
      observer?.disconnect();
      document.removeEventListener('pointerdown', dismissOutside, true);
      document.removeEventListener('click', dismissOutside, true);
      document.removeEventListener('focusin', dismissOutside);
      document.removeEventListener('keydown', onEscape, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', resize);
    };
  }, [open, visible]);

  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }

  function onTab(event: ReactKeyboardEvent) {
    if (event.key !== 'Tab' || !actions.current) return;
    const buttons = actions.current.querySelectorAll<HTMLButtonElement>('button:enabled');
    const first = buttons[0];
    const last = buttons[buttons.length - 1];
    if (!event.shiftKey && event.target === trigger.current) {
      event.preventDefault();
      first?.focus();
    } else if (event.shiftKey && event.target === first) {
      event.preventDefault();
      trigger.current?.focus({ preventScroll: true });
    } else if (!event.shiftKey && event.target === last) {
      // Resume normal tab order from the trigger's location in the dock.
      close();
    }
  }

  const expanded = open && visible;
  return (
    <details className="cmenu" open={expanded}>
      <summary ref={trigger} aria-label={label} aria-expanded={expanded} aria-controls={expanded ? id : undefined}
        onClick={event => { event.preventDefault(); setOpen(!expanded); }} onKeyDown={onTab}>⋯</summary>
      {expanded && createPortal(
        <div className="cmenu-actions" id={id} ref={actions} onKeyDown={onTab}>{children(close)}</div>,
        document.body,
      )}
    </details>
  );
}
