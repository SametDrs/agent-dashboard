import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import type { Provider } from '@shared/types';
import { useT } from '../../i18n';
import { useDockView, usePanelVisible } from '../../layout/DockContext';
import { deriveActors, type OfficeActor } from '../../office/actors';
import { parseAtlas } from '../../office/atlas';
import atlasJson from '../../office/assets/atlas.json';
import { floorTemplate, type FloorMap } from '../../office/floor';
import { drawScene, hitTest } from '../../office/render';
import { OfficeSim, type ActorView } from '../../office/sim';
import { providerName } from '../SessionGrid';

const def = parseAtlas(atlasJson);
const atlasUrl = new URL('../../office/assets/atlas.png', import.meta.url).href;
const appearances = Object.keys(def.characters);
const providers = Object.keys(providerName) as Provider[];
const stillMs = 2000;

let image: HTMLImageElement | undefined;
let loaded = false;

function useAtlas() {
  const [atlas, setAtlas] = useState(loaded ? image : undefined);
  useEffect(() => {
    if (!image) {
      image = new Image();
      image.addEventListener('load', () => { loaded = true; }, { once: true });
      image.src = atlasUrl;
    }
    const current = image;
    const ready = () => setAtlas(current);
    if (loaded) ready();
    else current.addEventListener('load', ready, { once: true });
    return () => current.removeEventListener('load', ready);
  }, []);
  return atlas;
}

function useOfficeCanvas(floor: FloorMap, floorId: string | null, actors: OfficeActor[], visible: boolean) {
  const atlas = useAtlas();
  const viewport = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const drawnActors = useRef<ActorView[]>([]);
  const hover = useRef<string | null>(null);
  const wake = useRef(() => {});
  const frames = useRef(0);
  const sim = useMemo(() => new OfficeSim(floor, 1), [floor, floorId]);
  const [surface, setSurface] = useState({ scale: 1, dpr: 1 });
  const { scale, dpr } = surface;
  const width = floor.cols * def.tile * scale;
  const height = floor.rows * def.tile * scale;

  useLayoutEffect(() => {
    const element = viewport.current!;
    const measure = () => {
      const scale = Math.max(1, Math.floor(Math.min(element.clientWidth / (floor.cols * def.tile),
        element.clientHeight / (floor.rows * def.tile))));
      const dpr = window.devicePixelRatio || 1;
      setSurface(previous => previous.scale === scale && previous.dpr === dpr ? previous : { scale, dpr });
    };
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(element);
    window.addEventListener('resize', measure);
    measure();
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure); };
  }, [floor]);

  useLayoutEffect(() => {
    drawnActors.current = [];
    hover.current = null;
  }, [sim]);

  useEffect(() => {
    if (!visible || !atlas || !canvas.current) return;
    const element = canvas.current;
    const context = element.getContext('2d');
    if (!context) return;
    const ctx = context;
    const sprites = { image: atlas, def };
    let frameRequest: number | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let lastTime: number | undefined;
    let lastMotion: number | undefined;
    let dirty = true;
    const canDraw = () => document.visibilityState !== 'hidden';

    function schedule() {
      if (canDraw() && frameRequest === undefined) frameRequest = requestAnimationFrame(draw);
    }

    function draw(time: number) {
      frameRequest = undefined;
      if (!canDraw()) return;
      const moving = sim.tick(Math.max(0, time - (lastTime ?? time)));
      lastTime = time;
      if (moving || dirty || lastMotion === undefined) lastMotion = time;
      if (moving || dirty) {
        ctx.setTransform(element.width / width, 0, 0, element.height / height, 0, 0);
        drawnActors.current = sim.view();
        drawScene(ctx, sprites, floor, drawnActors.current,
          { scale, frame: frames.current, hoverId: hover.current });
        element.dataset.frames = String(++frames.current);
        dirty = false;
      }
      if (time - lastMotion < stillMs) schedule();
      // Idle agents can start a lounge walk while the canvas is asleep.
      else if (drawnActors.current.some(actor => actor.mood === 'idle' && !actor.leaving)) {
        idleTimer = setTimeout(checkForMovement, 1000);
      }
    }

    function checkForMovement() {
      idleTimer = undefined;
      if (!canDraw()) return;
      const now = performance.now();
      const moving = sim.tick(Math.max(0, now - (lastTime ?? now)));
      lastTime = now;
      if (moving) resume();
      else idleTimer = setTimeout(checkForMovement, 1000);
    }

    function resume() {
      if (frameRequest === undefined) lastTime = undefined;
      clearTimeout(idleTimer);
      idleTimer = undefined;
      dirty = true;
      schedule();
    }

    function pause() {
      if (frameRequest !== undefined) cancelAnimationFrame(frameRequest);
      clearTimeout(idleTimer);
      frameRequest = idleTimer = lastTime = undefined;
    }

    function visibilityChanged() { if (canDraw()) resume(); else pause(); }

    wake.current = resume;
    document.addEventListener('visibilitychange', visibilityChanged);
    resume();
    return () => {
      pause();
      wake.current = () => {};
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, [atlas, floor, height, scale, sim, visible, width, dpr]);

  useEffect(() => {
    sim.update(actors);
    wake.current();
  }, [actors, sim]);

  return { viewport, canvas, drawnActors, hover, wake, scale, dpr, width, height };
}

export function OfficePanel() {
  const t = useT();
  const { office, officeFloorId, workspaces, limitCards, openApproval, pickSession, changeDialog } = useDockView();
  const visible = usePanelVisible('office');
  const providerSettings = limitCards.enabledProviders;
  const enabled = useMemo(() => providers.filter(provider => providerSettings?.[provider] !== false), [providerSettings]);
  const floor = useMemo(() => floorTemplate({ providers: enabled, roleIds: office.roles.map(role => role.id) }), [enabled, office.roles]);
  const actors = useMemo(() => deriveActors({ ...office, appearances, enabledProviders: new Set(enabled) })
    .filter(actor => actor.workspaceId === officeFloorId), [office, enabled, officeFloorId]);
  const scene = useOfficeCanvas(floor, officeFloorId, actors, visible);
  const [selection, setSelection] = useState<{ actorId?: string; deskId?: string; x: number; y: number } | null>(null);
  const drawer = useRef<HTMLElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const heading = useId();
  const actor = actors.find(actor => actor.id === selection?.actorId);
  const desk = floor.desks.find(desk => desk.id === selection?.deskId);
  const workspace = workspaces.find(workspace => workspace.id === officeFloorId);
  const drawerOpen = !!(actor || desk);

  useEffect(() => { setSelection(null); }, [floor, officeFloorId, visible]);
  useEffect(() => {
    if (!drawerOpen) return;
    drawer.current?.focus();
    function outside(event: PointerEvent) {
      if (!drawer.current?.contains(event.target as Node)) setSelection(null);
    }
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [drawerOpen]);

  function closeDrawer() {
    setSelection(null);
    previousFocus.current?.focus();
  }

  function showActor(actor: OfficeActor, trigger: HTMLElement) {
    const shown = scene.drawnActors.current.find(item => item.id === actor.id && !item.leaving);
    previousFocus.current = trigger;
    setSelection({ actorId: actor.id, x: (shown?.x ?? 0) + def.tile / 2, y: shown?.y ?? def.tile });
  }

  function hit(event: MouseEvent<HTMLCanvasElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    return hitTest(floor, scene.drawnActors.current, (event.clientX - rect.left) * scene.width / rect.width,
      (event.clientY - rect.top) * scene.height / rect.height, scene.scale);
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
    if (!desk) { setSelection(null); return; }
    const seated = scene.drawnActors.current.find(item => item.deskId === desk.id && !item.leaving &&
      item.x === desk.seat.x * def.tile && item.y === desk.seat.y * def.tile);
    const occupant = actors.find(actor => actor.id === seated?.id);
    if (occupant) showActor(occupant, event.currentTarget);
    else {
      previousFocus.current = event.currentTarget;
      setSelection({ deskId: desk.id, x: (desk.x + 1) * def.tile, y: desk.y * def.tile });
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
  return <div className="office-panel" ref={scene.viewport}>
    <div className="office-scene" style={{ width: scene.width, height: scene.height }}>
      <canvas ref={scene.canvas} role="img" tabIndex={-1} data-frames="0"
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
      {!actors.length && <p className="office-empty">{t(officeFloorId === null ? 'office.noFloor' : 'office.empty')}</p>}
      {selection && drawerOpen && <section className="office-drawer" ref={drawer} role="dialog" aria-labelledby={heading}
        tabIndex={-1} style={{
          left: `clamp(0px, ${selection.x * scene.scale}px - 110px, 100% - 220px)`,
          ...(selection.y * scene.scale < scene.height / 2 ? { top: (selection.y + def.tile) * scene.scale }
            : { bottom: scene.height - (selection.y - def.tile) * scene.scale }),
        }} onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); closeDrawer(); } }}>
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
