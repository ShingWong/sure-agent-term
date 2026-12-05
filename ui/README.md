# SPDX-License-Identifier: MIT

# UI

`ui/` is the M3/M4 browser shell (version 0.4.0). It is a real terminal
surface, not the old M2 status page: login, authenticated config, a single relay
socket, a multi-tab workspace with per-tab splits, persistent-session reattach,
the live buffer/clipboard/print work, the settings/CRUD drawer, the Sessions/
Geometry panels and the v0.3.1 Connections panel. `ui/index.html` is the source
template; `ui/dist` is the built output embedded by `sure-pack`.

## Build

```bash
npm run build:ui   # or npm run build
```

`scripts/build-ui.mjs` uses the root esbuild to produce:

- `ui/dist/index.html` (copied from `ui/index.html`)
- `ui/dist/app.js` (xterm 6, FIT 0.11, the shell and the Sure UI notification
  runtime)
- `ui/dist/app.css` (xterm CSS plus the unlayered shell CSS)
- `ui/dist/themes/{positronic,nord,forest,dracula,dark,vision-system,vision-atkinson}.css`
  (the CRT/Amber/Green/White choices reuse `positronic.css` and drive the
  console layer's `data-phosphor`/`data-scanlines` attributes)
  from `@shing.wong/sure-ui/compose` with `console: true, tabs: true`

`ui/dist` is gitignored. The CLI default is `ui/dist`; `--ui-dir` and
`SURE_TERM_UI_DIR` still override it.

## M3a shell

- **Login:** `POST /api/auth/login`, HttpOnly cookie. A 401 whose
  `details.adminConfigured` is false tells the user to set
  `SURE_TERM_ADMIN_EMAIL`/`SURE_TERM_ADMIN_PASSWORD`; a wrong password stays a
  plain denial.
- **Config:** authenticated `GET /api/config` returns `uiUrl`, `relayUrl`,
  `version`, `build` and `coreAbi`.
- **Transport:** one WebSocket to the relay on the UI hostname. The relay shares
  the UI port by default, so the shell opens `ws(s)://<location.host>/`; a
  different-port tunnel or reverse proxy is followed from `location` and must be
  admitted by `SURE_TERM_ALLOWED_ORIGINS`. The shell sends
  `{type:"hello"}`, reads `{type:"status", socket}`, then creates local panes
  with `POST /api/panes {kind:"local", cols, rows, socketId}`.
- **Frames:** binary `0x00 <pane> <bytes>` writes to the matching xterm;
  `0x01`/`0x02` are decoded and reported. Input is base64 `write` with a
  per-pane sequence starting at 1; `stale` resyncs and retries once.
- **Panes:** `.sure-pane-grid[data-layout="1x1|2x1|2x2"]`; 1, 2 and 4 panes are
  real, with FIT resize and focus.
- **Toolbar:** `.sure-menu__item` buttons follow the sure-factor 0.6.3
  `"<Description> (<Shortcut>)"` contract. Copy Whole, Clear, Export, Print
  Screen, Print Buffer, theme switching, layout and Logout are real handlers.
- **Addon:** `SureAgentAddon` implements `ITerminalAddon` and forwards OSC
  133/52 events. It does not fork xterm and has no runtime dependency.

## M3b-1 clipboard, buffer and print

- **Live buffer:** `GET /api/buffer?pane=&offset=&limit=` returns
  `{pane,lines,total,truncated}` (default 500, ceiling 2000);
  `POST /api/buffer/clear {pane}` clears one pane;
  `GET /api/buffer/export?pane=&format=txt|json|html` returns a bounded window.
  An offset past the end is `E_BUFFER_RANGE` (416).
- **Dual clipboard:** `ClipboardState` keeps PRIMARY and CLIPBOARD independent.
  Selection and OSC 52 `p` update PRIMARY; smart Ctrl+C (selection -> copy,
  no selection -> `\x03`), Ctrl+Shift+C and OSC 52 `c` update CLIPBOARD.
  Middle-click pastes PRIMARY; Ctrl+Shift+V/Shift+Insert paste CLIPBOARD. The
  toolbar "PuTTY" checkbox sets `syncPrimaryToClipboard`.
- **Paste safety:** multi-line paste requires confirmation
  (`E_PASTE_MULTILINE`) unless remembered for the session. When
  `navigator.clipboard` is unavailable (LAN HTTP) or denied, a `<textarea>`
  dialog accepts the paste manually. Copy uses the Clipboard API, then a hidden
  textarea/`execCommand` fallback. No `alert()`, `innerHTML` or HTML sink is
  used for clipboard data.
- **Print/export:** `ui/src/print.ts` builds a sure-document layout (Letter,
  50 rows per sheet, `@truncated_notice` when bounded) and `renderDocument`
  produces printable HTML. Print Screen uses the visible xterm viewport; Print
  Buffer fetches the host live-buffer HTML (default 500, ceiling 2000). The
  document is written to an iframe `srcdoc` and `contentWindow.print()` is
  called. Downloads use Blob/object URLs and revoke them.
- **Status routing:** WS link states update `.sure-console__status` and the
  sure-ui `statusBar`; OSC 133 `D;0` is a 4-second success toast; `D;1+` is a
  sticky `sidePanel` item with pane/exit code and an explicit brain-recall
  placeholder; `E_BUFFER_LIMIT`/507, stale resync and malformed OSC 52 use
  toasts or the inline status.

## M3b-2 settings, CRUD, approvals and updater

- **Build-time generation:** `scripts/generate-client-components.mjs` declares a
  small synthetic host/group/key/scriptlet/terminal schema and calls sure-factor 0.6.4
  `generateClientComponent` for the catalog `form` and `data-table` entries.
  `scripts/build-ui.mjs` runs it before esbuild; `ui/src/generated/` is
  gitignored. The generated form supplies `sure-form__*` labels, controls,
  help/error rows and inline errors; the table supplies `sure-table__*` cells.
- **Drawer:** the `settings` catalog classes (`sure-dialog-overlay`,
  `sure-dialog`, `sure-settings__nav`, `sure-settings__panel`) with a
  `sure-menu` tab list and seven sections: Theme, Terminal, Clipboard,
  Scriptlets/approvals, Hosts & Groups, Keys/Vault, Updates. sure-ui 0.3.9 has
  no `sure-settings__*` layout rules, so `app.css` adds only the drawer grid,
  search row and action spacing around those catalog names.
- **Resources:** hosts add/list/remove; groups add/list/add-host/remove-host;
  keys list masked names, set via the vault passphrase prompt plus
  `PUT /api/keys/:name`, and remove; scriptlets add/list/remove/Run. The lists
  use the generated tables plus the catalog `search-filter`
  (`sure-search__*`) input.
- **Approval UI:** the toolbar Approvals item carries a `sure-menu__badge`
  count and the `"<Description> (<Shortcut>)"` title/aria-label. A semi-auto
  run opens a name/pane-only modal whose Approve/Deny calls the host API; an
  `auto` run writes immediately and shows a toast. `E_CONFIRM` is a pending
  approval, never an error. The scriptlet body is dropped by the UI parser and
  never appears in state, logs or toasts.
- **Vault:** the passphrase is used for `POST /api/vault/unlock`, cleared from
  the input in `finally`, never stored or logged, and the vault is locked on
  logout. Key values are write-only; only masked names are listed.
- **Updates:** Settings → Updates calls authenticated `GET /__update`, shows
  current/latest/available plus configured/unconfigured state, and posts
  download/apply with `x-sure-term: 1`. Apply always opens an explicit
  confirmation first. A source-run refusal is an explanatory message, not a
  crash. No update URL is hardcoded or kept in UI state.

## v0.3.1 connections and mouse selection

- **Connections:** the toolbar `Connections` item opens the settings section of
  the same name. Saved hosts offer `Connect`, `Credential` (SSH only) and
  `Remove`; the Active connections table comes from `GET /api/panes` and offers
  `Focus`/`Disconnect`; `New local pane` opens a local shell. `Connect` posts
  `{kind:"ssh", hostId, cols, rows, socketId}` (or `kind:"local"`) to
  `/api/panes`, reuses an unallocated pane, adds one up to four, or replaces
  the focused pane. SSH needs an unlocked vault; the panel sends the user to
  Keys & Vault when it is locked.
- **Credentials:** use the `Credential` action to pre-fill the vault key
  `host:<id>:password`; change the suffix to `privateKey` for a key. Only the
  masked key name is listed. The host-key policy remains `accept-new` in this
  release.
- **Live pane metadata:** SSH panes carry `hostId`/`hostName`; the header shows
  the profile name and a `mouse` badge when the application enables DEC mouse
  tracking.
- **Mouse fix:** a middle-click now consumes the native Linux `paste` event and
  replays the PRIMARY text once through the multi-line confirmation path, so
  it no longer pastes twice. In mouse-tracking applications, hold **Shift** and
  drag to select; the one-time hint explains this.
- **Drag selection:** a plain drag updates xterm's selection and shell PRIMARY;
  `Ctrl+Shift+C` copies to CLIPBOARD, or enable PuTTY mode to mirror selection
  immediately. The terminal remains the source of truth.

## M4 multi-tab workspace and persistent sessions

- **Tabs:** `@shing.wong/sure-ui@0.4.0` `createTabStore`/`tablistKeyAction` plus
  the `tabs` CSS family. `ui/src/workspace-ui.ts` renders `.sure-tabs` and the
  per-tab split tree; inactive `.sure-tabs__panel` elements stay mounted with
  `hidden`, and xterm is never disposed on a tab switch.
- **Splits:** `ui/src/splits.ts` is a pure four-leaf tree. `horizontal` is
  side-by-side, `vertical` stacks, ratios clamp to 15–85%, and the mobile
  media query stacks horizontal splits below 720px. Drag a
  `.sure-split__divider` or use its arrow keys.
- **Sessions:** `ui/src/session-client.ts` owns xterm and the
  `POST /api/sessions`/`attach`/`detach` lifecycle. `SnapshotAssembler` in
  `ui/src/protocol.ts` reassembles `snapshot-start`/chunks/`snapshot-end`
  before the attach response and buffers post-barrier binary frames per pane.
- **Persistence:** `localStorage["sure-agent-term.tabs.v1"]` stores the tab order,
  active tab, split tree and session ids (no scrollback, no secrets). On relay
  ready the shell reconciles `GET /api/sessions`, reattaches live ids, and marks
  missing ids `session ended` with a **Restart shell** action.
- **Geometry:** `ui/src/geometry.ts` computes fixed font sizes without a CSS
  transform; `computeFixedFontScale` keeps xterm mouse hit-testing exact and lets
  `.sure-pane__scroll` provide native overflow. Settings → Terminal has the
  live-pane card, presets and host defaults. `POST /api/hosts` accepts an
  optional per-host `geometry` profile.
- **Close prompt:** a tab/split close with running sessions offers
  Kill/Detach/Cancel. Detach pre-flights `maxDetachedSessions`; a partial
  failure removes only the already-detached panes and leaves the rest open.
- **Keybindings:** `Alt+Shift+T/W/]/[/1…9/D/E`; `Alt+Arrow` moves split focus
  only from the tab strip, pane headers or split dividers, never from xterm.
- **Tests:** `ui/test/splits.test.mjs`, `geometry.test.mjs`, the new
  `protocol.test.mjs` assembler cases and `settings.test.mjs` parsers. The
  Playwright matrix is 22/22, including hidden-tab refit, split focus, geometry
  lock, fit-floor, alternate-screen clear, reload reattach, stale-tab restart
  and the updater live-session warning.

## Browser permission limits

The Clipboard API is only available in a secure context (HTTPS or
`localhost`/`127.0.0.1`). A LAN HTTP origin may see `navigator.clipboard` as
undefined or reject reads/writes; the shell then uses the textarea fallback and
reports the limitation rather than silently dropping data. Browsers do not
expose the X11 PRIMARY selection through the Clipboard API, so PRIMARY is
maintained in shell state and mirrored to the system clipboard only in PuTTY
mode (where the browser permits it). `Shift`+drag selection bypasses remote
mouse capture where xterm 6 supports it; the terminal remains the source of
truth.

## M3c browser proof

- `e2e/` runs the real host and drives this UI through Chromium via
  `sure-web-testing`'s `BrowserManager` (ADR-031). It covers login, tabs,
  hidden-tab refit, splits, geometry/font scaling, selection/copy, paste and
  the fallback, print/export, approvals, updates, reload reattach, stale-tab
  restart and logout. The matrix is 22/22.
- The matrix caught the Print Screen viewport bug: xterm 6 keeps the viewport
  height on `Terminal.rows`, not on `IBuffer`. `visibleBufferLines` now takes
  that value explicitly.

## Non-goals in M3

- No scrollback search or fully keyboard-only management flow in the committed
  v0.3.0 matrix; both are recorded as post-M3 follow-ups, not claimed.
- No PTY implementation in the browser; the host owns processes.
- No product logic in `sure-ui`, `sure-factor` or xterm.
- No scriptlet body display, key value display or passphrase persistence.
- No automatic update apply; the source-run refusal is never bypassed.

## Tests

`ui/test/*.test.mjs` covers frame decoding, base64, sequences/resync, split-tree
operations, font-scale math, the snapshot assembler, menu labels, the relay URL,
clipboard/print actions, the CRUD form state, session/host-settings parsers, the
approval/updater state and the Print Screen viewport shape; `build.test.mjs`
checks the emitted artifacts, the generated sure-form/sure-table/settings markup,
the tabs CSS family and the closed-dialog rule. They run under `node --test`
without a browser.
