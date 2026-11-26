import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ConvLine, FileDiff, Provider, Tokens } from '@shared/types';
import { onTerminal, send } from '../ws';
import { formatTokens } from './AgentCard';
import { DiffView } from './DiffView';

export type TerminalTab = 'conv' | 'diff';
export interface TerminalTarget {
  id: string;
  provider: Provider;
  model: string | null;
  task: string;
  tokens: Tokens | null;
  duration: string;
  project: string;
}

type TerminalProps = {
  target: TerminalTarget;
  connected: boolean;
  onClose: () => void;
  initialTab: TerminalTab;
};

type Size = { w: number; h: number };
const sizeKey = 'ad-term';

function loadSize(): Size | null {
  try {
    const size = JSON.parse(localStorage.getItem(sizeKey) ?? 'null');
    if (size && Number.isFinite(size.w) && size.w > 0 && Number.isFinite(size.h) && size.h > 0) {
      return { w: size.w, h: size.h };
    }
  } catch { /* Use the stylesheet size when storage is unavailable. */ }
  return null;
}

function TranscriptLine({ line }: { line: ConvLine }) {
  const [expanded, setExpanded] = useState(false);
  const output = line.kind === 'out' && !expanded ? line.text.split(/\r?\n/) : null;
  const folded = output !== null && output.length > 40;
  return (
    <div className={`l c-${line.kind}`}>
      {folded ? output.slice(0, 40).join('\n') : line.text}
      {folded && <div><button type="button" className="linkbtn" onClick={() => setExpanded(true)}>devamını göster</button></div>}
    </div>
  );
}

function TerminalContent({ target, connected, initialTab }: Omit<TerminalProps, 'onClose'>) {
  const [tab, setTab] = useState(initialTab);
  const [transcript, setTranscript] = useState<{ lines: ConvLine[]; generation: number }>({ lines: [], generation: 0 });
  const [files, setFiles] = useState<FileDiff[]>([]);
  const body = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const scrollTop = useRef(0);
  const prependFrom = useRef<number | null>(null);
  const generation = useRef(0);
  const pendingOlder = useRef<number | null>(null);
  const hasMore = useRef(false);
  const oldestSeq = useRef<number>();
  const { id, tokens, duration, project } = target;

  useEffect(() => {
    if (!connected) return;
    pendingOlder.current = null;
    hasMore.current = false;
    const stop = onTerminal(message => {
      if (message.targetId !== id) return;
      if (message.type === 'diff') {
        setFiles(message.files);
      } else if (message.reset) {
        const nextGeneration = ++generation.current;
        hasMore.current = message.hasMore;
        oldestSeq.current = message.lines[0]?.seq;
        prependFrom.current = null;
        setTranscript({ lines: message.lines, generation: nextGeneration });
      } else if (message.older) {
        const requestedGeneration = pendingOlder.current;
        pendingOlder.current = null;
        if (requestedGeneration !== generation.current) return;
        hasMore.current = message.hasMore;
        if (!message.lines.length) return;
        oldestSeq.current = message.lines[0].seq;
        if (body.current && !body.current.classList.contains('nopad')) {
          prependFrom.current = body.current.scrollHeight;
          scrollTop.current = body.current.scrollTop;
        }
        setTranscript(current => ({ ...current, lines: [...message.lines, ...current.lines] }));
      } else if (message.lines.length) {
        // An append's hasMore refers to the server's append offset, not the client's oldest line.
        setTranscript(current => ({ ...current, lines: [...current.lines, ...message.lines] }));
      }
    });
    send({ type: 'subscribe', targetId: id });
    return () => {
      stop();
      send({ type: 'unsubscribe', targetId: id });
    };
  }, [connected, id]);

  useLayoutEffect(() => {
    const viewport = body.current;
    if (!viewport || tab !== 'conv') return;
    if (prependFrom.current !== null) {
      scrollTop.current += viewport.scrollHeight - prependFrom.current;
      prependFrom.current = null;
    }
    viewport.scrollTop = follow.current ? viewport.scrollHeight : scrollTop.current;
    scrollTop.current = viewport.scrollTop;
  }, [transcript, tab]);

  function requestOlder() {
    const first = transcript.lines[0];
    if (!connected || !first || !hasMore.current || pendingOlder.current !== null) return;
    if (generation.current !== transcript.generation || first.seq !== oldestSeq.current) return;
    // Keep a stale request pending until its reply arrives. The protocol has no request ID.
    pendingOlder.current = generation.current;
    follow.current = false;
    send({ type: 'older', targetId: id, beforeSeq: first.seq });
  }

  return (
    <>
      <div className="ttabs">
        <button type="button" id="tt1" className={tab === 'conv' ? 'on' : undefined} aria-pressed={tab === 'conv'}
          onClick={() => setTab('conv')}>Konuşma</button>
        <button type="button" id="tt2" className={tab === 'diff' ? 'on' : undefined} aria-pressed={tab === 'diff'}
          onClick={() => setTab('diff')}>Değişiklikler ({files.length})</button>
      </div>
      <div className="tstat" id="tstat">
        <span>giriş <b>{formatTokens(tokens?.input ?? null)}</b></span>
        <span>çıkış <b>{formatTokens(tokens?.output ?? null)}</b></span>
        <span>önbellek <b>{formatTokens(tokens?.cache ?? null)}</b></span>
        <span>süre <b>{duration}</b></span>
        <span title={project}>dizin <b>{project}</b></span>
      </div>
      <div className={tab === 'diff' ? 'tbody nopad' : 'tbody'} id="tbody" ref={body} tabIndex={0}
        onScroll={({ currentTarget }) => {
          if (tab !== 'conv') return;
          scrollTop.current = currentTarget.scrollTop;
          follow.current = currentTarget.scrollHeight - currentTarget.clientHeight - currentTarget.scrollTop <= 1;
          if (currentTarget.scrollTop <= 0) requestOlder();
        }}
        onWheel={({ currentTarget, deltaY }) => {
          if (tab === 'conv' && deltaY < 0 && currentTarget.scrollTop <= 0) requestOlder();
        }}>
        {tab === 'diff' ? <DiffView files={files} /> : <>
          {transcript.lines.map(line => <TranscriptLine key={`${transcript.generation}:${line.seq}`} line={line} />)}
          <span className="cursor" aria-hidden="true" />
        </>}
      </div>
    </>
  );
}

export function Terminal({ target, connected, initialTab, onClose }: TerminalProps) {
  const [size, setSize] = useState(loadSize);
  const [maximized, setMaximized] = useState(false);
  const terminal = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const element = terminal.current;
    if (!element || maximized || typeof ResizeObserver === 'undefined') return;
    const { width, height } = element.style;
    const observer = new ResizeObserver(() => {
      // Native CSS resizing changes inline dimensions. Viewport changes only change computed dimensions.
      if ((element.style.width === width && element.style.height === height) || !element.offsetWidth) return;
      const next = { w: element.offsetWidth, h: element.offsetHeight };
      setSize(next);
      try { localStorage.setItem(sizeKey, JSON.stringify(next)); } catch { /* Keep the size for this open terminal. */ }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [maximized, size]);

  function resetSize() {
    if (terminal.current) {
      terminal.current.style.width = '';
      terminal.current.style.height = '';
    }
    setMaximized(false);
    setSize(null);
    try { localStorage.removeItem(sizeKey); } catch { /* The default size still applies. */ }
  }

  const title = `${target.provider} · ${target.model ?? '—'} — ${target.task || '—'}`;
  return (
    <div className="shade open" id="tshade" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div className={maximized ? 'term max' : 'term'} id="term" ref={terminal} role="dialog" aria-modal="true" aria-labelledby="ttitle"
        style={size ? { width: size.w, height: size.h } : undefined}>
        <div className="tbar">
          <div className="dots">
            <button type="button" title="Kapat" aria-label="Kapat" autoFocus onClick={onClose} />
            <button type="button" title="Varsayılan boyut" aria-label="Varsayılan boyut" onClick={resetSize} />
            <button type="button" title="Tam ekran" aria-label="Tam ekran" aria-pressed={maximized} onClick={() => setMaximized(value => !value)} />
          </div>
          <div className="title" id="ttitle" title={title}>{title}</div>
          <span className="ro">salt okunur</span>
        </div>
        <TerminalContent key={target.id} target={target} initialTab={initialTab} connected={connected} />
      </div>
    </div>
  );
}
