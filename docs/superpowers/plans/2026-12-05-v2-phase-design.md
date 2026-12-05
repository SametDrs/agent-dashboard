# agent-dashboard v2 — Visual Design Phase Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the app one consistent look. Design tokens (color, type, spacing, radius, elevation, motion) come from one source. The app has a dark and a light theme with a System / Dark / Light setting. Buttons, inputs, tabs, chips, cards, lists, dialogs and empty/error states share one style. The UI font is used for interface text and the mono font only for code, paths and ids. Panel chrome and dockview follow the same tokens. Layout rules hold from 760x500 to 1400x900, and every text/background token pair meets WCAG AA, checked by a unit test. This phase comes after phase 8 and before phase 9 (terminal, wizard, notifications, polish).

**Architecture:** `ui/src/theme/tokens.ts` is the only place where token values live. It holds the theme-independent scale, a color map per theme and the list of contrast pairs. `npm run tokens` writes `ui/src/theme/tokens.css` from it: the scale goes on `:root`, and colors go on `:root[data-theme="dark"]` / `:root[data-theme="light"]`. A unit test fails when the CSS file is stale. `styles.css` uses only `var(--…)` tokens, and a CSS audit test (`cssAudit.ts`) blocks raw colors, raw font stacks and unknown mono selectors. The theme preference lives in `ServerSettings.theme` (core persists it like `language`). The renderer resolves `system` through `prefers-color-scheme`, sets `data-theme` and `color-scheme` on `<html>`, and caches the resolved theme in `localStorage` so the first paint already uses it. Small shared primitives (`EmptyState`, `ErrorNote`) replace ad-hoc empty and error markup. The office canvas art does not change; only the office chrome (floor strip, editor, drawer, notices) moves to `--office-*` tokens.

**Tech Stack:** React 18, plain CSS with custom properties (no CSS-in-JS, no new runtime dependency), TypeScript, Vitest (jsdom), `tsx` (existing dev dependency) for the token generator, Playwright `_electron` shots and e2e, dockview 8.11.1 CSS variables.

**Spec:** `docs/superpowers/specs/2026-11-30-agent-dashboard-v2-design.md` §6.9 (fixed top bar, compact limits in the sidebar, pending approvals stay visible), §7 and §6.12 (Electron security: no remote content; no logos, providers are told apart by color and name), §8 (phase 9 = terminal, wizard, polish; this phase must not take its scope), §9a.9 (en/tr, no hard-coded strings), §9a.16 (v1 themes carry over), §4 anti-goal "lost approval". Visual reference: `referans/mockup.html` (dark palette, provider colors, mascot style). The mockup loads Google Fonts; this app does not.

## Global Constraints

- **Not in scope (phase 9 or later):** terminal panel and its xterm theme (phase 9 reads the tokens), first-run wizard, Windows notifications and tray badge, app icon and installer art, animation and micro-interaction polish, office art, mascot redesign, and new panels or features. Behaviour stays the same except for the workspace action menu (Task 6) and the sidebar rail below 900 px (Task 6).
- **One token source:** values live only in `ui/src/theme/tokens.ts`. `tokens.css` is generated (`npm run tokens`) and committed. A test fails when it is stale. After Task 3, `styles.css` and the `.tsx` files hold no raw colors. The exceptions are `ui/src/mascots.ts` (mascot art), `ui/src/office/render.ts` and `ui/src/office/assets/` (canvas art).
- **Themes:** `dark` (default look, starts from the current palette) and `light`. The setting `theme: 'system' | 'dark' | 'light'` defaults to `'system'`. A missing or invalid stored value reads as `'system'` (`parseSettings` default mode). The office canvas renders the same in both themes. Only the chrome around it changes.
- **Fonts:** no remote fonts, no font files and no new dependency. UI stack: `"Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif`. Mono stack: `"Cascadia Mono", Consolas, ui-monospace, monospace`. Both ship with Windows 11. Inter and JetBrains Mono leave the stacks, so the look no longer depends on whether a user has them installed. Mono is used only for code, diffs, tool lines, paths, ids, model ids, `kbd` and tabular numbers. The audit test pins that list.
- **Contrast:** every pair in `CONTRAST_PAIRS` meets 4.5:1 (text) or 3:1 (focus ring and control borders, WCAG 1.4.11) in both themes. Disabled controls are exempt and use opacity. Provider colors are per theme (for example, the agy beige needs a darker value on light).
- **Sizes:** shots run at 1400x900, 1000x700 and 760x500 (`SHOT_SIZES`). No scene may overflow horizontally. At 760x500 the dock starts inside the viewport (Task 6). Turkish strings must not clip.
- **Shots at every task:** before Task 1, the manager captures a baseline with `SHOTS_DIR=shots/design-baseline npm run shots`. Every task then runs `npm run shots` (or `SHOTS_SCENES=… npm run shots:only` after a build) for the scenes it touches, and both the implementer and the manager look at the PNGs and compare them with the baseline. A visible defect reopens the task. From Task 2 on, the matrix also writes the light theme in English (`-light` file suffix).
- No new runtime dependency. CSP unchanged (`style-src 'self' 'unsafe-inline'` already allows the generated stylesheet). New strings go through `useT` in both `ui/src/i18n/en.ts` and `tr.ts`.
- Accessibility: every interactive element has a visible `:focus-visible` ring (`--color-focus`, 2 px) in both themes. `outline: none` is allowed only together with a `:focus-visible` replacement. Keyboard paths stay as they are.
- Routing: Codex Sol (high) writes. When Codex has no credit, a Claude Opus coder writes. Astra medium reviews, one review per task, in parallel with the next task. Task 6 gets two reviews because it touches approval visibility. Claude manages and runs shots and e2e (Codex's sandbox cannot start Electron).
- TDD. Per task, run only that task's vitest files and `npx tsc -b`. Run full vitest and `npm run e2e` (no approval needed) at the phase end.
- One commit per task on `v2`, then push. No AI attribution. **`BACKLOG.md` (Now line and phase task list) and `BACKLOGLOG.md` (date, task, commit, writer/reviewer, test and shots result) go in every task commit**, and `CONST.md` when a fixed fact is added (Task 1 token contract, Task 2 `theme` setting, Task 3 font and mono policy, Task 6 breakpoints). Never commit `e2e/zz-smoke-*.spec.ts`, `tsconfig.tsbuildinfo` or `shots/`.
- `main` moves only after Samet's smokes. Design phase commits reach `main` only after their own smoke.

## Review Focus

1. **A pending approval becomes hard to see** (sidebar collapsed to a rail, light theme, warning colors too pale, `.pendbadge` covered at 760x500). The badge and approval cards stay visible and readable in every size and theme. Task 6 tests `rail shows the pending approval count` and `pending badge is not covered by the rail`; Task 7 e2e `pending approval stays visible with the rail at 760x500`.
2. **Contrast or token drift** (a hex value creeps back into `styles.css`, a new text color skips the pair list, `tokens.css` is edited by hand). Task 1 tests `every text pair meets 4.5:1 in both themes` and `tokens.css matches tokensCss()`; Task 3 test `styles.css has no raw colors`.
3. **Wrong theme at startup or after a change** (flash of the other theme, `system` not following the OS, invalid stored value, settings from before this phase). Task 2 tests `missing theme reads as system`, `system follows prefers-color-scheme changes`, `cached theme is applied before the first render`; Task 7 e2e `theme survives relaunch` and `system theme follows nativeTheme`.
4. **Layout breaks at the edges** (760x500 stacked layout hides the dock, Turkish labels clip, the workspace bar wraps into three rows, dialogs taller than the window). The shots spec asserts no horizontal overflow in every scene and the dock top inside the viewport; Task 6 tests `narrow window shows the rail instead of the full sidebar` and `secondary workspace actions live in the workspace menu`.
5. **Lost focus visibility or keyboard paths** (restyled buttons drop the ring, the rail overlay traps focus, the menu is mouse-only). Task 4 test `no outline removal without a focus-visible replacement`; Task 6 tests `Escape closes the sidebar overlay and returns focus` and `workspace menu works from the keyboard`.
6. **The office loses its look** (canvas smoothing, art recolored by the theme, chrome unreadable on light). `image-rendering: pixelated` and the canvas colors stay. Office scenes are reviewed in both themes.

---

### Task 1: Design tokens, one source, contrast test

**Files:**
- Create: `ui/src/theme/tokens.ts`, `ui/src/theme/tokens.test.ts`, `ui/src/theme/tokens.css` (generated), `scripts/gen-tokens.ts`
- Modify: `package.json` (`"tokens": "tsx scripts/gen-tokens.ts"`), `ui/src/main.tsx` (import `./theme/tokens.css` before `./styles.css`), `ui/src/styles.css` (the `:root` block is removed; the legacy names come from `tokens.css`), `ui/index.html` (`<html lang="en" data-theme="dark">`), `CONST.md`

**Interfaces:**
- Produces in `tokens.ts`:
  - `type ThemeName = 'dark' | 'light'`; `const THEME_NAMES: readonly ThemeName[]`
  - `const COLOR_KEYS` (as const): `bg`, `surface`, `surface-2`, `surface-3`, `sunken` (chat and diff background), `border`, `border-strong`, `text`, `text-muted`, `text-subtle`, `accent`, `on-accent`, `focus`, `success`, `warning`, `danger`, `info`, `success-bg`, `warning-bg`, `danger-bg`, `info-bg`, `on-warning`, `claude`, `codex`, `agy`, `diff-add`, `diff-del`, `diff-hunk`, `overlay`, `office-bg`, `office-surface`, `office-surface-2`, `office-border`, `office-text`, `office-text-muted`, `office-accent`, `office-notice-bg`, `office-notice-text`. `type ColorKey = typeof COLOR_KEYS[number]`.
  - `const THEMES: Record<ThemeName, Record<ColorKey, string>>`. Values are `#rrggbb` or `#rrggbbaa` only. Dark starts from the current `:root` and office values in `styles.css`; a value changes only where a pair fails.
  - `const SHADOWS: Record<ThemeName, Record<'1' | '2' | '3', string>>`
  - `const SCALE`: `font: { ui, mono }` (stacks from Global Constraints), `text: { xs: '11px', sm: '12px', md: '13px', lg: '15px', xl: '18px', '2xl': '22px' }`, `leading: { tight: 1.25, normal: 1.45, relaxed: 1.6 }`, `weight: { regular: 400, medium: 500, semibold: 600 }`, `space: { 0: '0', 1: '2px', 2: '4px', 3: '6px', 4: '8px', 5: '12px', 6: '16px', 7: '20px', 8: '24px' }`, `radius: { sm: '4px', md: '6px', lg: '8px', xl: '12px', pill: '999px' }`, `control: { h: '32px', hCompact: '28px' }`, `motion: { fast: '120ms', normal: '200ms', ease: 'cubic-bezier(.2,0,0,1)' }`, `z: { dock: 10, popover: 20, toast: 30, modal: 35 }`.
  - `interface ContrastPair { fg: ColorKey; bg: ColorKey; over?: ColorKey /* base under a translucent bg */; min: 4.5 | 3 }`; `const CONTRAST_PAIRS: ContrastPair[]`. Text pairs (4.5): `text`, `text-muted` and `text-subtle` on `bg`, `surface`, `surface-2` and `sunken`; `success`, `warning`, `danger`, `info`, `claude`, `codex` and `agy` on `surface` and `surface-2`; each status color on its `-bg` over `surface`; `on-accent` on `accent`; `on-warning` on `warning`; `diff-*` on `sunken`; `office-text` and `office-text-muted` on `office-bg` and `office-surface`; `office-notice-text` on `office-notice-bg`. Non-text pairs (3): `focus` on `bg`, `surface`, `surface-2` and `office-surface`; `border-strong` on `surface` and `surface-2`.
  - `contrastRatio(fg: string, bg: string, over?: string): number`. It uses WCAG relative luminance, composites a translucent `bg` over `over` and a translucent `fg` over the result.
  - `tokensCss(): string`. It emits a header comment (`generated by npm run tokens; edit tokens.ts`), `:root{--font-ui…--z-modal}`, `:root,:root[data-theme="dark"]{--color-*…; --shadow-*; color-scheme:dark}`, `:root[data-theme="light"]{…; color-scheme:light}`, and a marked legacy alias block (`--bg: var(--color-bg)`, `--panel`, `--panel2`, `--line`, `--text`, `--muted`, `--dim`, `--claude`, `--codex`, `--agy`, `--warn`, `--err`, `--run`, `--done`, `--mono`). Task 3 removes the alias block. CSS names: `--font-ui`, `--font-mono`, `--text-<size>`, `--leading-<name>`, `--weight-<name>`, `--space-0`…`--space-8`, `--radius-<name>`, `--control-h`, `--control-h-compact`, `--motion-fast`, `--motion-normal`, `--ease`, `--z-<name>`, `--color-<key>`, `--shadow-1`…`--shadow-3`. Output is deterministic.

- [ ] **Step 0 (manager):** baseline shots `SHOTS_DIR=shots/design-baseline npm run shots`.
- [ ] **Step 1: Write failing tests.** `tokens.test.ts`: `contrastRatio of black on white is 21 and of a color on itself is 1`; `contrastRatio composites a translucent background`; `every theme defines every color key as hex`; `every text pair meets 4.5:1 in both themes` (the failure message names theme, pair and ratio); `every non-text pair meets 3:1 in both themes`; `tokens.css matches tokensCss()` (reads the file with `node:fs`); `tokensCss keeps the legacy aliases`; `scale and shadows cover both themes`.
- [ ] **Step 2: Run** `npx vitest run ui/src/theme/tokens.test.ts` → FAIL.
- [ ] **Step 3: Implement** `tokens.ts` and `scripts/gen-tokens.ts` (writes `ui/src/theme/tokens.css` from `tokensCss()`), then run `npm run tokens`. Choose light values that pass every pair (light surfaces, dark text, deeper provider and status colors). Remove the `:root` block from `styles.css`. Do not change any other rule in this task. CONST.md: the token contract (one source, generator, contrast rule, color key list).
- [ ] **Step 4: Run** → PASS; `npx tsc -b` clean; `npm run shots`. Dark shots match the baseline except where a value changed for contrast. Name those in BACKLOGLOG.
- [ ] **Step 5: Commit** `feat(ui): design tokens with one source and a contrast test` (+ BACKLOG, BACKLOGLOG, CONST). Push.

### Task 2: Theme setting — system, dark, light

**Files:**
- Create: `ui/src/theme/applyTheme.ts`, `ui/src/theme/applyTheme.test.ts`, `ui/src/theme/useMediaQuery.ts`
- Modify: `shared/types.ts` (`ServerSettings.theme`, `DEFAULT_SETTINGS`), `core/src/settings.ts`, `core/test/settings.test.ts`, `ui/src/App.tsx`, `ui/src/main.tsx`, `ui/src/components/Settings.tsx`, `ui/src/components/Settings.test.tsx`, i18n files, `e2e/shots/launch.ts` (`theme` option), `e2e/shots/shots.spec.ts` (theme matrix), `e2e/shots/scenes.ts` (`settings-appearance` scene), `CONST.md`

**Interfaces:**
- Produces in `shared/types.ts`: `type ThemePref = 'system' | 'dark' | 'light'`; `ServerSettings.theme: ThemePref`; `DEFAULT_SETTINGS.theme = 'system'`.
- Core: `parseSettings` accepts only the three values. Default mode turns a missing or invalid value into `'system'`, and reject mode throws `Invalid setting: theme`.
- Produces in `applyTheme.ts`:
  - `resolveTheme(pref: ThemePref, prefersDark: boolean): ThemeName`
  - `applyTheme(theme: ThemeName, root?: HTMLElement): void` sets `data-theme`, sets `style.colorScheme` and writes `localStorage['ad.themePref']` (a storage error is ignored).
  - `cachedTheme(): ThemeName` returns the cached value, else `'dark'`. `main.tsx` calls `applyTheme(cachedTheme())` before `createRoot`.
  - `useAppliedTheme(pref: ThemePref | undefined): ThemeName`. Before settings arrive it keeps the cached theme. It follows `useMediaQuery('(prefers-color-scheme: dark)')` while `pref === 'system'`.
- Produces in `useMediaQuery.ts`: `useMediaQuery(query: string): boolean`. It subscribes to `change` and returns `false` when `matchMedia` is missing (jsdom).
- Settings: a new "Appearance" section above "Language" with a `Theme` select (System / Dark / Light). Keys: `settings.appearance`, `settings.theme`, `settings.themeSystem`, `settings.themeDark`, `settings.themeLight`.
- Shots: `launchApp({ theme?: ThemePref })` picks the theme in Settings like the language. `SHOT_MATRIX = [{lang:'en',theme:'dark'},{lang:'tr',theme:'dark'},{lang:'en',theme:'light'}]`. File name `${scene}-${w}x${h}-${lang}${theme === 'light' ? '-light' : ''}.png`, so dark names stay unchanged. `index.json` rows gain `theme`. `SHOTS_THEMES=dark` limits the run.

- [ ] **Step 1: Write failing tests.** `core/test/settings.test.ts`: `missing theme reads as system`; `invalid theme is rejected in reject mode`; `theme round-trips`. `applyTheme.test.ts`: `resolveTheme maps system by preference and keeps manual choices`; `applyTheme sets data-theme, color-scheme and the cache`; `cached theme is applied before the first render` (`cachedTheme` with and without a stored value, and with a broken storage); `system follows prefers-color-scheme changes` (fake `matchMedia` firing `change`); `manual theme ignores the OS preference`. `Settings.test.tsx`: `theme select saves the chosen theme`; `theme select shows the current value`.
- [ ] **Step 2: Run** `npx vitest run core/test/settings.test.ts ui/src/theme/applyTheme.test.ts ui/src/components/Settings.test.tsx` → FAIL.
- [ ] **Step 3: Implement.** `App.tsx` calls `useAppliedTheme(settings?.theme)` next to the `lang` effect. CONST.md: the `theme` setting contract and the `ad.themePref` cache key. Before the phase end, the light theme may still look rough in places that Tasks 3–6 fix. It only has to be readable.
- [ ] **Step 4: Run** → PASS; `npx tsc -b`; `npm run shots` with the new matrix. Read `settings-appearance` in both themes, and `start`, `chat-approval` and `office` in light.
- [ ] **Step 5: Commit** `feat(ui): light and dark themes with a system setting` (+ BACKLOG, BACKLOGLOG, CONST). Push.

### Task 3: Colors through tokens, typography and the mono policy

**Files:**
- Create: `ui/src/theme/cssAudit.ts`, `ui/src/theme/styles.test.ts`
- Modify: `ui/src/styles.css` (every raw color and font stack → tokens; legacy aliases replaced by `--color-*` / `--font-*`), `ui/src/theme/tokens.ts` + regenerated `tokens.css` (alias block removed), `ui/src/components/UsageChart.tsx` (provider colors as `var(--color-…)` through `style`/class, not hex), components that show a path, id or model id (add class `mono`): `Sidebar.tsx`, `WorkspaceBar.tsx`, `ChatView.tsx`, `SessionGrid.tsx`, `AgentCard.tsx`, `WorkspaceHistory.tsx`, `NewSession.tsx`, `CONST.md`

**Interfaces:**
- Produces in `cssAudit.ts` (pure, string in → findings out):
  - `rawColors(css: string): { line: number; value: string }[]`: hex, `rgb(`, `rgba(`, `hsl(`, and the named colors `white`, `black` and `red` in declarations. `transparent`, `currentColor` and `inherit` are allowed.
  - `fontDeclarations(css: string): { line: number; selector: string; value: string }[]`: `font-family` and the family part of the `font` shorthand.
  - `monoSelectors(css: string): string[]`: selectors whose rule uses `var(--font-mono)`.
  - `legacyVars(css: string): string[]`: uses of the alias names listed in Task 1.
  - `hexLiterals(source: string): string[]` for `.tsx`/`.ts` sources.
- Typography: `body` uses `var(--font-ui)`, `var(--text-md)` and `var(--leading-normal)`. Headings, buttons, tabs, labels, menus, chips and status text use the UI font. Utility `.mono` sets `font-family: var(--font-mono)` and `font-variant-numeric: tabular-nums`. `MONO_SELECTORS` (the pinned list inside `styles.test.ts`) covers `.mono`, `code`, `kbd`, `pre`, `.diff`, `.files`, `.tool`, `.cline`, `.approval .asummary`, `.approval-detail`, `.ashell-cmd`, `.ashell-meta`, `table.tv`, `.row span:last-child`, `.stats b`, and the elements that show ids and paths (session native id, workspace path, model id).

- [ ] **Step 1: Write failing tests.** `styles.test.ts`: `styles.css has no raw colors`; `styles.css uses no legacy token names`; `every font family comes from --font-ui or --font-mono`; `mono is used only by the pinned selectors`; `tokens.css has no legacy alias block`; `no hex literals in ui/src .tsx files outside the allowlist` (allowlist `ui/src/mascots.ts`, `ui/src/office/render.ts`, `ui/src/office/assets/`). Also add small unit cases for each `cssAudit` function (`rawColors finds hex and rgb but not transparent`, …).
- [ ] **Step 2: Run** `npx vitest run ui/src/theme` → FAIL.
- [ ] **Step 3: Implement.** Map each raw color to its semantic token. Translucent tints become `color-mix(in srgb, var(--color-x) N%, transparent)`, or a `-bg` token when a contrast pair covers the tint. The office chrome rules (`.office-*`) use `--color-office-*`. Shadows use `--shadow-*`. Run `npm run tokens`. CONST.md: font stacks and the mono policy.
- [ ] **Step 4: Run** → PASS; `npx vitest run ui/src/components` (markup class additions only); `npx tsc -b`; `npm run shots` (all scenes). Buttons and tabs now use the UI font. Ids and paths stay mono.
- [ ] **Step 5: Commit** `feat(ui): colors and fonts through tokens` (+ BACKLOG, BACKLOGLOG, CONST). Push.

### Task 4: Base components — controls, chips, cards, states, focus

**Files:**
- Create: `ui/src/components/ui/State.tsx`, `ui/src/components/ui/State.test.tsx`
- Modify: `ui/src/styles.css` (base component section at the top, after reset), `ui/src/theme/cssAudit.ts`, `ui/src/theme/styles.test.ts`, `ui/src/layout/DockHost.tsx` (dock empty state), `ui/src/components/panels/PlaceholderPanel.tsx`, i18n files if a state needs a new string

**Interfaces:**
- Produces in `State.tsx`:
  - `EmptyState({ title, hint?, action?, compact? }: { title: string; hint?: string; action?: ReactNode; compact?: boolean })` renders `<div className="state-empty" role="status">`.
  - `ErrorNote({ children, onRetry?, retryLabel? }: { children: ReactNode; onRetry?: () => void; retryLabel?: string })` renders `<div className="state-error" role="alert">` with an optional `.btn.sm` retry.
- CSS primitives (class names stay where they exist, so markup churn is small):
  - Buttons: `.btn` (neutral, `--control-h`, `--radius-md`, UI font), `.btn.primary` (accent fill, `--color-on-accent`), `.btn-danger`, `.btn.ghost`, `.btn.sm`, `.btn.on` / `[aria-pressed="true"]`, `:disabled` / `[aria-disabled="true"]` (opacity, no hover).
  - Fields: one rule for `input:not([type=checkbox],[type=radio],[type=range])`, `textarea`, `select` and `.num` (surface-2, `--color-border-strong`, `--radius-md`, `--control-h`, focus ring). `.field-error` uses `--color-danger`.
  - Tabs: `.tabs` and `.ttabs` share a segmented style. The selected tab uses `aria-selected` / `.on`.
  - Chips and badges: `.badge`, `.pbadge`, `.dchip`, `.workspace-count` and `.workspace-child-chip` share `.chip` metrics (`--text-xs`, `--radius-pill`, `--space-1`/`--space-3` padding). Status variants are `.chip.success|warning|danger|info`, and provider variants keep `.claude|.codex|.agy`.
  - Cards and lists: `.card`, `.lim`, `.approval`, `.sesshead`, `.chathead`, `.composer` and `.workspace-bar` use `--color-surface`, `--radius-xl`, `--color-border` and `--shadow-1` for floating ones only. List rows (`.sess`, `.history-entry`, `.role-list>li`, `.opt`) share hover and selected tokens.
  - Dialogs and popovers: `.settings`, `.term`, `.layout-menu-popover` and `.cmenu-actions` use `--shadow-3`, `--radius-xl`/`--radius-lg` and `--color-overlay` for `.shade`.
  - Focus: a global `:focus-visible { outline: 2px solid var(--color-focus); outline-offset: 2px }`. Ad-hoc focus colors (`--done`, `--text`) are removed.
  - Switch `.sw`, range and checkbox use `accent-color: var(--color-accent)`.
- Audit additions: `outlineRemovals(css)` finds `outline: none|0` in a rule that is not `:focus:not(:focus-visible)` and has no `:focus-visible` sibling rule. `rawRadii(css)` finds `border-radius` values other than `var(--radius-*)`, `50%` and `inherit`.

- [ ] **Step 1: Write failing tests.** `State.test.tsx`: `EmptyState renders title, hint and action as a status`; `ErrorNote is an alert and calls onRetry`; `ErrorNote without onRetry has no button`. `styles.test.ts`: `global focus-visible ring uses --color-focus`; `no outline removal without a focus-visible replacement`; `border radii come from tokens`; `button variants exist` (`.btn`, `.btn.primary`, `.btn-danger`, `.btn.ghost`, `.btn.sm`, disabled). `DockHost.test.tsx`: `empty dock shows EmptyState with the reset action`.
- [ ] **Step 2: Run** `npx vitest run ui/src/theme ui/src/components/ui ui/src/layout/DockHost.test.tsx` → FAIL.
- [ ] **Step 3: Implement** the primitives and adopt `EmptyState` in `DockHost` and `PlaceholderPanel`. Do not restyle screen layouts yet (Task 5).
- [ ] **Step 4: Run** → PASS; `npx vitest run ui/src/components`; `npx tsc -b`; `npm run shots` (all scenes, both themes). Check focus rings by tabbing in one manual shot pass (manager), or add a temporary local scene that is not committed.
- [ ] **Step 5: Commit** `feat(ui): shared component styles and state primitives` (+ BACKLOG, BACKLOGLOG). Push.

### Task 5: Screens — chat, approvals, composer, new session, settings, limits, cards

**Files:**
- Modify: `ui/src/styles.css` (screen sections), `ui/src/components/ChatView.tsx`, `ChatItems.tsx`, `ApprovalCard.tsx`, `Composer.tsx`, `ComposerMenu.tsx`, `NewSession.tsx`, `Settings.tsx`, `LimitCards.tsx`, `SessionGrid.tsx`, `AgentCard.tsx`, `ChildAgentTree.tsx`, `WorkspaceHistory.tsx`, `WorktreeReview.tsx`, `DiffView.tsx`, `LayoutMenu.tsx`, their existing tests where markup changes (`ApprovalCard.test.tsx`, `LimitCards.test.tsx`, `SessionGrid.test.tsx`, `ChatView.test.tsx`, `NewSession.test.tsx`, `LayoutMenu.test.tsx`), i18n files only if a new state string is needed

**Interfaces:**
- Consumes: tokens (Task 1), primitives `EmptyState`, `ErrorNote`, `.btn` variants, `.chip` (Task 4).
- Rules:
  - Chat: `.chatscroll` uses `--color-sunken`. User bubble = `surface-2` with `--radius-lg`. Assistant text = `--color-text` in the UI font with `--leading-relaxed`. Tool and notice lines stay mono with `text-subtle`/`warning`. "Not delivered" uses `.chip.warning`. Chat errors (`.cerr`) become `ErrorNote`.
  - Approval card: `--color-warning-bg` over surface with a warning border and a clear action row. Allow (once) = `.btn.primary`, Deny = `.btn-danger`, and the others = `.btn`. Order and labels do not change.
  - Composer: the bar puts model, effort and mode selects in one row of equal-height controls. Send = `.btn.primary`, Stop = `.btn-danger` while a turn runs.
  - New session: the provider picker cards use the provider color only for the border and the mascot. The model list rows use the list-row tokens. Errors become `ErrorNote`.
  - Settings: section headings `--text-xs` semibold uppercase `text-subtle`. Rows use `.opt` list rows. The dialog body scrolls inside `max-height: calc(100dvh - 48px)`.
  - Limits: compact and panel cards share one card style. "No data yet" becomes `EmptyState compact`. Bars use the provider color tokens.
  - Session and agent cards: the left provider stripe stays. Status tints use the `-bg` tokens. The empty grid (`.empty`) becomes `EmptyState`.
  - Workspace history, worktree review, diff view and layout menu use the list, dialog and popover primitives. `.layout-error` and `.office-editor-error` become `ErrorNote`.

- [ ] **Step 1: Write failing tests:** `ApprovalCard.test.tsx` `allow is the primary action and deny the danger action`; `LimitCards.test.tsx` `provider without data shows an empty state`; `SessionGrid.test.tsx` `no sessions shows an empty state`; `ChatView.test.tsx` `chat error is an alert and keeps its existing action`; `NewSession.test.tsx` `create error is an alert`; `LayoutMenu.test.tsx` `layout error is an alert`; `Composer.test.tsx` `send is primary and stop is danger while running`.
- [ ] **Step 2: Run** those test files → FAIL.
- [ ] **Step 3: Implement.** Keep every accessible name, role and keyboard path unchanged, so the e2e selectors stay valid.
- [ ] **Step 4: Run** → PASS; `npx vitest run ui/src/components`; `npx tsc -b`; `npm run shots` for `start`, `newsession-*`, `settings`, `settings-appearance`, `layout-menu` and `chat-approval` in both themes and all sizes.
- [ ] **Step 5: Commit** `feat(ui): restyle chat, approvals and dialogs with shared components` (+ BACKLOG, BACKLOGLOG). Push.

### Task 6: Panel chrome, dockview theme, density and responsive rules

**Files:**
- Create: `ui/src/components/Sidebar.test.tsx`, `ui/src/components/WorkspaceBar.test.tsx`
- Modify: `ui/src/styles.css` (app grid, sidebar, top bar, dock, office chrome, density and breakpoint sections), `ui/src/components/Sidebar.tsx`, `ui/src/components/WorkspaceBar.tsx`, `ui/src/App.tsx` (rail state, `.pendbadge` placement), `ui/src/layout/DockHost.tsx` (explicit dockview theme class), `ui/src/components/panels/OfficePanel.tsx` and `ui/src/office/FloorStrip.tsx` / `OfficeEditor.tsx` / `EditorInspector.tsx` (class names only, if needed), i18n files, `e2e/shots/shots.spec.ts` (all-scene overflow and dock-top checks), `e2e/shots/scenes.ts` (`sidebar-rail` scene), e2e specs that click workspace actions (selector update only, not run until Task 7), `CONST.md`

**Interfaces:**
- Consumes: `useMediaQuery` (Task 2); primitives (Task 4).
- Breakpoints (CONST.md): `wide` > 1100 px, `medium` 901–1100 px, `narrow` ≤ 900 px; `short` height ≤ 600 px.
- Sidebar: at `narrow` the sidebar becomes a 56 px rail. The rail shows the brand mark, one mascot per active session with its status dot, the pending approval count, and the settings button. A "Sessions" toggle (`aria-expanded`) opens the full sidebar as an overlay over the dock (`--z-modal`, `--shadow-3`). `Escape` or an outside click closes it and focus returns to the toggle. The app-grid stacking rules in `@media (max-width:760px)` (`.app`, `aside.side`, `main`) are removed, so the dock always fills the rest of the window. `.pendbadge` moves into the top bar flow instead of `position: fixed; left: 200px`, and it stays visible in every mode.
- Top bar: `WorkspaceBar` keeps the workspace tabs, the session tabs, `Add workspace` and `New session` visible. `Recent folders`, `History`, `Rename workspace` and `Archive workspace` move into a "Workspace" menu button (`aria-haspopup="menu"`, arrow keys, `Escape`). Their accessible names inside the menu stay the same. The empty left area at 1000x700 holds the tabs.
- Density: at `short` the `:root` overrides set `--control-h` to `--control-h-compact` and step chrome paddings down one space step. The panel content type scale does not change.
- Dockview: one explicit theme class on the dock host maps every `--dv-*` variable used by dockview 8.11.1 (taken from `node_modules/dockview-core/dist/styles/dockview.css`) to tokens, in both themes. Tabs use the UI font and `--text-sm`. The active tab shows a 2 px accent underline. Sashes use `border` and `focus` on hover.
- Office chrome: the floor strip, editor toolbar, palette, inspector, drawer, notices and confirm bar use the office tokens and the shared `.btn`, field and chip styles. The canvas, its scaling and `image-rendering: pixelated` stay as they are.
- Shots spec: for every scene and size, `overflowX === false` and the dock host's top < viewport height − 120 px (`dockTop` metric in `index.json`). `start` keeps its header ≤ 15 % assertion at 1000x700.

- [ ] **Step 1: Write failing tests.** `Sidebar.test.tsx` (fake `matchMedia`): `narrow window shows the rail instead of the full sidebar`; `rail shows the pending approval count`; `toggle opens the sidebar overlay`; `Escape closes the sidebar overlay and returns focus`; `wide window shows the full sidebar without a toggle`. `WorkspaceBar.test.tsx`: `secondary workspace actions live in the workspace menu`; `workspace menu works from the keyboard`; `add workspace and new session stay visible`. An `App.test.tsx` case: `pending badge is not covered by the rail` (badge is inside the top bar, not fixed).
- [ ] **Step 2: Run** `npx vitest run ui/src/components/Sidebar.test.tsx ui/src/components/WorkspaceBar.test.tsx ui/src/App.test.tsx` → FAIL.
- [ ] **Step 3: Implement.** Update the e2e and shots helpers that click `Recent folders`, `History`, `Rename workspace` or `Archive workspace`: open the Workspace menu first. CONST.md: breakpoints and the rail rule.
- [ ] **Step 4: Run** → PASS; `npx vitest run ui/src`; `npx tsc -b`; `npm run shots` (all scenes, full matrix, plus the new `sidebar-rail` scene with the overlay open). Read every 760x500 shot: the dock is visible and the approval badge readable. Read the office scenes in both themes.
- [ ] **Step 5: Commit** `feat(ui): panel chrome, dock theme and responsive layout` (+ BACKLOG, BACKLOGLOG, CONST). Push.

### Task 7: E2E, shots, docs, phase end

**Files:**
- Create: `e2e/design.spec.ts`
- Modify: `docs/superpowers/specs/2026-11-30-agent-dashboard-v2-design.md` (a short design phase note after §6.9: tokens in `ui/src/theme/tokens.ts`, themes System/Dark/Light, system fonts only, AA test, rail below 900 px, workspace menu), `CONST.md` (final check of the token, theme, font, mono and breakpoint facts), `CLAUDE.md` (project map: `ui/src/theme/` (`tokens`, `tokens.css`, `applyTheme`, `useMediaQuery`, `cssAudit`), `ui/src/components/ui/`; command `npm run tokens`; shots matrix with `-light` and `SHOTS_THEMES`), `BACKLOG.md`, `BACKLOGLOG.md`

- [ ] **Step 1: Write `e2e/design.spec.ts`** with the fake CLIs: `theme survives relaunch` (pick Light, relaunch with the same userData, `html[data-theme="light"]` before and after); `system theme follows nativeTheme` (theme System, then `app.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = 'light' })` flips `data-theme`, and back to `dark`); `pending approval stays visible with the rail at 760x500` (fake Claude approval, viewport 760x500, the badge and the approval card are in the viewport, Allow works); `focus ring is visible on top bar controls` (Tab to `New session`, computed `outline-style` is not `none` and `outline-color` equals the focus token in both themes); `workspace menu reaches History and Rename` (keyboard only).
- [ ] **Step 2: Run** `npx playwright test e2e/design.spec.ts` (manager) → PASS.
- [ ] **Step 3: Phase end:** full `npx vitest run`, `npx tsc -b`, `npm run build`, `npm run shots` (full matrix), `npm run e2e`. Compare the final shots with `shots/design-baseline` scene by scene. Record in BACKLOGLOG the header height at 1000x700, the dock top at 760x500 and any scene that still looks off.
- [ ] **Step 4: Commit** `test(e2e): design phase themes and responsive checks` with the docs. Push. BACKLOG "Next:": Samet's smoke for the design phase (both themes, System switch, 760x500 rail, workspace menu, both languages), then phase 9.
