# Plan: Mobile-Safe Terminal Console

Status: implemented — `sure-ui@0.3.10` + `sure-agent-term@0.3.12`.

## Objective

Eliminate viewport horizontal overflow and clipped/misaligned toolbar, menu,
popover, and modal controls in `sure-agent-term` by moving generic responsive
toolbar/mobile rules into `@shing.wong/sure-ui` (0.3.10) and aligning product
CSS and E2E assertions in `sure-agent-term` (0.3.12) with exact cascade layers,
intrinsic toolbar width (~922 px), and visual viewport geometry.

## Constraints & Non-Goals

- No HTML changes (`ui/index.html`) and no JS changes (`ui/src/main.ts`).
- No `!important` and no color declarations in `sure-ui` mobile/console rules.
- No "more" overflow menu in this pass; wrapping `.sure-menu` across rows on
  narrow viewports is accepted.
- Visual viewport assertions only: always compute
  `const vw = window.visualViewport?.width ?? document.documentElement.clientWidth`
  and
  `const vh = window.visualViewport?.height ?? window.innerHeight`
  (never `window.innerWidth` alone).
- Isolated E2E pages/contexts: run each mobile viewport check on a fresh
  page/context rather than resizing an active desktop terminal page mid-suite,
  so xterm sizing and later desktop steps remain undisturbed.

## Step 1: Upstream Changes in `@shing.wong/sure-ui` (0.3.10)

### `src/styles/console.ts` (`consoleMobile`)

- Keep `@media (max-width: 640px)` for existing pane collapse behavior inside
  `sure.mobile`.
- Add a separate `@media (max-width: 960px)` block inside `consoleMobile` (also
  within `sure.mobile`) so dense toolbars and `.sure-menu` wrap across the
  ~922 px intrinsic width cliff:

```css
@media (max-width: 960px) {
  .sure-console { min-width: 0; max-width: 100%; }
  .sure-console__toolbar { flex-wrap: wrap; max-width: 100%; }
  .sure-console__actions {
    flex: 1 1 100%;
    min-width: 0;
    max-width: 100%;
    flex-wrap: wrap;
  }
  .sure-console__actions .sure-menu {
    flex-wrap: wrap;
    min-width: 0;
    max-width: 100%;
  }
}
```

### Console dialog bounds (`consoleMobile`, not `mobileLayer`)

The plan originally put the generic dialog bounds in the shared `mobileLayer`.
Implementation found that this block has not changed since it was introduced and
is byte-frozen by the 0.1.9 lineage proof; editing it invalidates the frozen
fixture and the typography hashes for every consumer. The bounds therefore ship
inside the opt-in `consoleMobile` block (still in `@layer sure.mobile`):

```css
@media (max-width: 640px) {
  .sure-dialog-overlay { overflow: auto; }
  .sure-dialog { max-height: calc(100dvh - 1rem); }
  .sure-dialog__body { min-height: 0; }
}
```

- Note: unlayered `dialog.sure-dialog` and `.sure-settings` rules in
  `sure-agent-term` outrank `@layer sure.mobile`, so the console rule provides
  a generic bound while the terminal's mobile `.sure-settings` override
  provides the effective cap for Settings. Other terminal dialogs keep their
  own unlayered sizing unless adjusted in the terminal base.
- The shared mobile block stays untouched; default theme output and the frozen
  fixture remain byte-identical.

### `src/index.test.ts`

- Assert that `@media (max-width: 960px)` (toolbar/action/`.sure-menu` wrap) and
  `@media (max-width: 640px)` (pane collapse plus dialog bounds) exist as
  separate blocks inside `sure.mobile`.
- Assert that the dialog bounds live inside `consoleMobile` within `sure.mobile`.
- Keep existing "no `!important`" and "colour-free" assertions passing.

### Publish / Stage 0.3.10

- Bump `sure-ui` to `0.3.10`, run `npm run verify` (build + vitest + security
  checks), and push to `master`.
- If staged npm publish approval is delayed, use a local `npm pack` tarball
  temporarily during development, then switch to `^0.3.10` and run `npm ci`
  before tagging `v0.3.12`.

## Step 2: Product CSS in `sure-agent-term` (`ui/src/app.css`)

### Exact Cascade Gate (961 px vs. 960 px)

- Gate `.sure-console__actions { flex: 0 0 auto; }` strictly to
  `@media (min-width: 961px)` so it never overrides the 960 px mobile wrap rule.

### Popover Anchor Fix

- Update `.sure-menu__popover` in the terminal's CSS from `top: 2.35rem;` to
  `top: 100%;` so it anchors below the full wrapped `.sure-menu` container
  instead of overlapping wrapped rows.

### Terminal Breakpoint Rules (`@media (max-width: 720px)`)

Keep existing brand-hiding and pane-stacking rules, plus theme/sync and
settings dialog sizing:

```css
@media (max-width: 720px) {
  .sure-console__theme { flex: 0 0 auto; max-width: 100%; }
  .sure-console__theme-select { max-width: 100%; }
  .sure-settings-overlay { padding: 0.5rem; overflow: auto; }
  .sure-settings {
    width: 100%;
    max-width: calc(100vw - 2rem);
    max-height: calc(100dvh - 2rem);
  }
  .sure-settings__layout { min-height: 0; }
}
```

## Step 3: Verification & Release (`v0.3.12`)

### Upstream & Dependency Gate

- Pass `npm run verify` in `sure-ui@0.3.10`.
- In `sure-agent-term`, switch the dependency to `^0.3.10`, run `npm ci`,
  verify the installed `sure-ui` version is `0.3.10`, and add a test asserting
  that `compose({ theme, console: true })` output contains the 960 px
  toolbar/menu wrap rules.

### Playwright E2E Matrix (390×844, 412×783, and 900×900)

For each viewport (390×844, 412×783, 900×900), on a fresh page/context:

- Assert `document.documentElement.clientWidth` and
  `window.visualViewport?.width` match the target width (390, 412, 900).
- Assert `document.documentElement.scrollWidth <= vw`.
- Assert `#theme-select`, `[data-action="settings"]`,
  `.sure-console__actions`, and `.sure-menu` bounding boxes stay within
  `0 <= left` and `right <= vw`.
- Open `#export-menu` and assert both viewport bounds
  (`0 <= left`, `right <= vw`, `bottom <= vh`) and anchor placement
  (`popover.top >= menu.bottom - 1` relative to `.sure-menu`).
- Open Settings, assert `.sure-settings` bounding box fits within `vw` and
  `vh`, assert `#settings-close` bounding box is inside the viewport
  (`left >= 0`, `right <= vw`, `top >= 0`, `bottom <= vh`), click
  `#settings-close`, and confirm the Settings modal closes.
- Type `echo MOBILE_OK` and confirm it reaches the active terminal pane.

Keep desktop E2E tests passing on their own page/context.

### Release & Documentation

- Update `docs/design.md` documenting the 960 px toolbar wrap vs. 640 px pane
  collapse and 720 px brand/pane rules, `top: 100%` popover anchoring,
  unlayered dialog height behavior, and 412×783 / 900×900 viewports.
- Update `docs/plan-agent-term.md` with the v0.3.12 section.
- Run full unit tests, the E2E suite, package smoke check, cold-start benchmark,
  and security scans.
- Capture an Android emulator screenshot confirming the fix, tag `v0.3.12`, and
  verify the live manifest and hub record.

## Follow-up: v0.3.13

Review after the v0.3.12 release found the `.sure-settings*` rules in the 720 px
block were declared before the later unlayered base rules with the same
selectors. Media queries add no specificity, so `min-height: 0` and the
height/padding caps were dead (portrait passed only because the viewport is
taller than 24 rem). The rules moved below the base, a `max-height: 40rem`
query now covers landscape phones and short windows (the width query misses
844×390), and the E2E matrix adds 844×390 and 412×340 with computed-style and
body-containment checks.
