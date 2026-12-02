# SPDX-License-Identifier: MIT

# UI

`ui/` is the M3a browser shell (version 0.2.0). It is a real terminal surface,
not the old M2 status page: login, authenticated config, a single relay socket
and 1/2/4 xterm panes. `ui/index.html` is the source template; `ui/dist` is the
built output embedded by `sure-pack`.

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
  from `@shing.wong/sure-ui/compose` with `console: true`

`ui/dist` is gitignored. The CLI default is `ui/dist`; `--ui-dir` and
`SURE_TERM_UI_DIR` still override it.

## M3a shell

- **Login:** `POST /api/auth/login`, HttpOnly cookie. A 401 whose
  `details.adminConfigured` is false tells the user to set
  `SURE_TERM_ADMIN_EMAIL`/`SURE_TERM_ADMIN_PASSWORD`; a wrong password stays a
  plain denial.
- **Config:** authenticated `GET /api/config` returns `uiUrl`, `relayUrl`,
  `version`, `build` and `coreAbi`.
- **Transport:** one WebSocket to the relay on the UI hostname. The shell sends
  `{type:"hello"}`, reads `{type:"status", socket}`, then creates local panes
  with `POST /api/panes {kind:"local", cols, rows, socketId}`.
- **Frames:** binary `0x00 <pane> <bytes>` writes to the matching xterm;
  `0x01`/`0x02` are decoded and reported. Input is base64 `write` with a
  per-pane sequence starting at 1; `stale` resyncs and retries once.
- **Panes:** `.sure-pane-grid[data-layout="1x1|2x1|2x2"]`; 1, 2 and 4 panes are
  real, with FIT resize and focus.
- **Toolbar:** `.sure-menu__item` buttons follow the sure-factor 0.6.3
  `"<Description> (<Shortcut>)"` contract. Copy/Export/Print are M3b
  placeholders; Clear, theme switching, layout and Logout are real.
- **Addon:** `SureAgentAddon` implements `ITerminalAddon` and forwards OSC
  133/52 events. It does not fork xterm and has no runtime dependency.

## Non-goals in M3a

- No clipboard writes, print/export, CRUD drawers, scriptlet approval or updater
  UI (M3b).
- No full Playwright matrix (M3c).
- No PTY implementation in the browser; the host owns processes.
- No product logic in `sure-ui`, `sure-factor` or xterm.

## Tests

`ui/test/*.test.mjs` covers frame decoding, base64, sequences/resync, pane
layout, menu labels and the relay URL; `build.test.mjs` checks the emitted
artifacts. They run under `node --test` without a browser.
