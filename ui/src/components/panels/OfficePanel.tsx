import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent } from 'react';
import type { OfficeReplyMsg, Provider } from '@shared/types';
import { useT, type T } from '../../i18n';
import { TerminalHostContext, useDockView, usePanelVisible } from '../../layout/DockContext';
import { TermView } from '../term/TermView';
import { ErrorNote } from '../ui/State';
import type { TerminalReplyMsg } from '@shared/types';
import { deriveActors, type OfficeActor } from '../../office/actors';
import { parseAtlas, type AtlasDef } from '../../office/atlas';
import atlasJson from '../../office/assets/atlas.json';
import { bundledCatalog, type FloorMap } from '../../office/floor';
import { buildFloor, templateLayout, validateLayout, type LayoutIssue } from '../../office/layout';
import { FloorStrip, type OfficeFloor } from '../../office/FloorStrip';
import { drawScene, furnitureAt, hitTest, tileAt, type EditOverlay } from '../../office/render';
import { OfficeSim, type ActorView } from '../../office/sim';
import { canPlace, canReplace, createEditState, isDirty, makeEditReducer, type EditAction } from '../../office/editModel';
import { clearDraft, getDraft, getDraftBase, isSaving, pruneDrafts, setDraft, setSaving, subscribeSaving } from '../../office/editorState';
import { OfficeEditor } from '../../office/OfficeEditor';
import { FurnitureList } from '../../office/EditorInspector';
import type { Point } from '../../office/furniture';
import { providerName } from '../SessionGrid';
import { requestErrorText } from '../ctlError';

const atlasUrl = new URL('../../office/assets/atlas.png', import.meta.url).href;
const tile = atlasJson.tile;
const appearances = Object.keys(atlasJson.characters);
const providers = Object.keys(providerName) as Provider[];
const stillMs = 2000;
const maxFrameDeltaMs = 1000;
const bubbleFrameMs = 250;
const reduceEdit = makeEditReducer(bundledCatalog);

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

/**
 * What the sim depends on: tiles, door, desk ids and seats, lounge. Desk metadata is left out, and so are the waiting
 * spots: their count follows desk kinds, and the sim extends its standing spots past them anyway.
 */
function geometryKey(floor: FloorMap) {
  const points = (list: Point[]) => list.map(({ x, y }) => `${x},${y}`).join(';');
  return [floor.cols, floor.rows, floor.tiles.map(kind => kind[0]).join(''), points([floor.door]),
    floor.desks.map(desk => `${desk.id}@${desk.seat.x},${desk.seat.y}`).join(';'), points(floor.lounge)].join('|');
}

function sameLayout(a: unknown, b: unknown) {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function officeErrorText(reply: OfficeReplyMsg, t: T) {
  const error = reply.error;
  if (error === 'office-layout-too-large' || error === 'office-layout-corrupt' || error === 'office-storage-failed') {
    return t(`office.error.${error}`);
  }
  if (error === 'invalid-input' || error === 'unknown-workspace') return t(`ctl.error.${error}`);
  return t('ctl.error.unknown');
}

function issuePoints(issues: LayoutIssue[], furniture: { id: string; x: number; y: number }[]): Point[] {
  return issues.filter(issue => issue.blocking).flatMap(issue => {
    if (issue.x !== undefined && issue.y !== undefined) return [{ x: issue.x, y: issue.y }];
    const item = furniture.find(entry => entry.id === issue.furnitureId);
    return item ? [{ x: item.x, y: item.y }] : [];
  });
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

function useOfficeCanvas(floor: FloorMap, floorId: string | null, actors: OfficeActor[], visible: boolean,
  editView: { floor: FloorMap; overlay: EditOverlay } | null) {
  const { atlas, failed } = useAtlas();
  const viewport = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const drawnActors = useRef<ActorView[]>([]);
  const hover = useRef<string | null>(null);
  const wake = useRef((update?: () => void) => update?.());
  const onPaint = useRef<(() => void) | undefined>(undefined);
  const frames = useRef(0);
  const geometry = useMemo(() => geometryKey(floor), [floor]);
  // Only a geometry change rebuilds the sim; desk metadata (kind, provider, role) is swapped in place.
  const sim = useMemo(() => new OfficeSim(floor, 1), [geometry, floorId]);
  const applied = useRef<{ sim: OfficeSim; actors: OfficeActor[]; floor: FloorMap }>();
  const shown = editView?.floor ?? floor;
  const editing = editView !== null;
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const [hasDrawnActors, setHasDrawnActors] = useState(false);
  const [surface, setSurface] = useState({ scale: 1, dpr: 1 });
  const { scale, dpr } = surface;
  const width = shown.cols * tile * scale;
  const height = shown.rows * tile * scale;
  const { cols, rows } = shown;

  useLayoutEffect(() => {
    const element = viewport.current!;
    let resolution: MediaQueryList | undefined;
    const measure = () => {
      const fit = Math.min(element.clientWidth / (cols * tile), element.clientHeight / (rows * tile));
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
  }, [cols, rows]);

  useLayoutEffect(() => {
    drawnActors.current = [];
    hover.current = null;
    setHasDrawnActors(false);
    if (canvas.current && !editingRef.current) canvas.current.dataset.settled = 'false';
  }, [sim]);

  useEffect(() => {
    // Edit mode: one paint per edit change, no animation loop; the sim stays paused.
    if (!editView || !visible || !atlas || !canvas.current) return;
    const ctx = canvas.current.getContext('2d');
    if (!ctx) return;
    drawScene(ctx, atlas, editView.floor, [], { scale: scale * dpr, frame: 0, hoverId: null, edit: editView.overlay });
    canvas.current.dataset.frames = String(++frames.current);
  }, [atlas, editView, scale, dpr, visible]);

  useEffect(() => {
    if (editing || !visible || !atlas || !canvas.current) return;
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
  }, [atlas, floor, scale, sim, visible, dpr, editing]);

  useEffect(() => {
    const previous = applied.current;
    if (previous?.sim === sim && previous.floor === floor && sameActors(previous.actors, actors)) return;
    const desksChanged = previous?.sim === sim && previous.floor !== floor;
    applied.current = { sim, actors, floor };
    wake.current(() => {
      if (desksChanged) sim.setDesks(floor.desks);
      sim.update(actors);
      // The static edit scene stays settled; actors move again after edit mode.
      if (canvas.current && !editingRef.current && !sim.isSettled()) canvas.current.dataset.settled = 'false';
    });
  }, [actors, sim, floor]);

  return { viewport, canvas, drawnActors, hover, wake, onPaint, scale, dpr, width, height, failed, hasDrawnActors };
}

function DrawerTerminal({ workspaceId }: { workspaceId: string | null }) {
  const { terminal } = useDockView();
  const t = useT();
  const [id, setId] = useState<string>();
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<TerminalReplyMsg['error'] | 'failure'>();
  const selected = terminal.list.find(term => term.id === id);
  async function show() {
    if (!workspaceId || opening) return;
    setError(undefined);
    const live = terminal.list.find(term => term.kind === 'shell' && term.workspaceId === workspaceId && !term.exited);
    if (live) { setId(live.id); return; }
    setOpening(true);
    try {
      const reply = await terminal.open({ kind: 'shell', workspaceId }, { cols: 80, rows: 24 });
      if (reply.ok && reply.terminalId) setId(reply.terminalId);
      else setError(reply.error ?? 'failure');
    } catch { setError('failure'); }
    finally { setOpening(false); }
  }
  return <>
    <button className="btn" type="button" data-terminal-toggle disabled={!workspaceId || opening} onClick={() => void show()}>{t('panel.terminal')}</button>
    {error && <ErrorNote>{t(`pty.${error}`)}</ErrorNote>}
    {selected && <TerminalHostContext.Provider value="office">
      <TermView terminalId={selected.id} active label={selected.title} />
    </TerminalHostContext.Provider>}
  </>;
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
  const savedLayout = stored?.layout ?? null;
  // A saved layout with a blocking issue (pack swap, another client) never reaches the sim.
  const savedInvalid = useMemo(() => savedLayout !== null &&
    validateLayout(savedLayout, bundledCatalog).some(issue => issue.blocking), [savedLayout]);
  const layout = savedLayout && !savedInvalid ? savedLayout : template;
  // Save needs the stored row to be known: loaded (empty, saved or corrupt), never pending or failed.
  const storedKnown = stored !== undefined && !stored.failed;
  const ctxInput = useMemo(() => ({ providers: enabled, roleIds }), [enabled, roleIds]);
  const built = useMemo(() => buildFloor(layout, bundledCatalog, ctxInput), [layout, ctxInput]);
  const builtKey = useMemo(() => JSON.stringify(built), [built]);
  const [shownFloor, setShownFloor] = useState({ floor: built, key: builtKey });
  if (shownFloor.key !== builtKey) setShownFloor({ floor: built, key: builtKey });
  const floor = shownFloor.floor;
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

  // Edit mode: the draft lives in editorState so it survives the panel closing.
  const [, bumpDraft] = useReducer((n: number) => n + 1, 0);
  const edit = currentId === null ? undefined : getDraft(currentId);
  const [hoverTile, setHoverTile] = useState<Point | null>(null);
  const [drag, setDrag] = useState<{ id: string; from: Point } | null>(null);
  const painting = useRef(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  // Save found the stored layout changed since startEdit: overwrite it or drop the draft.
  const [conflict, setConflict] = useState(false);
  // Keyboard cursor tile: arrows move it when nothing is selected, Enter places or paints there.
  const [cursor, setCursor] = useState<Point | null>(null);
  // A save in flight locks the draft. The lock lives in editorState (per floor), so it outlives this component.
  const saving = currentId !== null && isSaving(currentId);
  useEffect(() => subscribeSaving(bumpDraft), []);
  const lastTile = useRef<Point | null>(null);
  const currentRef = useRef(currentId);
  currentRef.current = currentId;
  // A picked issue without an item flashes its tile: for a moment only that tile is marked.
  const [flash, setFlash] = useState<Point | null>(null);
  useEffect(() => {
    if (!flash) return;
    const timer = setTimeout(() => setFlash(null), 1500);
    return () => clearTimeout(timer);
  }, [flash]);
  const openIds = useMemo(() => floors.map(floor => floor.id), [floors]);
  useEffect(() => {
    if (workspaces.length) { pruneDrafts(openIds); bumpDraft(); }
  }, [openIds, workspaces.length]);
  const dispatch = useCallback((action: EditAction) => {
    if (currentId === null || isSaving(currentId)) return;
    const current = getDraft(currentId);
    if (!current) return;
    const next = reduceEdit(current, action);
    if (next !== current) { setDraft(currentId, next); bumpDraft(); }
  }, [currentId]);
  useLayoutEffect(() => {
    // Interaction state belongs to one floor: drop it when the floor changes.
    setSaveError(null);
    setConfirmCancel(false);
    setConflict(false);
    setDrag(null);
    setHoverTile(null);
    setCursor(null);
    return () => {
      // Close a paint stroke the floor change or unmount cut off, so the stored draft keeps one history step.
      painting.current = false;
      const draft = currentId === null ? undefined : getDraft(currentId);
      if (currentId !== null && draft?.stroke) setDraft(currentId, reduceEdit(draft, { type: 'strokeEnd' }));
    };
  }, [currentId]);
  const editLayout = edit?.layout;
  const editFloor = useMemo(() => editLayout ? buildFloor(editLayout, bundledCatalog, ctxInput) : null, [editLayout, ctxInput]);
  const editIssues = useMemo(() => editLayout ? validateLayout(editLayout, bundledCatalog) : [], [editLayout]);
  const ghost = useMemo((): EditOverlay['ghost'] => {
    if (!edit || !hoverTile) return null;
    const ghostOf = (kind: string, rot: Parameters<typeof canPlace>[2]['rot'], x: number, y: number, ignore?: string) => {
      const def = Object.hasOwn(bundledCatalog.furniture, kind) ? bundledCatalog.furniture[kind] : undefined;
      const sprite = def?.sprites[rot];
      return sprite ? { sprite, x, y, ok: canPlace(edit.layout, bundledCatalog, { kind, x, y, rot }, ignore) } : null;
    };
    if (drag) {
      const item = edit.layout.furniture.find(entry => entry.id === drag.id);
      return item ? ghostOf(item.kind, item.rot, item.x + hoverTile.x - drag.from.x, item.y + hoverTile.y - drag.from.y, item.id) : null;
    }
    if (edit.tool === 'place' && edit.brush.kind) return ghostOf(edit.brush.kind, edit.brush.rot, hoverTile.x, hoverTile.y);
    return null;
  }, [edit, hoverTile, drag]);
  const editView = useMemo(() => edit && editFloor ? {
    floor: editFloor,
    overlay: { grid: true, selectedId: edit.selectedId, ghost, cursor,
      issueTiles: flash ? [flash] : issuePoints(editIssues, edit.layout.furniture) },
  } : null, [edit, editFloor, ghost, cursor, editIssues, flash]);
  const scene = useOfficeCanvas(floor, currentId, actors, visible, editView);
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

  function startEdit() {
    if (currentId === null || !storedKnown) return;
    // A saved layout with problems opens as is so it can be fixed; a corrupt or missing row starts from the template.
    setDraft(currentId, createEditState(savedLayout ?? template), savedLayout);
    setSelection(null);
    setSaveError(null);
    setConflict(false);
    bumpDraft();
  }

  function leaveEdit() {
    if (currentId !== null && isSaving(currentId)) return;
    if (currentId !== null) clearDraft(currentId);
    painting.current = false;
    setDrag(null);
    setHoverTile(null);
    setCursor(null);
    setConfirmCancel(false);
    setConflict(false);
    setSaveError(null);
    bumpDraft();
  }

  function cancelEdit() {
    if (currentId !== null && isSaving(currentId)) return;
    if (edit && isDirty(edit)) setConfirmCancel(true);
    else leaveEdit();
  }

  async function saveEdit(overwrite = false) {
    const id = currentId;
    const draft = id === null ? undefined : getDraft(id);
    if (id === null || !draft || !storedKnown || isSaving(id)) return;
    if (validateLayout(draft.layout, bundledCatalog).some(issue => issue.blocking)) return;
    // Another client (or a draft kept while the panel was closed) may have changed the stored row since startEdit.
    const base = getDraftBase(id);
    // Saving the current template drops the row instead, so the floor keeps following new roles.
    const toTemplate = sameLayout(draft.layout, template);
    if (!overwrite && base !== undefined && !sameLayout(base, savedLayout)) {
      // A save that timed out on our side but reached the store: the stored row is the draft, so there is nothing to overwrite.
      if (toTemplate ? savedLayout === null && !stored?.corrupt : savedLayout !== null && sameLayout(draft.layout, savedLayout)) {
        clearDraft(id);
        setConfirmCancel(false);
        setSaveError(null);
        bumpDraft();
        return;
      }
      setConflict(true);
      return;
    }
    setConflict(false);
    setSaving(id, true);
    setSaveError(null);
    let reply: OfficeReplyMsg | undefined;
    let failure: string | null = null;
    try {
      reply = toTemplate ? await office.resetOfficeLayout(id) : await office.saveOfficeLayout(id, draft.layout);
    } catch (error) {
      failure = requestErrorText(error, t);
    }
    // Only the saved snapshot is dropped: a newer draft (panel reopened during the save) stays.
    if (reply?.ok && getDraft(id) === draft) clearDraft(id);
    setSaving(id, false);
    if (currentRef.current !== id) return;
    if (reply?.ok) {
      setConfirmCancel(false);
      bumpDraft();
    } else setSaveError(failure ?? officeErrorText(reply!, t));
  }

  function editTile(event: MouseEvent<HTMLCanvasElement>) {
    if (!editFloor) return null;
    const rect = event.currentTarget.getBoundingClientRect();
    return tileAt(editFloor, (event.clientX - rect.left) * event.currentTarget.width / rect.width,
      (event.clientY - rect.top) * event.currentTarget.height / rect.height, scene.scale * scene.dpr);
  }

  function editDown(event: MouseEvent<HTMLCanvasElement>) {
    if (!edit || !editFloor || event.button !== 0) return;
    const point = editTile(event);
    if (!point) return;
    lastTile.current = point;
    if (edit.tool === 'paint') {
      painting.current = true;
      dispatch({ type: 'strokeStart' });
      dispatch({ type: 'paint', ...point });
    } else if (edit.tool === 'select') {
      const id = furnitureAt(editFloor, edit.layout, bundledCatalog, point);
      dispatch({ type: 'select', id });
      setDrag(id ? { id, from: point } : null);
    }
  }

  function editMove(event: MouseEvent<HTMLCanvasElement>) {
    const point = editTile(event);
    if (point) lastTile.current = point;
    setCursor(previous => previous && null);
    setHoverTile(previous => previous?.x === point?.x && previous?.y === point?.y ? previous : point);
    if (painting.current && point && (event.buttons & 1)) dispatch({ type: 'paint', ...point });
  }

  function endStroke() {
    if (painting.current) dispatch({ type: 'strokeEnd' });
    painting.current = false;
  }

  function finishDrag(point: Point | null) {
    const current = currentId === null ? undefined : getDraft(currentId);
    const from = drag;
    setDrag(null);
    if (!from || !current || !point) return;
    const item = current.layout.furniture.find(entry => entry.id === from.id);
    if (!item || (point.x === from.from.x && point.y === from.from.y)) return;
    // The whole drag is one move, so one history step.
    dispatch({ type: 'move', id: item.id, x: item.x + point.x - from.from.x, y: item.y + point.y - from.from.y });
  }

  function editUp(event: MouseEvent<HTMLCanvasElement>) {
    endStroke();
    if (drag) finishDrag(editTile(event));
  }

  // A release past the canvas edge still ends the stroke and lands the drag on the last tile under the pointer.
  const stroking = !!edit?.stroke;
  const releaseOutside = useRef<(event: globalThis.MouseEvent) => void>(() => {});
  releaseOutside.current = event => {
    // Losing the window or a move with no button down means the release was missed: end like a mouseup would.
    if (event.type === 'mouseup' && event.target === scene.canvas.current) return;
    if (event.type === 'mousemove' && (event as globalThis.MouseEvent).buttons !== 0) return;
    endStroke();
    if (drag) finishDrag(lastTile.current);
  };
  useEffect(() => {
    if (!drag && !stroking) return;
    const end = (event: Event) => releaseOutside.current(event as globalThis.MouseEvent);
    const types = ['mouseup', 'mousemove', 'blur', 'pointercancel'];
    for (const type of types) window.addEventListener(type, end);
    return () => { for (const type of types) window.removeEventListener(type, end); };
  }, [drag, stroking]);

  function applyAt(point: Point) {
    if (!edit || !editFloor) return;
    if (edit.tool === 'place' && edit.brush.kind) dispatch({ type: 'place', ...point });
    else if (edit.tool === 'paint') {
      dispatch({ type: 'strokeStart' });
      dispatch({ type: 'paint', ...point });
      dispatch({ type: 'strokeEnd' });
    } else if (edit.tool === 'select') dispatch({ type: 'select', id: furnitureAt(editFloor, edit.layout, bundledCatalog, point) });
  }

  function editClick(event: MouseEvent<HTMLCanvasElement>) {
    if (edit?.tool !== 'place' || !edit.brush.kind) return;
    const point = editTile(event);
    if (point) dispatch({ type: 'place', ...point });
  }

  function editKey(event: KeyboardEvent<HTMLDivElement>) {
    if (!edit) return false;
    const target = event.target as HTMLElement;
    const onCanvas = target === scene.canvas.current;
    // Form fields keep their keys; buttons keep plain keys (Enter, arrows, R, Delete), except the hidden furniture list.
    if (!onCanvas && (target.isContentEditable || target.matches('input, select, textarea'))) return false;
    const onButton = !onCanvas && target.matches('button') && !target.closest('[data-edit-keys]');
    // The editor's own toolbar and palette buttons keep R and Delete (and arrows on the palette; the toolbar uses them to move focus).
    const ownButton = onButton && !!target.closest('.office-editor-tools, .office-palette');
    const toolbarButton = onButton && !!target.closest('.office-editor-tools');
    const { key } = event;
    const mod = event.ctrlKey || event.metaKey;
    const selected = edit.layout.furniture.find(item => item.id === edit.selectedId);
    // With a brush or the paint tool the arrows steer the cursor, even if an item is still selected.
    const moving = edit.tool === 'select' ? selected : undefined;
    const arrows: Record<string, [number, number]> = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] };
    if (mod && key.toLowerCase() === 'z') dispatch({ type: event.shiftKey ? 'redo' : 'undo' });
    else if (mod && key.toLowerCase() === 'y') dispatch({ type: 'redo' });
    else if (mod || event.altKey) return false;
    else if (key === 'Escape') {
      // Clears the brush, then the selection; never leaves edit mode.
      if (confirmCancel || conflict) { setConfirmCancel(false); setConflict(false); }
      else if (edit.brush.kind || edit.brush.paint || edit.tool !== 'select') {
        dispatch({ type: 'brush', kind: null, paint: null });
        dispatch({ type: 'tool', tool: 'select' });
      } else dispatch({ type: 'select', id: null });
    } else if (onButton && !ownButton) return false;
    else if (toolbarButton && Object.hasOwn(arrows, key)) return false;
    else if (key === 'r' || key === 'R') dispatch(selected ? { type: 'rotate', id: selected.id } : { type: 'rotate' });
    else if ((key === 'Delete' || key === 'Backspace') && selected) dispatch({ type: 'delete', id: selected.id });
    else if (Object.hasOwn(arrows, key) && moving) {
      const [dx, dy] = arrows[key];
      dispatch({ type: 'move', id: moving.id, x: moving.x + dx, y: moving.y + dy });
    } else if (Object.hasOwn(arrows, key) && editFloor) {
      const [dx, dy] = arrows[key];
      const from = cursor ?? hoverTile ?? { x: Math.floor(editFloor.cols / 2), y: Math.floor(editFloor.rows / 2) };
      const next = { x: Math.max(0, Math.min(editFloor.cols - 1, from.x + dx)), y: Math.max(0, Math.min(editFloor.rows - 1, from.y + dy)) };
      setCursor(next);
      setHoverTile(next);
    } else if (key === 'Enter' && onCanvas) {
      const point = cursor ?? hoverTile;
      if (point) applyAt(point);
    } else return false;
    return true;
  }

  const floorName = workspace?.name ?? t('panel.office');
  const roleName = (id?: string | null) => office.roles.find(role => role.id === id)?.name;
  // The actor's assigned desk (even while it is in the lounge), numbered like the editor inspector.
  const actorDeskId = actor ? scene.drawnActors.current.find(item => item.id === actor.id)?.deskId : undefined;
  const actorDesk = actorDeskId ? floor.desks.findIndex(entry => entry.id === actorDeskId) + 1 : 0;
  const deskLabel = desk?.provider ? providerName[desk.provider] : roleName(desk?.roleId) ?? t('office.spareDesk');
  const canDiff = actor?.kind === 'native' || office.sessions.some(session => session.id === actor?.sessionId && session.nativeId);
  return <div className={`office-panel${compact ? ' office-compact' : ''}${edit ? ' office-editing' : ''}`} ref={panel}
    onKeyDown={event => {
      // Keys typed into an embedded terminal belong to the shell (Escape in vim, less, fzf).
      if ((event.target as Element).closest?.('.pty-view')) return;
      if (editKey(event)) { event.preventDefault(); event.stopPropagation(); return; }
      if (drawerOpen && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeDrawer(); }
    }}>
    {floors.length > 0 && <FloorStrip floors={floors} currentId={currentId} onPick={pickFloor} disabled={!!edit} />}
    <div className="office-stage" ref={stage}>
      {/* Inside the stage so the floor strip never covers the list or its focus overlay. */}
      {edit ? <FurnitureList layout={edit.layout} selectedId={edit.selectedId} catalog={bundledCatalog}
        onSelect={id => dispatch({ type: 'select', id })} /> : <ul className="office-actor-list" aria-label={t('office.actors')}>
        {actors.map(actor => <li key={actor.id}><button type="button" className="btn" onClick={event => showActor(actor, event.currentTarget)}>
          {actor.label} · {providerName[actor.provider]}
        </button></li>)}
      </ul>}
      <div className="office-viewport" ref={scene.viewport}>
        <div className="office-scene" style={{ width: scene.width, height: scene.height }}>
          <canvas ref={scene.canvas} role="img" tabIndex={edit ? 0 : -1} data-frames="0" data-settled={edit ? 'true' : 'false'}
        aria-label={edit ? t('office.editSummary', { floor: floorName }) : t('office.summary', { floor: floorName, n: actors.length })}
        width={Math.round(scene.width * scene.dpr)} height={Math.round(scene.height * scene.dpr)}
        onClick={edit ? editClick : clickCanvas}
        onMouseDown={edit ? editDown : undefined}
        onMouseMove={edit ? editMove : undefined}
        onMouseUp={edit ? editUp : undefined}
        onMouseLeave={edit ? () => setHoverTile(null) : undefined}
        onPointerMove={event => {
          if (edit) return;
          const target = hit(event);
          scene.hover.current = target && 'actorId' in target ? target.actorId : null;
          event.currentTarget.style.cursor = target ? 'pointer' : '';
          scene.wake.current();
        }}
        onPointerLeave={event => { event.currentTarget.style.cursor = ''; scene.hover.current = null; scene.wake.current(); }} />
        </div>
      </div>
      {!edit && currentId !== null && <button type="button" className="btn office-edit-button" disabled={!storedKnown}
        title={storedKnown ? undefined : t('office.editUnavailable')} onClick={startEdit}>{t('office.edit')}</button>}
      {!edit && stored?.corrupt && <p className="office-notice" role="status">{t('office.layoutCorrupt')}</p>}
      {!edit && savedInvalid && <p className="office-notice" role="status">{t('office.layoutInvalid')}</p>}
      {stored?.failed && <p className="office-notice office-notice-action" role="status">
        {t(edit ? 'office.layoutLoadFailedEdit' : 'office.layoutLoadFailed')}
        {' '}<button type="button" className="btn" onClick={() => { if (floorId !== null) void office.loadOfficeLayout(floorId); }}>
          {t('office.retry')}</button></p>}
      {confirmCancel && <div className="office-notice office-notice-action office-confirm" role="alertdialog" aria-label={t('office.discardAsk')}>
        <span>{t('office.discardAsk')}</span>
        <button type="button" className="btn" onClick={leaveEdit}>{t('office.discard')}</button>
        <button type="button" className="btn" onClick={() => setConfirmCancel(false)}>{t('office.keepEditing')}</button>
      </div>}
      {conflict && <div className="office-notice office-notice-action office-confirm" role="alertdialog" aria-label={t('office.staleAsk')}>
        <span>{t('office.staleAsk')}</span>
        <button type="button" className="btn" onClick={() => { void saveEdit(true); }}>{t('office.overwrite')}</button>
        <button type="button" className="btn" onClick={leaveEdit}>{t('office.discardDraft')}</button>
      </div>}
      {scene.failed ? <p className="office-empty" role="alert">{t('office.atlasError')}</p>
        : !edit && !actors.length && !scene.hasDrawnActors && <p className="office-empty">{t(currentId === null ? 'office.noFloor' : 'office.empty')}</p>}
      {selection && drawerOpen && <section className="office-drawer" ref={drawer} role="dialog" aria-labelledby={heading}
        tabIndex={-1}>
        <header><strong id={heading}>{actor?.label ?? deskLabel}</strong>
          <button type="button" className="btn" aria-label={t('terminal.close')} onClick={closeDrawer}>×</button></header>
        {actor && <>
          <dl>
            <dt>{t('new.provider')}</dt><dd className={actor.provider}>{providerName[actor.provider]}</dd>
            <dt>{t('office.role')}</dt><dd>{roleName(actor.roleId) ?? t(`office.kind.${actor.kind}`)}</dd>
            <dt>{t('office.state')}</dt><dd>{t(`office.mood.${actor.mood}`)}</dd>
            {actorDesk > 0 && <><dt>{t('office.desk')}</dt><dd>{t('office.inspector.desk', { n: actorDesk })}</dd></>}
          </dl>
          <div className="office-actions">
            <button className="btn" type="button" onClick={() => actorAction(actor, 'conv')}>{t('panel.chat')}</button>
            <DrawerTerminal key={actor.id} workspaceId={actor.workspaceId} />
            <button className="btn" type="button" disabled={!canDiff} onClick={() => actorAction(actor, 'diff')}>{t('panel.diff')}</button>
            {actor.approval && <button className="btn office-approval" type="button" onClick={() => {
              setSelection(null);
              openApproval(actor.approval!);
            }}>{t('office.approval')}</button>}
          </div>
        </>}
      </section>}
    </div>
    {edit && <OfficeEditor state={edit} dispatch={dispatch} catalog={bundledCatalog} onSave={() => { void saveEdit(); }}
      onCancel={cancelEdit} onReset={() => {
        if (canReplace(template)) { setSaveError(null); dispatch({ type: 'replace', layout: template }); }
        else setSaveError(t('office.resetInvalid'));
      }} saving={saving} error={saveError}
      canSave={storedKnown && (isDirty(edit) || !!stored?.corrupt)} saveUnavailable={!storedKnown} roles={office.roles} providers={enabled} characters={appearances}
      onPickIssue={issue => { if (issue.furnitureId === undefined && issue.x !== undefined && issue.y !== undefined) setFlash({ x: issue.x, y: issue.y }); }} />}
  </div>;
}
