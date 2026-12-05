import { useContext, useEffect, useId, useRef } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { attachTerminal, resizeTerminal, writeTerminal } from '../../coreStore';
import { TerminalHostContext, usePanelVisible } from '../../layout/DockContext';
import { useT } from '../../i18n';
import { xtermTheme } from './xtermTheme';

function readTheme() {
  const style = getComputedStyle(document.documentElement);
  return xtermTheme(key => style.getPropertyValue(key).trim());
}

function copySelection(terminal: Terminal) {
  // xterm's native copy listener puts the current selection on this trusted copy event.
  if (terminal.hasSelection()) document.execCommand('copy');
}

// Visible views of one terminal (panel + drawer) must not fight over its size: only the most
// recently focused view (else the most recently mounted) sends termResize.
type Sink = { send: () => void };
const sinks = new Map<string, { views: Sink[]; focused?: Sink }>();
const owner = (id: string) => { const entry = sinks.get(id); return entry?.focused && entry.views.includes(entry.focused) ? entry.focused : entry?.views.at(-1); };

export function TermView({ terminalId, active, label }: { terminalId: string; active: boolean; label: string }) {
  const t = useT();
  const hint = useId();
  const group = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const instance = useRef<{ terminal: Terminal; fit: FitAddon }>();
  const visible = usePanelVisible(useContext(TerminalHostContext));

  useEffect(() => {
    const terminal = new Terminal({ scrollback: 5000, cursorBlink: false, screenReaderMode: false,
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim(), theme: readTheme() });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(host.current!);
    terminal.textarea?.setAttribute('aria-describedby', hint);
    instance.current = { terminal, fit };
    const observer = new MutationObserver(() => { terminal.options.theme = readTheme(); });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    terminal.attachCustomKeyEventHandler(event => {
      if (!event.ctrlKey || event.altKey || event.metaKey) return true;
      const key = event.key.toLowerCase();
      if (key === 'v') return false; // Let the native paste event reach xterm's paste handler.
      if (!event.shiftKey) return true;
      if (key === 't') return false;
      if (key !== 'tab' && key !== 'c') return true;
      if (event.type === 'keydown') {
        event.preventDefault();
        if (key === 'tab') {
          const controls = group.current?.closest('.pty-panel, .office-actions');
          const target = controls?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"], [data-terminal-toggle]');
          (target ?? group.current)?.focus();
        } else copySelection(terminal);
      }
      return false;
    });
    return () => { observer.disconnect(); instance.current = undefined; terminal.dispose(); };
  }, [hint, terminalId]);

  useEffect(() => {
    if (!active || !visible) return;
    const { terminal, fit } = instance.current!;
    const detach = attachTerminal(terminalId, {
      // Queue RIS in the same parser stream so pending writes cannot follow the reset.
      replay: data => terminal.write('\x1bc' + data),
      data: data => terminal.write(data),
      exit: () => {}, // Exit status arrives in the terminal list as well.
    });
    const input = terminal.onData(data => writeTerminal(terminalId, data));
    let timer: ReturnType<typeof setTimeout>;
    const me: Sink = { send: () => resizeTerminal(terminalId, Math.max(2, Math.min(500, terminal.cols)), Math.max(1, Math.min(200, terminal.rows))) };
    const entry = sinks.get(terminalId) ?? { views: [] };
    sinks.set(terminalId, entry);
    entry.views.push(me);
    const focus = () => { entry.focused = me; me.send(); };
    const element = group.current;
    element?.addEventListener('focusin', focus);
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        fit.fit();
        const cols = Math.max(2, Math.min(500, terminal.cols));
        const rows = Math.max(1, Math.min(200, terminal.rows));
        if (cols !== terminal.cols || rows !== terminal.rows) terminal.resize(cols, rows);
        if (owner(terminalId) === me) resizeTerminal(terminalId, cols, rows);
      }, 50);
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(host.current!);
    schedule();
    return () => {
      observer.disconnect(); clearTimeout(timer); input.dispose(); detach();
      element?.removeEventListener('focusin', focus);
      entry.views.splice(entry.views.indexOf(me), 1);
      if (entry.focused === me) delete entry.focused;
      if (!entry.views.length) sinks.delete(terminalId);
      else owner(terminalId)?.send();
    };
  }, [active, visible, terminalId]);
  return <div className="pty-view" ref={group} role="group" aria-label={label} aria-describedby={hint} tabIndex={-1}>
    <span id={hint} hidden>{t('pty.leave')}</span><div className="pty-host" ref={host} />
  </div>;
}
