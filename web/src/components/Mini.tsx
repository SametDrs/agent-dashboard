import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { AgentStatus, Limits } from '@shared/types';
import { Mascot } from '../mascots';
import { providerName } from './SessionGrid';

type PiPApi = { requestWindow(options: { width: number; height: number }): Promise<Window> };
type MiniPanel = Window | 'fallback' | null;

function copyStyles(target: Document) {
  target.documentElement.lang = document.documentElement.lang;
  target.title = 'Agent Dashboard';
  for (const sheet of document.querySelectorAll<HTMLLinkElement | HTMLStyleElement>('link[rel="stylesheet"], style')) {
    const copy = sheet.cloneNode(true) as HTMLLinkElement | HTMLStyleElement;
    if (copy instanceof HTMLLinkElement && sheet instanceof HTMLLinkElement) copy.href = sheet.href;
    target.head.append(copy);
  }
}

export function useMiniPanel() {
  const [panel, setPanel] = useState<MiniPanel>(null);
  const pip = useRef<Window | null>(null);
  const opening = useRef(false);
  const request = useRef(0);

  useEffect(() => () => {
    request.current++;
    pip.current?.close();
    pip.current = null;
  }, []);

  const close = useCallback(() => {
    request.current++;
    opening.current = false;
    const current = pip.current;
    pip.current = null;
    current?.close();
    setPanel(null);
  }, []);

  const toggle = useCallback(async () => {
    if (panel || opening.current) {
      close();
      return;
    }
    const api = (window as Window & { documentPictureInPicture?: PiPApi }).documentPictureInPicture;
    if (!api) {
      setPanel('fallback');
      return;
    }
    const id = ++request.current;
    opening.current = true;
    try {
      const popup = await api.requestWindow({ width: 320, height: 220 });
      if (request.current !== id) {
        popup.close();
        return;
      }
      pip.current = popup;
      copyStyles(popup.document);
      popup.addEventListener('pagehide', () => {
        if (pip.current === popup) {
          pip.current = null;
          setPanel(null);
        }
      }, { once: true });
      setPanel(popup);
    } catch {
      if (request.current === id) {
        pip.current?.close();
        pip.current = null;
        setPanel('fallback');
      }
    } finally {
      if (request.current === id) opening.current = false;
    }
  }, [close, panel]);

  return { panel, close, toggle };
}

export function Mini({ panel, limits, counts, threshold, onClose }: {
  panel: NonNullable<MiniPanel>;
  limits: Limits;
  counts: Record<AgentStatus, number>;
  threshold: number;
  onClose: () => void;
}) {
  const rows = [['claude', limits.claude.fiveHour], ['codex', limits.codex.fiveHour], ['agy', limits.agy.geminiFiveHour]] as const;
  const content = (
    <aside className={panel === 'fallback' ? 'mini in-page' : 'mini pip'} aria-label="Mini mod">
      <div className="mt">
        <span>● agent-dashboard</span><button type="button" className="x" style={{ fontSize: 16 }} aria-label="Mini modu kapat" onClick={onClose}>×</button>
      </div>
      <div className="mb">
        {rows.map(([provider, limit]) => (
          <div className="mrow" key={provider}>
            <span data-m2={provider}><Mascot provider={provider} size={18} /></span><span>{providerName[provider]}</span>
            <div className="bar"><div style={{
              width: `${Math.min(100, limit?.usedPct ?? 0)}%`,
              background: limit && limit.usedPct >= threshold ? 'var(--warn)' : `var(--${provider})`,
            }} /></div>
            <span>{limit ? `${Math.round(limit.usedPct)}%` : '—'}</span>
          </div>
        ))}
      </div>
      <div className="mfoot"><span><b>●</b> {counts.run} çalışıyor</span><span className="w">{counts.stuck} takıldı</span><span>{counts.err} hata</span></div>
    </aside>
  );
  return panel === 'fallback' ? content : createPortal(content, panel.document.body);
}
