# agent-dashboard v2 — Phase 8 (Office editor + assets) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every floor gets its own saved layout and an in-panel editor: place, move, rotate and delete furniture, paint floor and wall tiles, map desks to roles or main agents, pick character appearances, undo/redo, save. The asset pack format grows so that furniture and paints are defined in the atlas JSON, and a new pack needs no code change.

**Architecture:** Core stores one versioned layout JSON per workspace in a new `office_layouts` table (schema v9). It validates the structure with zod and knows nothing about sprites. The renderer owns the meaning. `layout.ts` turns an `OfficeLayout` plus the atlas furniture catalog into the existing `FloorMap`, so `seats.ts`, `sim.ts` and `render.ts` keep working. A floor without a saved row uses `templateLayout` (the phase 7 template, now expressed as a layout). Editing is a pure reducer with an undo/redo stack (`editModel.ts`), unit-tested without a canvas. `OfficePanel` gets an edit mode with a toolbar, a palette built from the atlas JSON, canvas hit testing and an inspector. Walkability, seats, lounge and waiting spots are recomputed from furniture footprints every time the layout changes.

**Tech Stack:** React 18, Canvas 2D, TypeScript, zod 4.6.7 (core), SQLite via `core/src/util/sqlite.ts`, Vitest (jsdom), Playwright `_electron` shots and e2e. Node built-in `zlib` for the atlas generator.

**Spec:** `docs/superpowers/specs/2026-11-30-agent-dashboard-v2-design.md` §6.8 (Office: editor, assets), §6.10 (SQLite holds the office layout), §8 stage 8, §9a.4 (placeholder art in atlas + JSON form until a pack exists), §9a.12 (roles global, desks per floor, new floor from template, a role may be deskless on a floor, spare desks, lounge).

## Global Constraints

- Not in scope: a real asset pack (the generator stays our placeholder art), room resizing, a user-editable default template, gamification, terminal panel (phase 9). New furniture kinds come only from the atlas JSON.
- Pack contract: `atlas.png` + `atlas.json` with `version: 2`. Furniture, paints and seated frames are data. Code never names a furniture kind except `templateLayout`, which uses the bundled kinds `desk`, `sofa`, `table`, `plant`, `rug`, `window`, `door`. A pack missing one of those still loads; the template then skips that kind and `validateLayout` reports it.
- Layout storage: one row per workspace id. No row = template. A corrupt row is never overwritten silently: the floor shows the template with a notice, and only an explicit Save replaces the row. Archiving a workspace keeps its row.
- The outer wall ring stays wall (only its paint changes). Exactly one door, on the outer ring. A layout with a blocking issue (`validateLayout`) cannot be saved.
- `floorTemplate(input)` keeps its phase 7 signature and desk ids (`main:<provider>`, `role:<roleId>`, `spare:<n>`). `e2e/office.spec.ts` imports it.
- Grid 16 px, characters 16×32, integer scaling, `imageSmoothingEnabled = false`. The draw loop rules of phase 7 stay. In edit mode actors are hidden and the loop draws only on edit changes.
- No new runtime dependency. New strings via `useT` in both `ui/src/i18n/en.ts` and `tr.ts`. Furniture names come from the pack (`names.en` required, `names.tr` optional, fallback `en`). CSP unchanged.
- Accessibility: every edit action works from the keyboard. In edit mode a visually hidden list lists furniture as buttons, arrow keys move the selection, `R` rotates and `Delete` removes it.
- Routing: Codex Sol (high) writes. When Codex has no credit, a Claude Opus coder writes (Samet allowed it in phase 7). Astra medium reviews, one review per task, in parallel with the next task. Task 2 gets two reviews. Claude manages and runs shots and e2e (Codex's sandbox cannot start Electron).
- TDD. Per task, run only that task's vitest files and `npx tsc -b`. Run full vitest and `npm run e2e` (no approval needed) at the phase end.
- UI done definition (Tasks 3, 5, 6): `npm run shots` passes for the touched scenes, and both the implementer and the manager look at the PNGs. A visible defect reopens the task.
- One commit per task on `v2`, then push. No AI attribution. `BACKLOG.md` and `BACKLOGLOG.md` go in every task commit, and `CONST.md` when a fixed fact is added. Never commit `e2e/zz-smoke-*.spec.ts` or `tsconfig.tsbuildinfo`.
- `main` moves only after Samet's smokes: first to `5e6b6af` (phase 6.5), then to the phase 7 head. Phase 8 commits reach `main` only after their own smoke.

## Review Focus

1. **A saved layout no longer matches the world** (role deleted, provider disabled, pack swapped without a kind, older layout version). The floor still renders. Unknown kinds are skipped and reported, and a desk whose role or provider is gone acts as a spare. Task 3 tests `desk of a deleted role acts as a spare`, `unknown furniture kind is skipped and reported`; Task 2 test `unknown version reads as corrupt`.
2. **An edit traps actors** (door walled in, seat enclosed, furniture on the door tile, two solids overlapping). `validateLayout` blocks Save, and the sim never receives an unreachable floor. Task 3 test `seat-unreachable is blocking`; Task 4 test `place refuses overlap and out-of-bounds`; Task 5 test `save is disabled while a blocking issue exists`.
3. **Undo/redo drift** (a paint drag must be one step, a new action clears redo, undoing a delete restores the same id and desk use, history is capped). Task 4 tests `a paint stroke is one undo step`, `new action clears redo`, `undo restores a deleted desk with its use`, `history keeps the last 100 steps`.
4. **Edits are lost** (panel closed mid-edit, floor switch, save fails, app restarts). The draft survives panel unmount, the floor strip is locked while editing, a failed Save keeps the draft and shows the error, and a saved layout survives relaunch. Task 5 tests `draft survives closing and reopening the panel`, `failed save keeps edit mode and the draft`; Task 7 e2e `saved layout survives relaunch`.
5. **Core accepts hostile or huge input** (oversized doc, tile array length mismatch, palette index out of range, duplicate furniture ids, archived or unknown workspace). zod rejects it with `invalid-input`, size goes through `office-layout-too-large`, and the workspace goes through `unknown-workspace`. Task 2 tests.

---

### Task 1: Atlas v2 — furniture, paints, rotations, seated frames

**Files:**
- Create: `ui/src/office/furniture.ts`, `ui/src/office/furniture.test.ts`
- Modify: `scripts/gen-office-atlas.mjs`, `ui/src/office/assets/atlas.png`, `ui/src/office/assets/atlas.json`, `ui/src/office/atlas.ts`, `ui/src/office/atlas.test.ts`, `CREDITS`

**Interfaces:**
- Produces in `atlas.ts`:
  - `type CharFrame` gains `'typeDown0' | 'typeDown1' | 'typeSide0' | 'typeSide1'` (side faces right; left is mirrored).
  - `type Rotation = 0 | 90 | 180 | 270`
  - `interface FurnitureDef { names: { en: string; tr?: string }; w: number; h: number /* footprint at rot 0, tiles */; sprites: Partial<Record<Rotation, string>> /* rot 0 required; a missing rotation cannot be chosen */; solid: 'all' | [number, number][] /* rot-0 relative tiles that block walking */; seat?: [number, number] /* rot-0 relative; makes it a desk */; area?: 'lounge'; mount?: 'wall' /* must sit on wall tiles */; door?: true; layer: 'floor' | 'object' }`
  - `interface PaintDef { kind: 'floor' | 'wall'; sprite: string; names: { en: string; tr?: string } }`
  - `interface FurnitureCatalog { furniture: Record<string, FurnitureDef>; paints: Record<string, PaintDef> }`
  - `interface AtlasDef extends FurnitureCatalog { version: 2; tile: 16; sprites: Record<string, Rect>; characters: Record<string, Record<CharFrame, Rect>> }`
  - `furnitureCatalog(json: unknown): FurnitureCatalog`. It needs no image. It checks that every referenced sprite key exists in `json.sprites`, that `w`/`h` are 1–8, that solid/seat tiles lie inside the footprint, that the seat is not solid, that at least one floor paint and one wall paint exist, and that exactly one kind has `door`. It throws with the path on any failure.
  - `parseAtlas(json, imageSize)` now requires `version: 2`, calls `furnitureCatalog`, and keeps the phase 7 rect checks. Required sprite keys shrink to `bubble`, `markError`, `monitorOn`, `monitorOff`.
- Produces in `furniture.ts`:
  - `interface Placed { tiles: Point[]; solid: Point[]; seat: Point | null; facing: 'up' | 'down' | 'left' | 'right' | null; monitor: Point | null; sprite: string; w: number; h: number }`
  - `footprint(def: FurnitureDef, item: { x: number; y: number; rot: Rotation }): Placed`. Rotation is clockwise: 90 maps (x,y) to (h-1-y, x) and swaps w/h. `facing` points from the seat to the adjacent solid tile of the same item, and `monitor` = seat + facing.
  - `rotationsOf(def): Rotation[]`, `nextRotation(def, rot): Rotation`.

- [ ] **Step 1: Write failing tests.** `furniture.test.ts`: `rot 0 desk has seat below and faces up`; `each rotation moves seat and solid clockwise` (2×2 desk: 90 → faces right, 180 → down, 270 → left); `non-square footprint swaps w and h at 90 and 270`; `nextRotation skips rotations without a sprite`. `atlas.test.ts`: `bundled atlas parses as version 2 with every seated frame`; `furnitureCatalog rejects a seat outside the footprint`; `furnitureCatalog rejects a sprite key missing from sprites`; `furnitureCatalog rejects a pack without a wall paint`; `parseAtlas rejects version 1`.
- [ ] **Step 2: Run** `npx vitest run ui/src/office/furniture.test.ts ui/src/office/atlas.test.ts` → FAIL.
- [ ] **Step 3: Extend the generator.** Bundled kinds: `desk` (2×2, chair baked into the sprite, solid = top row, seat (0,1), four rotations), `sofa` (2×1, four rotations), `table` (1×1), `plant` (1×1), `rug` (5×4, `layer: floor`, not solid, `area: lounge`), `window` (1×1, `mount: wall`, not solid), `door` (1×1, `mount: wall`, `door: true`, not solid), plus `bookshelf` (2×1, rot 0/180) and `lamp` (1×1) so the palette has more than the template uses. Paints: floors `woodWarm`, `woodDark`, `tileCream`, `carpetGreen`; walls `wallCream`, `wallBrick`, `wallSage`. Add the seated frames for every character. Output stays deterministic. Run `npm run office:atlas` and commit both outputs. CREDITS: one line saying the pack format is atlas v2 and the art is still generated placeholder.
- [ ] **Step 4: Implement** `furniture.ts` and the `atlas.ts` changes. New sprites get new keys (`desk0`, `desk90`, `desk180`, `desk270`, `paint:<id>`, …). The bundled atlas keeps the phase 7 keys (`floor`, `wall`, `desk`, `chair`, …), so `floor.ts` and `render.ts` work unchanged until Task 3 moves them to the catalog.
- [ ] **Step 5: Run** the tests → PASS; `npx vitest run ui/src/office` (phase 7 suites still pass); `npx tsc -b` clean.
- [ ] **Step 6: Commit** `feat(ui): office atlas v2 with furniture and paints` (+ BACKLOG, BACKLOGLOG, CREDITS). Push.

### Task 2: Office layout storage in core

**Files:**
- Create: `core/src/office/schema.ts`, `core/src/office/repo.ts`, `core/test/officeLayoutRepo.test.ts`
- Modify: `core/src/db.ts` (migration index 8 → `user_version` 9), `core/src/hub.ts`, `core/src/sessions/clientMsg.ts`, `shared/types.ts`, `core/test/db.test.ts`, `core/test/hub.test.ts`, `ui/src/coreStore.ts` (`OfficeRequest` in `request` typing only)

**Interfaces:**
- Produces in `shared/types.ts`:
  - `type OfficeDeskUse = 'spare' | \`main:${Provider}\` | \`role:${string}\``
  - `interface OfficeFurniture { id: string; kind: string; x: number; y: number; rot: 0 | 90 | 180 | 270; use?: OfficeDeskUse }`
  - `interface OfficeLayout { v: 1; cols: number; rows: number; tiles: string /* 'f' | 'w' per tile, row-major */; palette: string[]; paint: number[] /* palette index per tile */; furniture: OfficeFurniture[]; appearances: Record<string, string> /* 'main:<provider>' | 'role:<roleId>' → character key */ }`
  - `type OfficeCtlError = 'office-layout-too-large' | 'office-layout-corrupt' | 'office-storage-failed'`; `type OfficeReplyMsg = CtlReplyMsg<OfficeCtlError | 'unknown-workspace' | 'invalid-input'>`. `CtlReplyMsg` gains `officeLayout?: OfficeLayout | null`.
  - Client: `{ type: 'ctlOfficeGet'; requestId; workspaceId }`, `{ type: 'ctlOfficeSave'; requestId; workspaceId; layout: OfficeLayout }`, `{ type: 'ctlOfficeReset'; requestId; workspaceId }`. Server: `{ type: 'officeLayout'; workspaceId: string; layout: OfficeLayout | null }`, broadcast after a committed save or reset.
- Produces in core: `officeLayoutSchema` (strict). Limits: `cols` 16–64, `rows` 12–48, `tiles` matches `/^[fw]+$/` with length `cols*rows`, `paint.length === cols*rows` with every index `< palette.length`, `palette` 1–32 ids, ids and kinds 1–64 chars `/^[A-Za-z0-9:_.-]+$/`, at most 400 furniture with unique ids and `x`/`y` inside the grid, at most 200 appearance entries, `use` matches `spare|main:(claude|codex|agy)|role:<roleId>`. `createOfficeLayoutRepo(db: AppDb): OfficeLayoutRepo` with `get(workspaceId): OfficeLayout | null` (throws `OfficeLayoutError('office-layout-corrupt')`), `save(workspaceId, layout): void`, `reset(workspaceId): void`. Document size ≤ 128 KiB UTF-8 after `JSON.stringify` of the parsed value.
- Table: `office_layouts(workspace_id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL)`, forward-only, inside the existing migration transaction.
- Hub rules: Save and Reset need a known, non-archived workspace (`workspaces.get`). Get also answers for archived workspaces, so the history keeps a floor. A thrown storage error = `office-storage-failed`. A reply follows on every valid request id, using the `layoutReply` pattern. Only Save and Reset broadcast.

- [ ] **Step 1: Write failing tests.** `officeLayoutRepo.test.ts`: `get returns null without a row`; `save then get round-trips`; `save overwrites the row`; `reset deletes the row`; `oversized layout is office-layout-too-large`; `unknown version reads as corrupt`; `malformed json reads as corrupt`; `schema rejects tiles length mismatch, palette index out of range, duplicate furniture ids, furniture outside the grid, unknown keys`. `db.test.ts`: `migration 9 adds office_layouts and keeps earlier data`. `hub.test.ts`: `ctlOfficeSave on an unknown or archived workspace is unknown-workspace`; `save broadcasts officeLayout to every client`; `get on a corrupt row replies office-layout-corrupt`; `invalid ctlOffice message with a request id gets invalid-input`.
- [ ] **Step 2: Run** `npx vitest run core/test/officeLayoutRepo.test.ts core/test/db.test.ts core/test/hub.test.ts` → FAIL.
- [ ] **Step 3: Implement** schema, repo (prepared statements, `INSERT ... ON CONFLICT(workspace_id) DO UPDATE`), migration, client message schemas, and hub dispatch next to the `ctlLayout*` cases.
- [ ] **Step 4: Run** → PASS; `npx tsc -b` clean.
- [ ] **Step 5: Commit** `feat(core): per-floor office layout storage` (+ CONST.md: schema v9 `office_layouts`, limits, errors). Push.

### Task 3: Layout to floor, saved layouts in the panel

**Files:**
- Create: `ui/src/office/layout.ts`, `ui/src/office/layout.test.ts`
- Modify: `ui/src/office/floor.ts`, `ui/src/office/floor.test.ts`, `ui/src/office/render.ts`, `ui/src/office/render.test.ts`, `ui/src/office/sim.ts`, `ui/src/office/sim.test.ts`, `ui/src/office/actors.ts`, `ui/src/office/actors.test.ts`, `ui/src/coreStore.ts`, `ui/src/layout/DockContext.ts`, `ui/src/App.tsx`, `ui/src/components/panels/OfficePanel.tsx`, `ui/src/components/panels/OfficePanel.test.tsx`, i18n files

**Interfaces:**
- Consumes: `FurnitureCatalog`, `footprint` (Task 1); `OfficeLayout`, `ctlOffice*`, `officeLayout` (Task 2).
- Produces in `layout.ts`:
  - `templateLayout(input: { providers: Provider[]; roleIds: string[]; spares?: number }, catalog: FurnitureCatalog): OfficeLayout`. It keeps the phase 7 geometry: 24 columns, rows grow by desk rows, desk furniture ids `main:<provider>` / `role:<roleId>` / `spare:<n>` with `use` set to match, and a lounge built from rug, sofa, table and plant.
  - `buildFloor(layout: OfficeLayout, catalog: FurnitureCatalog, ctx: { providers: Provider[]; roleIds: string[] }): FloorMap`. Tiles come from `layout.tiles`, and the walkable `floor` tiles under solid footprint tiles become `blocked`. Desks are the furniture with a `seat` (`Desk.id` = furniture id). Kind comes from `use`: a role missing from `ctx.roleIds` or a provider missing from `ctx.providers` → `spare`. Lounge = walkable tiles under `area: 'lounge'` items. Waiting spots = walkable non-seat non-lounge tiles ordered by BFS distance from the lounge (from the door when there is no lounge), `max(4, desks.length)` of them. Door = the `door` item. Unknown kinds or paints are skipped.
  - `validateLayout(layout: OfficeLayout, catalog: FurnitureCatalog): LayoutIssue[]` with `interface LayoutIssue { code: 'no-door' | 'many-doors' | 'door-off-edge' | 'out-of-bounds' | 'overlap' | 'wall-mount' | 'on-wall' | 'seat-unreachable' | 'unknown-kind' | 'unknown-paint' | 'paint-kind'; furnitureId?: string; x?: number; y?: number; blocking: boolean }`. `unknown-kind` and `unknown-paint` are non-blocking; every other code blocks.
- `floorTemplate(input)` = `buildFloor(templateLayout(input, bundledCatalog), bundledCatalog, input)` with `bundledCatalog = furnitureCatalog(atlasJson)`.
- `FloorMap` gains `paint: string[]` (sprite key per tile). `furniture` entries become `{ id: string; sprite: string; x: number; y: number; layer: 'floor' | 'object' }`. `Desk` gains `facing: 'up' | 'down' | 'left' | 'right'` and `monitor: Point`.
- Sim: a seated actor faces `desk.facing`. Typing frames are `type0/1` (up), `typeDown0/1` (down) and `typeSide0/1` (left/right, left mirrored). An empty lounge keeps idle actors seated.
- `deriveActors` gains `overrides: Record<string, string>`. Precedence: floor override (`main:<provider>` or `role:<roleId>`) > `role.appearanceId` > phase 7 default. Keys missing from the atlas are ignored.
- Store and dock: `coreStore` state `officeLayouts: Record<string, { layout: OfficeLayout | null; corrupt: boolean }>` (missing key = not loaded, cleared on snapshot, updated by `officeLayout`). Store functions: `loadOfficeLayout(workspaceId): Promise<void>`, `saveOfficeLayout(workspaceId, layout): Promise<OfficeReplyMsg>`, `resetOfficeLayout(workspaceId): Promise<OfficeReplyMsg>`. `DockView.office` gains `layouts` and those three functions.
- Panel: the floor = `buildFloor(saved ?? templateLayout(...))`. A corrupt row shows the template plus the `office.layoutCorrupt` notice. The sim is rebuilt when the built floor's desks or tiles change (phase 7 `sameDesks` widened to tiles).

- [ ] **Step 1: Write failing tests.** `layout.test.ts`: `template layout builds the phase 7 floor` (same desks, seats, door, lounge as before); `solid footprint tiles are blocked, rug tiles stay walkable`; `rotated desk gives a seat on the rotated side`; `desk of a deleted role acts as a spare`; `main desk of a disabled provider acts as a spare`; `unknown furniture kind is skipped and reported`; `seat-unreachable is blocking`; `door must be one, on the outer ring`; `window off the wall is wall-mount`; `furniture on a wall tile is on-wall` (except `mount: wall`); `floor paint on a wall tile is paint-kind`; `waiting spots fall back to the door without a lounge`. Keep all phase 7 `floor.test.ts` cases green. `render.test.ts`: `tiles are drawn with their paint sprite`; `floor-layer furniture is drawn before object-layer`. `sim.test.ts`: `seated actor faces the desk and uses matching typing frames`; `empty lounge keeps idle actors seated`. `actors.test.ts`: `floor appearance override wins over role appearance`. `OfficePanel.test.tsx`: `saved layout replaces the template`; `corrupt layout shows the template and a notice`; `layout is requested once per floor`.
- [ ] **Step 2: Run** `npx vitest run ui/src/office ui/src/components/panels/OfficePanel.test.tsx` → FAIL.
- [ ] **Step 3: Implement.** Reuse `findPath`-style BFS from `sim.ts` for reachability (export a `reachable(floor, from)` helper instead of copying it).
- [ ] **Step 4: Run** → PASS; `npx tsc -b`; `npm run shots` for `office` and `office-floors`. They must match the phase 7 look apart from the new desk sprites.
- [ ] **Step 5: Commit** `feat(ui): office floors from saved layouts`. Push.

### Task 4: Edit model with undo/redo

**Files:**
- Create: `ui/src/office/editModel.ts`, `ui/src/office/editModel.test.ts`

**Interfaces:**
- Consumes: `OfficeLayout`, `OfficeFurniture`, `OfficeDeskUse` (Task 2); `FurnitureCatalog`, `footprint`, `nextRotation` (Task 1); `validateLayout` (Task 3).
- Produces:
  - `type EditTool = 'select' | 'place' | 'paint'`
  - `interface EditState { layout: OfficeLayout; base: OfficeLayout; tool: EditTool; brush: { kind: string | null; rot: Rotation; paint: string | null }; selectedId: string | null; past: OfficeLayout[]; future: OfficeLayout[]; stroke: OfficeLayout | null }`
  - `type EditAction = { type: 'tool'; tool: EditTool } | { type: 'brush'; kind?: string | null; rot?: Rotation; paint?: string | null } | { type: 'select'; id: string | null } | { type: 'place'; x: number; y: number } | { type: 'move'; id: string; x: number; y: number } | { type: 'rotate'; id?: string } | { type: 'delete'; id: string } | { type: 'strokeStart' } | { type: 'paint'; x: number; y: number } | { type: 'strokeEnd' } | { type: 'assignDesk'; id: string; use: OfficeDeskUse } | { type: 'appearance'; key: string; character: string | null } | { type: 'undo' } | { type: 'redo' } | { type: 'replace'; layout: OfficeLayout }`
  - `createEditState(layout: OfficeLayout): EditState`, `makeEditReducer(catalog: FurnitureCatalog): (state: EditState, action: EditAction) => EditState`, `canPlace(layout, catalog, item: Omit<OfficeFurniture, 'id'>, ignoreId?: string): boolean`, `isDirty(state): boolean`.
- Rules: each committing action pushes `layout` to `past` (cap 100, oldest dropped) and clears `future`. A refused action returns the same state object. New ids are `f-<n>`, where n = 1 + the highest existing `f-` number. `rotate` without `id` rotates the brush. A rotation that would not fit is refused. `paint` with a floor paint turns a non-ring tile into floor, and with a wall paint turns it into wall. Ring tiles only change paint. The door tile cannot become wall. Tiles under solid furniture cannot become wall. The palette gains the paint id on first use and drops ids nobody uses at `strokeEnd`. `strokeStart`…`strokeEnd` is one history step, and an empty stroke adds none. `assignDesk` on a non-desk is refused. Giving a role or main use to a desk clears that use from any other desk (one desk per use per floor). `use: 'spare'` removes the field. `appearance` with `null` deletes the key. `replace` (Reset to template) is one undoable step.

- [ ] **Step 1: Write failing tests:** `place adds furniture with the next id`; `place refuses overlap and out-of-bounds`; `wall-mounted kinds place only on wall tiles`; `move keeps id and use`; `rotate turns the item clockwise and refuses a rotation that does not fit`; `delete removes the item and clears the selection`; `a paint stroke is one undo step`; `painting a wall turns floor into wall but never the ring kind or the door tile`; `palette drops unused paints at stroke end`; `assignDesk moves a role from another desk`; `assignDesk spare removes use`; `appearance null removes the override`; `undo/redo walk the history`; `new action clears redo`; `undo restores a deleted desk with its use`; `history keeps the last 100 steps`; `refused action returns the same state`; `isDirty is false after undoing back to base`.
- [ ] **Step 2: Run** `npx vitest run ui/src/office/editModel.test.ts` → FAIL.
- [ ] **Step 3: Implement** as pure functions over immutable copies. Never mutate `layout`.
- [ ] **Step 4: Run** → PASS; `npx tsc -b` clean.
- [ ] **Step 5: Commit** `feat(ui): office edit model with undo and redo`. Push.

### Task 5: Editor mode — canvas tools, palette, save

**Files:**
- Create: `ui/src/office/OfficeEditor.tsx` (toolbar + palette), `ui/src/office/OfficeEditor.test.tsx`, `ui/src/office/editorState.ts` (drafts outside React)
- Modify: `ui/src/office/render.ts`, `ui/src/office/render.test.ts`, `ui/src/components/panels/OfficePanel.tsx`, `ui/src/components/panels/OfficePanel.test.tsx`, `ui/src/office/FloorStrip.tsx` (`disabled` prop), `ui/src/styles.css`, i18n files, `e2e/shots/scenes.ts`

**Interfaces:**
- Consumes: Tasks 1–4; `DockView.office.saveOfficeLayout`, `resetOfficeLayout`, `layouts`.
- Produces:
  - `editorDrafts`: `getDraft(workspaceId): EditState | undefined`, `setDraft(workspaceId, state)`, `clearDraft(workspaceId)`. It is a module map like `composerState.ts`, cleared on save, cancel and workspace archive.
  - `drawScene` opts gain `edit?: { grid: boolean; selectedId: string | null; ghost: { sprite: string; x: number; y: number; ok: boolean } | null; issueTiles: Point[] }`. In edit mode `actors` is `[]`.
  - `tileAt(floor: FloorMap, px: number, py: number, scale: number): Point | null`, `furnitureAt(floor: FloorMap, layout: OfficeLayout, catalog: FurnitureCatalog, tile: Point): string | null` (top-most object, else floor layer).
  - `OfficeEditor({ state, dispatch, catalog, onSave, onCancel, onReset, saving, error })`.
- Behaviour: the "Edit floor" button shows when a floor is current. Edit mode hides actors, locks the floor strip (`aria-disabled`), shows the grid and pauses the sim. Toolbar buttons: Select, Paint, Rotate, Delete, Undo, Redo, Reset to template, Cancel, Save. Palette items are furniture kinds (pack names, thumbnails as CSS background from the bundled atlas URL), and swatches are the paints grouped floor/wall. Pointer in `place`: the ghost follows the tile and turns red when `canPlace` is false, and a click places the item. In `select`: a click selects, and a drag moves the item with one history step on drop. In `paint`: pointer down/move/up maps to `strokeStart`/`paint`/`strokeEnd`. Keys: `R`, `Delete`/`Backspace`, `Ctrl+Z`, `Ctrl+Y` / `Ctrl+Shift+Z`, arrows move the selection, and `Escape` clears the brush, then the selection, but never leaves edit mode. Save calls `saveOfficeLayout`; on `ok` it clears the draft and leaves edit mode, and on failure it stays with the error text. Cancel with changes asks for confirmation in-panel. Reset sends `replace` with `templateLayout`. When the layout being saved equals the current template, Save sends `ctlOfficeReset` instead of `ctlOfficeSave`. The floor then keeps following the template, so new roles get desks.

- [ ] **Step 1: Write failing tests.** `render.test.ts`: `edit mode draws grid, ghost and selection after furniture and no actors`; `tileAt and furnitureAt pick the top object`. `OfficeEditor.test.tsx`: `palette lists every furniture kind and paint from the catalog`; `pack names use tr when present`; `undo and redo buttons follow history`. `OfficePanel.test.tsx`: `edit button enters edit mode and hides actors`; `floor strip is locked while editing`; `click with a brush places furniture`; `drag moves the selected item in one step`; `paint drag is one stroke`; `keyboard rotate, delete, undo, redo`; `save is disabled while a blocking issue exists`; `save sends the layout and leaves edit mode`; `failed save keeps edit mode and the draft`; `draft survives closing and reopening the panel`; `cancel with changes asks first`; `reset then save sends ctlOfficeReset`.
- [ ] **Step 2: Run** the three test files → FAIL.
- [ ] **Step 3: Implement.** Pointer math reuses the phase 7 scale and offset. The draw loop draws on every edit state change and does not run idle frames.
- [ ] **Step 4: Run** → PASS; `npx tsc -b`; `npm run shots` with a new `office-editor` scene (edit mode, desk selected, ghost of a plant over a free tile). Check the PNGs at both sizes and both languages.
- [ ] **Step 5: Commit** `feat(ui): office editor canvas tools and save`. Push.

### Task 6: Inspector — desk roles, appearances, issues

**Files:**
- Create: `ui/src/office/EditorInspector.tsx`, `ui/src/office/EditorInspector.test.tsx`
- Modify: `ui/src/office/OfficeEditor.tsx`, `ui/src/components/panels/OfficePanel.tsx`, `ui/src/styles.css`, i18n files, `e2e/shots/scenes.ts`

**Interfaces:**
- Consumes: `EditState`, `EditAction` (Task 4); `validateLayout`, `LayoutIssue` (Task 3); `RoleView`, enabled providers, `atlas.characters`.
- Produces: `EditorInspector({ state, dispatch, catalog, roles, providers, characters, issues, onPickIssue })`.
- Behaviour (§6.8, §9a.12):
  - **Selected desk:** a "Used by" select offers Spare, Main – <provider> for each enabled provider, and Role – <name> for each role. The current holder of a use is named next to it ("moves from desk N"). A `use` pointing at a deleted role or disabled provider shows "Unknown (acts as spare)". Leaving a role without any desk on this floor is allowed and shows the hint "agents of this role take a spare desk".
  - **Selected non-desk:** kind name, rotation and a Delete button.
  - **Characters:** one row per enabled provider main and per role. Each row has a character select (Default + every atlas character key, each with a sprite preview) that writes `appearances`. Default shows which appearance applies (role setting or provider default).
  - **Issues:** a list of `validateLayout` results with localized text per `code`. Clicking an issue selects its furniture or flashes its tile. A blocking count is shown next to Save.
  - Hidden accessible list in edit mode: one button per furniture item (kind + position) that selects it.

- [ ] **Step 1: Write failing tests:** `desk select lists spare, enabled mains and every role`; `assigning a role names the desk it moves from`; `deleted role shows unknown acts as spare`; `role without a desk shows the spare hint`; `character select writes the override and Default removes it`; `default row shows the role appearance when set`; `issues list shows localized text and selects the item`; `blocking count matches validateLayout`; `hidden list has one button per furniture item`.
- [ ] **Step 2: Run** `npx vitest run ui/src/office/EditorInspector.test.tsx` → FAIL.
- [ ] **Step 3: Implement.** The inspector sits right of the canvas and below it under 520 px panel width (same breakpoint as the strip).
- [ ] **Step 4: Run** → PASS; `npx tsc -b`; shots `office-editor` plus a new `office-editor-desk` scene (role select open, one issue listed) at both sizes and both languages, including 760x500.
- [ ] **Step 5: Commit** `feat(ui): office editor inspector for desks and characters`. Push.

### Task 7: E2E, docs, phase end

**Files:**
- Create: `e2e/office-editor.spec.ts`
- Modify: `docs/superpowers/specs/2026-11-30-agent-dashboard-v2-design.md` (§6.8: phase 8 note: layouts per workspace in `office_layouts`, template fallback, pack format v2, default template not user-editable yet), `CONST.md` (office layout contract: `OfficeLayout` v1 fields and limits, atlas `version: 2` furniture/paint definitions, seated frames, the outer ring rule, one door), `CLAUDE.md` (project map: `core/src/office/`, the new `ui/src/office/` files), `BACKLOG.md`, `BACKLOGLOG.md`

- [ ] **Step 1: Write `e2e/office-editor.spec.ts`** with the fake CLIs and the `office` fixture: `place, rotate and delete a plant with undo and redo`; `paint a floor tile and a wall tile`; `assigning a desk to a role seats that role's agent there` (start a role subagent, read the actor list position or the drawer's desk name); `walling in the door blocks save`; `saved layout survives relaunch` (same userData, relaunch, layout still there); `reset to template removes the saved layout`.
- [ ] **Step 2: Run** `npx playwright test e2e/office-editor.spec.ts` (manager) → PASS.
- [ ] **Step 3: Phase end:** full `npx vitest run`, `npx tsc -b`, `npm run build`, `npm run shots`, `npm run e2e`. Compare office shots with phase 7 (warm, top-down; rotated desks read correctly).
- [ ] **Step 4: Commit** `test(e2e): office editor` with the docs. Push. BACKLOG "Next:": Samet's smokes (6.5, 7, 8) and the asset pack search (CC0-like, modification and redistribution allowed). Then the visual design phase or phase 9; Samet decides the order.
