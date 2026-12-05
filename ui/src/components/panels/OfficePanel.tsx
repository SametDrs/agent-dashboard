import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import type { Provider } from '@shared/types';
import { useT } from '../../i18n';
import { useDockView, usePanelVisible } from '../../layout/DockContext';
import { deriveActors, type OfficeActor } from '../../office/actors';
import { parseAtlas, type AtlasDef } from '../../office/atlas';
import atlasJson from '../../office/assets/atlas.json';
import { bundledCatalog, type FloorMap } from '../../office/floor';
import { buildFloor, templateLayout } from '../../office/layout';
import { FloorStrip, type OfficeFloor } from '../../office/FloorStrip';
import { drawScene, hitTest } from '../../office/render';
import { OfficeSim, type ActorView } from '../../office/sim';
import { providerName } from '../SessionGrid';

const atlasUrl = new URL('../../office/assets/atlas.png', import.meta.url).href;
const tile = atlasJson.tile;
const appearances = Object.keys(atlasJson.characters);
const providers = Object.keys(providerName) as Provider[];
const stillMs = 2000;
const maxFrameDeltaMs = 1000;
const bubbleFrameMs = 250;

let image: HTMLImageElement | undefined;
let loadedAtlas: { image: HTMLImageElement; def: AtlasDef } | undefined;

function useAtlas() {
  const [atlas, setAtlas] = useState(loadedAtlas);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (loadedAtlas) {
      setAtlas(loadedAtlas);
      return;
    }
    if (!image) {
      const pending = new Image();
      image = pending;
      pending.addEventListener('load', () => {
        try {
          const def = parseAtlas(atlasJson, { width: pending.naturalWidth, height: pending.naturalHeight });
          loadedAtlas = { image: pending, def };
        } catch { image = undefined; }
      }, { once: true });
      pending.addEventListener('error', () => { image = undefined; }, { once: true });
    }
    const current = image;
    const ready = () => { setAtlas(loadedAtlas); setFailed(!loadedAtlas); };
    current.addEventListener('load', ready, { once: true });
    current.addEventListener('error', ready, { once: true });
    if (!current.src) current.src = atlasUrl;
    return () => {
      current.removeEventListener('load', ready);
      current.removeEventListener('error', ready);
    };
  }, []);
  return { atlas, failed };
}

/** Built floors are plain data; an equal rebuild keeps the running sim and its seated actors. */
function sameFloor(a: FloorMap, b: FloorMap) {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function sameActors(a: OfficeActor[], b: OfficeActor[]) {
  return a === b || (a.length === b.length && a.every((actor, i) => {
    const next = b[i];
    return actor.id === next.id && actor.kind === next.kind && actor.provider === next.provider &&
      actor.workspaceId === next.workspaceId && actor.roleId === next.roleId && actor.parentId === next.parentId &&
      actor.label === next.label && actor.mood === next.mood && actor.sessionId === next.sessionId &&
      actor.agentId === next.agentId && actor.appearance === next.appearance &&
      actor.approval?.id === next.approval?.id && actor.approval?.sessionId === next.approval?.sessionId;
  }));
}

function sameActorViews(a: ActorView[], b: ActorView[]) {
  return a.length === b.length && a.every((actor, i) => {
    const next = b[i];
    return actor.id === next.id && actor.x === next.x && actor.y === next.y && actor.facing === next.facing &&
      actor.frame === next.frame && actor.mood === next.mood && actor.leaving === next.leaving &&
      actor.appearance === next.appearance && actor.deskId === next.deskId;
  });
}

function useOfficeCanvas(floor: FloorMap, floorId: string | null, actors: OfficeActor[], visible: boolean) {
  const { atlas, failed } = useAtlas();
  const viewport = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const drawnActors = useRef<ActorView[]>([]);
  const hover = useRef<string | null>(null);
  const wake = useRef((update?: () => void) => update?.());
  const onPaint = useRef<(() => void) | undefined>(undefined);
  const frames = useRef(0);
  const sim = useMemo(() => new OfficeSim(floor, 1), [floor, floorId]);
  const applied = useRef<{ sim: OfficeSim; actors: OfficeActor[] }>();
  const [hasDrawnActors, setHasDrawnActors] = useState(false);
  const [surface, setSurface] = useState({ scale: 1, dpr: 1 });
  const { scale, dpr } = surface;
  const width = floor.cols * tile * scale;
  const height = floor.rows * tile * scale;

  useLayoutEffect(() => {
    const element = viewport.current!;
    let resolution: MediaQueryList | undefined;
    const measure = () => {
      const fit = Math.min(element.clientWidth / (floor.cols * tile), element.clientHeight / (floor.rows * tile));
      const scale = fit >= 2 ? Math.floor(fit) : Math.max(1, Math.floor(fit * 4) / 4);
      const dpr = window.devicePixelRatio || 1;
      setSurface(previous => previous.scale === scale && previous.dpr === dpr ? previous : { scale, dpr });
    };
    const watchResolution = () => {
      resolution?.removeEventListener('change', watchResolution);
      measure();
      resolution = window.matchMedia?.(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      resolution?.addEventListener('change', watchResolution);
    };
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(element);
    window.addEventListener('resize', measure);
    watchResolution();
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      resolution?.removeEventListener('change', watchResolution);
    };
  }, [floor]);

  useLayoutEffect(() => {
    drawnActors.current = [];
    hover.current = null;
    setHasDrawnActors(false);
    if (canvas.current) canvas.current.dataset.settled = 'false';
  }, [sim]);

  useEffect(() => {
    if (!visible || !atlas || !canvas.current) return;
    const element = canvas.current;
    const context = element.getContext('2d');
    if (!context) return;
    const ctx = context;
    const sprites = atlas;
    let frameRequest: number | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let lastTime: number | undefined;
    let lastMotion: number | undefined;
    let needsPaint = true;
    let paintedHover: string | null = null;
    let paintedBubbleFrame: number | undefined;
    let sleeping = false;
    const canDraw = () => document.visibilityState !== 'hidden';

    function schedule() {
      if (canDraw() && frameRequest === undefined) frameRequest = requestAnimationFrame(draw);
    }

    function draw(time: number) {
      frameRequest = undefined;
      if (!canDraw()) return;
      const moving = advanceTime(time);
      const next = sim.view();
      const bubbleFrame = Math.floor(time / bubbleFrameMs) % 2;
      const hasBubble = next.some(actor => !actor.leaving && actor.mood === 'approval');
      if (moving || lastMotion === undefined) lastMotion = time;
      if (needsPaint || paintedHover !== hover.current || (hasBubble && paintedBubbleFrame !== bubbleFrame) ||
        !sameActorViews(drawnActors.current, next)) {
        const populationChanged = Boolean(drawnActors.current.length) !== Boolean(next.length);
        drawnActors.current = next;
        paintedHover = hover.current;
        paintedBubbleFrame = bubbleFrame;
        drawScene(ctx, sprites, floor, next, { scale: scale * dpr, frame: bubbleFrame * 16, hoverId: paintedHover });
        element.dataset.frames = String(++frames.current);
        if (populationChanged) setHasDrawnActors(Boolean(next.length));
        needsPaint = false;
        onPaint.current?.();
      }
      const settled = String(sim.isSettled());
      if (element.dataset.settled !== settled) element.dataset.settled = settled;
      if (time - lastMotion < stillMs) schedule();
      else sleep();
    }

    function advanceTime(time: number) {
      const elapsed = Math.max(0, time - (lastTime ?? time));
      lastTime = Math.max(lastTime ?? time, time);
      // Sleeping time skips unchanged steps and still reaches the next lounge deadline.
      return sleeping ? sim.tickWhileStill(elapsed) : sim.tick(Math.min(elapsed, maxFrameDeltaMs));
    }

    function sleep() {
      sleeping = true;
      const delay = sim.nextEventIn();
      if (delay === null) return;
      const now = performance.now();
      const sinceLastFrame = Math.max(0, now - (lastTime ?? now));
      idleTimer = setTimeout(wakeForEvent, Math.max(0, Math.ceil(delay - sinceLastFrame)));
    }

    function wakeForEvent() {
      idleTimer = undefined;
      if (!canDraw()) return;
      if (advanceTime(performance.now())) {
        sleeping = false;
        schedule();
      } else sleep();
    }

    function resume(update?: () => void) {
      if (canDraw() && lastTime !== undefined && (sleeping || update)) advanceTime(performance.now());
      update?.();
      clearTimeout(idleTimer);
      idleTimer = undefined;
      sleeping = false;
      lastMotion = undefined;
      schedule();
    }

    function pause() {
      if (frameRequest !== undefined) cancelAnimationFrame(frameRequest);
      clearTimeout(idleTimer);
      frameRequest = idleTimer = lastTime = undefined;
      sleeping = false;
    }

    function visibilityChanged() { if (canDraw()) resume(); else pause(); }

    wake.current = resume;
    document.addEventListener('visibilitychange', visibilityChanged);
    resume();
    return () => {
      pause();
      wake.current = update => update?.();
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, [atlas, floor, scale, sim, visible, dpr]);

  useEffect(() => {
    if (applied.current?.sim === sim && sameActors(applied.current.actors, actors)) return;
    applied.current = { sim, actors };
    wake.current(() => {
      sim.update(actors);
      if (canvas.current && !sim.isSettled()) canvas.current.dataset.settled = 'false';
    });
  }, [actors, sim]);

  return { viewport, canvas, drawnActors, hover, wake, onPaint, scale, dpr, width, height, failed, hasDrawnActors };
}

export function OfficePanel() {
  const t = useT();
  const { office, officeFloorId, officeElevator, pickFloor, workspaces, limitCards, openApproval, pickSession, changeDialog,
    snapshotEpoch } = useDockView();
  const visible = usePanelVisible('office');
  const providerSettings = limitCards.enabledProviders;
  const enabled = useMemo(() => providers.filter(provider => providerSettings?.[provider] !== false), [providerSettings]);
  const roleIds = useMemo(() => office.roles.map(role => role.id), [office.roles]);
  const floorId = workspaces.some(workspace => workspace.id === officeFloorId && !workspace.archived) ? officeFloorId : null;
  const stored = floorId === null ? undefined : office.layouts[floorId];
  const template = useMemo(() => templateLayout({ providers: enabled, roleIds }, bundledCatalog), [enabled, roleIds]);
  const layout = stored?.layout ?? template;
  const built = useMemo(() => buildFloor(layout, bundledCatalog, { providers: enabled, roleIds }), [layout, enabled, roleIds]);
  const [floor, setFloor] = useState(built);
  if (!sameFloor(floor, built)) setFloor(built);
  const requested = useRef({ epoch: snapshotEpoch, floors: new Set<string>() });
  const { loadOfficeLayout } = office;
  useEffect(() => {
    // A snapshot clears the cache, so each floor is asked once per snapshot.
    if (requested.current.epoch !== snapshotEpoch) requested.current = { epoch: snapshotEpoch, floors: new Set() };
    if (floorId === null || stored || requested.current.floors.has(floorId)) return;
    requested.current.floors.add(floorId);
    void loadOfficeLayout(floorId);
  }, [floorId, stored, snapshotEpoch, loadOfficeLayout]);
  const overrides = layout.appearances;
  const allActors = useMemo(() => deriveActors({ ...office, appearances, overrides, enabledProviders: new Set(enabled) }),
    [office, enabled, overrides]);
  const floors = useMemo(() => {
    const open = workspaces.filter(workspace => !workspace.archived).map(({ id, name }): OfficeFloor =>
      ({ id, name, running: 0, approvals: 0 }));
    const byId = new Map(open.map(floor => [floor.id, floor]));
    const pending = new Map(office.sessions.map(session => [session.id, session.pending.length]));
    for (const actor of allActors) {
      const floor = byId.get(actor.workspaceId);
      if (!floor) continue;
      if (actor.mood === 'work') floor.running++;
      if (actor.sessionId) floor.approvals += pending.get(actor.sessionId) ?? 0;
    }
    return open;
  }, [workspaces, allActors, office.sessions]);
  const floorIndex = floors.findIndex(floor => floor.id === officeFloorId);
  const workspace = floors[floorIndex];
  const currentId = workspace?.id ?? null;
  const actors = useMemo(() => allActors.filter(actor => actor.workspaceId === currentId), [allActors, currentId]);
  const scene = useOfficeCanvas(floor, currentId, actors, visible);
  const [selection, setSelection] = useState<{ actorId?: string; deskId?: string } | null>(null);
  const [compact, setCompact] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const drawer = useRef<HTMLElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const focusTimer = useRef<ReturnType<typeof setTimeout>>();
  const previousFloor = useRef({ id: currentId, index: floorIndex });
  const heading = useId();
  const actor = actors.find(actor => actor.id === selection?.actorId);
  const desk = floor.desks.find(desk => desk.id === selection?.deskId);
  const drawerOpen = !!(actor || desk);

  useLayoutEffect(() => {
    const element = panel.current!;
    const measure = () => setCompact(element.clientWidth < 520);
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(element);
    window.addEventListener('resize', measure);
    measure();
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure); };
  }, []);

  useLayoutEffect(() => {
    const previous = previousFloor.current;
    previousFloor.current = { id: currentId, index: floorIndex };
    if (!visible || !officeElevator || previous.id === currentId || previous.id === null || currentId === null) return;
    const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (motion?.matches) return;
    const direction = floorIndex < previous.index ? -1 : 1;
    // Slide the scrolling viewport inside the clipped stage: moving its content would add a scrollbar and rescale.
    const animation = scene.viewport.current?.animate?.([
      { transform: `translateY(${direction * 100}%)` }, { transform: 'translateY(0)' },
    ], { duration: 400, easing: 'ease-out' });
    const change = () => { if (motion?.matches) animation?.cancel(); };
    motion?.addEventListener('change', change);
    return () => { motion?.removeEventListener('change', change); animation?.cancel(); };
  }, [currentId, floorIndex, officeElevator, scene.viewport, visible]);

  useLayoutEffect(() => { setSelection(null); }, [floor, currentId, visible]);
  useLayoutEffect(() => {
    const element = drawer.current;
    const bounds = stage.current;
    const canvas = scene.canvas.current;
    if (!element || !bounds || !canvas) return;
    const position = () => {
      const anchor = scene.drawnActors.current.find(item => item.id === actor?.id);
      const x = anchor ? anchor.x + tile / 2 : desk ? (desk.x + 1) * tile : floor.cols * tile / 2;
      const y = anchor ? anchor.y : desk ? desk.y * tile : tile;
      const roomRect = canvas.getBoundingClientRect();
      const stageRect = bounds.getBoundingClientRect();
      // Use the displayed canvas size so the drawer matches what hit testing sees.
      const shown = roomRect.width > 0 ? roomRect.width / (floor.cols * tile) : scene.scale;
      const anchorX = roomRect.left - stageRect.left + x * shown;
      const anchorY = roomRect.top - stageRect.top + y * shown;
      const top = anchorY < bounds.clientHeight / 2 ? anchorY + tile * shown
        : anchorY - tile * shown - element.offsetHeight;
      element.style.left = `${Math.max(0, Math.min(anchorX - element.offsetWidth / 2, bounds.clientWidth - element.offsetWidth))}px`;
      element.style.top = `${Math.max(0, Math.min(top, bounds.clientHeight - element.offsetHeight))}px`;
    };
    scene.onPaint.current = position;
    position();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(position);
    observer?.observe(bounds);
    observer?.observe(element);
    const viewport = scene.viewport.current;
    viewport?.addEventListener('scroll', position);
    return () => {
      scene.onPaint.current = undefined;
      observer?.disconnect();
      viewport?.removeEventListener('scroll', position);
    };
  }, [actor?.id, desk, floor, scene.canvas, scene.drawnActors, scene.onPaint, scene.scale, scene.viewport, selection]);

  useEffect(() => {
    if (!drawerOpen) return;
    drawer.current?.focus({ preventScroll: true });
    function outside(event: PointerEvent) {
      if (drawer.current?.contains(event.target as Node)) return;
      setSelection(null);
      // The press moves focus first; return it to the opener only if it landed nowhere.
      clearTimeout(focusTimer.current);
      const opener = previousFocus.current;
      focusTimer.current = setTimeout(() => {
        focusTimer.current = undefined;
        const active = document.activeElement;
        if (!active || active === document.body) opener?.focus({ preventScroll: true });
      });
    }
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [drawerOpen]);

  useEffect(() => () => clearTimeout(focusTimer.current), []);

  function closeDrawer() {
    setSelection(null);
    previousFocus.current?.focus({ preventScroll: true });
  }

  function showActor(actor: OfficeActor, trigger: HTMLElement) {
    previousFocus.current = trigger;
    setSelection({ actorId: actor.id });
  }

  function hit(event: MouseEvent<HTMLCanvasElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    return hitTest(floor, scene.drawnActors.current, (event.clientX - rect.left) * event.currentTarget.width / rect.width,
      (event.clientY - rect.top) * event.currentTarget.height / rect.height, scene.scale * scene.dpr);
  }

  function clickCanvas(event: MouseEvent<HTMLCanvasElement>) {
    scene.wake.current();
    const target = hit(event);
    if (target && 'actorId' in target) {
      const clicked = actors.find(actor => actor.id === target.actorId);
      if (target.part === 'bubble' && clicked?.approval) {
        setSelection(null);
        openApproval(clicked.approval);
      } else if (clicked) showActor(clicked, event.currentTarget);
      return;
    }
    const desk = target && floor.desks.find(desk => desk.id === target.deskId);
    if (!desk) { closeDrawer(); return; }
    const seated = scene.drawnActors.current.find(item => item.deskId === desk.id && !item.leaving &&
      item.x === desk.seat.x * tile && item.y === desk.seat.y * tile);
    const occupant = actors.find(actor => actor.id === seated?.id);
    if (occupant) showActor(occupant, event.currentTarget);
    else {
      previousFocus.current = event.currentTarget;
      setSelection({ deskId: desk.id });
    }
  }

  function actorAction(actor: OfficeActor, tab: 'conv' | 'diff') {
    setSelection(null);
    if (actor.kind === 'native' && actor.agentId) {
      changeDialog({ type: 'agent', id: actor.agentId, tab, parentId: actor.parentId ?? undefined });
    } else if (actor.sessionId) {
      if (tab === 'conv') pickSession(actor.sessionId);
      else changeDialog({ type: 'session', id: actor.sessionId, tab });
    }
  }

  const floorName = workspace?.name ?? t('panel.office');
  const roleName = (id?: string | null) => office.roles.find(role => role.id === id)?.name;
  const deskLabel = desk?.provider ? providerName[desk.provider] : roleName(desk?.roleId) ?? t('office.spareDesk');
  const canDiff = actor?.kind === 'native' || office.sessions.some(session => session.id === actor?.sessionId && session.nativeId);
  return <div className={`office-panel${compact ? ' office-compact' : ''}`} ref={panel} onKeyDown={event => {
    if (drawerOpen && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeDrawer(); }
  }}>
    {floors.length > 0 && <FloorStrip floors={floors} currentId={currentId} onPick={pickFloor} />}
    <div className="office-stage" ref={stage}>
      <div className="office-viewport" ref={scene.viewport}>
        <div className="office-scene" style={{ width: scene.width, height: scene.height }}>
          <canvas ref={scene.canvas} role="img" tabIndex={-1} data-frames="0" data-settled="false"
        aria-label={t('office.summary', { floor: floorName, n: actors.length })}
        width={Math.round(scene.width * scene.dpr)} height={Math.round(scene.height * scene.dpr)}
        onClick={clickCanvas}
        onPointerMove={event => {
          const target = hit(event);
          scene.hover.current = target && 'actorId' in target ? target.actorId : null;
          event.currentTarget.style.cursor = target ? 'pointer' : '';
          scene.wake.current();
        }}
        onPointerLeave={event => { event.currentTarget.style.cursor = ''; scene.hover.current = null; scene.wake.current(); }} />
        </div>
      </div>
      {stored?.corrupt && <p className="office-notice" role="status">{t('office.layoutCorrupt')}</p>}
      {scene.failed ? <p className="office-empty" role="alert">{t('office.atlasError')}</p>
        : !actors.length && !scene.hasDrawnActors && <p className="office-empty">{t(currentId === null ? 'office.noFloor' : 'office.empty')}</p>}
      {selection && drawerOpen && <section className="office-drawer" ref={drawer} role="dialog" aria-labelledby={heading}
        tabIndex={-1}>
        <header><strong id={heading}>{actor?.label ?? deskLabel}</strong>
          <button type="button" className="btn" aria-label={t('terminal.close')} onClick={closeDrawer}>×</button></header>
        {actor && <>
          <dl>
            <dt>{t('new.provider')}</dt><dd className={actor.provider}>{providerName[actor.provider]}</dd>
            <dt>{t('office.role')}</dt><dd>{roleName(actor.roleId) ?? t(`office.kind.${actor.kind}`)}</dd>
            <dt>{t('office.state')}</dt><dd>{t(`office.mood.${actor.mood}`)}</dd>
          </dl>
          <div className="office-actions">
            <button className="btn" type="button" onClick={() => actorAction(actor, 'conv')}>{t('panel.chat')}</button>
            <button className="btn" type="button" disabled title={t('office.terminalLater')}>{t('panel.terminal')}</button>
            <button className="btn" type="button" disabled={!canDiff} onClick={() => actorAction(actor, 'diff')}>{t('panel.diff')}</button>
            {actor.approval && <button className="btn office-approval" type="button" onClick={() => {
              setSelection(null);
              openApproval(actor.approval!);
            }}>{t('office.approval')}</button>}
          </div>
        </>}
      </section>}
    </div>
    <ul className="office-actor-list" aria-label={t('office.actors')}>
      {actors.map(actor => <li key={actor.id}><button type="button" className="btn" onClick={event => showActor(actor, event.currentTarget)}>
        {actor.label} · {providerName[actor.provider]}
      </button></li>)}
    </ul>
  </div>;
}
