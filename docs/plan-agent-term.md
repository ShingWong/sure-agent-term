# Plan: M0–M4

**Delivery status (v0.4.1).** M0, M1, M2, M3 and M4 are implemented and green.
M2 is complete: security/port foundation, loopback server and relay, the CLI,
the update boundary and the SEA package all ship in v0.2.0. M3a adds the browser
shell; M3b-1 adds the live buffer, clipboard and print/export; M3b-2 adds the
settings/CRUD drawer, the scriptlet approval API/UI and the updater UI; M3c adds
the committed browser matrix in `e2e/` and the v0.3.0 release candidate. M4
(v0.4.0) adds persistent sessions, the multi-tab workspace, per-tab splits,
geometry/font scaling, the Sessions panel and the 3-way close prompt. M5
(v0.5.0) federation and the SSH host-key UX remain planned.

The original work order described a terminal with a full host, CRT UI and brain
federation. This delivery is deliberately re-scoped: the zero-I/O core and its
contract are built and tested first; side effects come later.

## M0 — Foundation (done)

Delivered:

- `git init -b main`, MIT licence (2026 Shing Wong / Project Sure), root
  workspace manifest.
- `AGENTS.md`, `README.md` and the docs contract.
- Pinned security gate workflow plus a Node 22 CI workflow.
- `githooks/pre-commit`, `scripts/verify-docs.mjs` (orphan links, status-banner
  versions and `--base` currency mapping).
- Package skeletons: core, host-node ports, CLI `--version`, `ui/README.md`.
- Cold-start bench fixture and `scripts/bench-cold.mjs`.

Acceptance: `npm install`, `npm run build`, `npm test`, `npm run verify:docs`
and `npm run bench:cold` pass; structural and history scans pass.

## M1 — Zero-I/O core (done)

Delivered in `packages/core`:

- AssemblyScript 0.28.x, raw bindings, `dist/core.wasm`.
- `sure_abi_version`, `sure_init`, `sure_effects`, `sure_effects_len`,
  `sure_feed`, `memory`.
- Frame codec for data/resize/group with encode and decode.
- OSC 133 A/B/C/D with BEL and ST, exit code and payload.
- OSC 52 clipboard/primary base64 decode into separate buffers.
- Bounded 2000-line scrollback with `E_BUFFER_LIMIT`.
- Scriptlet FSM: idle, semi-auto, auto, awaiting-approval.
- Import scan allowing only `env.abort`.
- A1 tests plus a `mountWasmCore` handshake test.

Explicit non-goals: no PTY, no SSH, no vault, no brain, no UI, no effects.

## M2 — Node host and CLI (v0.2.0)

### M2a — host security and port foundation (done)

Delivered in `packages/host-node`:

- `TermStore`: `node:sqlite` WAL database at `SURE_TERM_HOME/sure.db` with
  hosts, groups, group membership, sealed secrets, scriptlets and settings;
  forward-only schema; `0700` home and `0600` database where possible.
- `Vault`: scrypt-derived AES-256-GCM records, lock/unlock, tamper detection,
  no plaintext and no key in the database.
- `TermAuth`: `createSimpleAuth` wrapper, local-admin bootstrap, login/logout,
  in-memory sessions, `E_AUTH_DENIED` and the `auth:denied` event helper.
- `WriteFence`: per-pane monotonic sequences with `E_STALE_WRITE`/409.
- `createPtyPort`: guarded `node-pty`, quoted POSIX `script` fallback and the
  Windows `E_PTY_UNAVAILABLE` capability gap.
- `createSshPort`: `ssh2` shell sessions with strict/accept-new host keys and
  vault-supplied credentials that are never logged.
- `FakeBrain`: deterministic in-memory `ingestTurn`/`querySiblings`.

### M2b-1 — host server and binary relay (done)

Delivered in `packages/host-node` without a version bump:

- `CoreBridge`: mounts `core.wasm` through `mountWasmCore` with `env.abort`,
  owns the wasm scratch region, and exposes frame encode/decode, the bounded
  `at_buf_*` scrollback and OSC 133/52 parsing.
- `startHostServer`: loopback HTTP API (auth/session, hosts, groups,
  scriptlets, vault/keys, panes, buffer) with JSON `E_*` errors.
- Cookie sessions (`sure_term_session`, HttpOnly, SameSite=Lax) and strict
  Origin allow-listing on WebSocket upgrades.
- Binary relay protocol: `0x00` data, `0x01` resize, `0x02` group; JSON
  `write`/`resize`/`close`/`group` with a 409 `stale` fence response.
- `onWsClose` kills every pane owned by the socket; pane output is split on
  LF/CRLF, appended to the core buffer and sent as a binary frame.
- Suites: `core-bridge.test.mjs` and `server.test.mjs` with fake PTY/SSH and
  temporary homes/UI fixtures. `ws` is only a host devDependency.

### M2b-2 — CLI, update and packaging (done)

Delivered in v0.2.0:

- `packages/cli/src/index.ts`: `--version`/`--help`, `doctor`, `serve --ui`,
  `host`, `group`, `key`, `scriptlet`, `buffer`, `--agent '<json>'` and the
  internal `apply-update` delegation. Secrets come from stdin/env, never argv;
  `key list` masks values.
- `packages/host-node/src/update.ts`: `checkTermUpdate`, `downloadTermUpdate`
  and `applyTermUpdate` over the shared `createSelfUpdater`. The manifest URL
  comes from `SURE_TERM_UPDATE_URL`; a source run refuses to replace node.
- `GET /__update`, `POST /__update/download` and `POST /__update/apply` behind
  the session cookie plus the `x-sure-term: 1`/Origin rule. Only the packaged
  build returns `restarting` and exits after the response flushes.
- `ui/index.html`: the M2 status page (over 1 KiB) used by the cold gate. M3a
  replaced it with the console source template; the packaged UI is `ui/dist`.
- `sure-pack.json`, `scripts/package.mjs`, `npm run package` and the real
  `scripts/bench-cold.mjs` (5 runs, 350 ms median, body > 1 KiB).
- Standalone smoke from a copied binary with no checkout/node_modules:
  `--version`, `doctor`, `GET /`, `GET /__update` (401 without a session).
- `node-pty` stays external to the esbuild bundle; `scripts/package.mjs`
  embeds its runtime JS and the platform prebuilds as SEA assets, and
  `loadNodePty` loads the extracted copy. The POSIX `script` fallback remains
  for source runs without a native addon.

Exit criteria: a local shell runs in a pane through the host; a missing
`node-pty` falls back or reports `E_PTY_UNAVAILABLE`; no secret is logged;
cold-start gate still passes. M2b-1 met the server and relay half; M2b-2 meets
the CLI and packaging half.

## M3 — CRT console UI (v0.3.0)

### M3a — browser shell (done at 0.2.0)

Delivered:

- `ui/src/main.ts` + `ui/src/protocol.ts` + `ui/src/sure-agent-addon.ts`;
  `ui/index.html` is the source template.
- `scripts/build-ui.mjs` (esbuild) emits `ui/dist/index.html`, `app.js`,
  `app.css` and seven theme CSS files generated with
  `compose({ theme, console: true })`; `positronic` is the default.
- Local-admin login with the `details.adminConfigured` hint, authenticated
  `GET /api/config`, one relay WebSocket and the `hello` status handshake.
- 1/2/4 local xterm panes with FIT resize, `.sure-pane-grid` layouts, focus,
  per-pane input sequences with stale resync/retry, binary frame decoding,
  `.sure-console*` markup, bounded reconnect, and toolbar
  Clear/theme/layout/logout.
- `SureAgentAddon` implements `ITerminalAddon` and forwards OSC 133/52 without
  forking xterm.
- `GET /api/config` host test, UI pure-helper tests and a build-output test.
- M3a left Copy/Export/Print as labelled placeholders; M3b-1 replaced them
  with real handlers (see below). No clipboard or print work was claimed in
  the M3a commit itself.

### M3b — clipboard, print and management UI

#### M3b-1 — live buffer, clipboard and print (done at 0.2.0)

Delivered:

- Live-pane buffer endpoints: `GET /api/buffer?pane=&offset=&limit=`
  (`{pane,lines,total,truncated}`, default 500, ceiling 2000,
  `E_BUFFER_RANGE` 416 for an offset past the end), `POST /api/buffer/clear`
  and `GET /api/buffer/export?pane=&format=txt|json|html` with bounded
  `@truncated_notice` output and sure-document HTML.
- `ClipboardState` keeps PRIMARY and CLIPBOARD independent: selection/OSC 52
  `p` to PRIMARY; smart Ctrl+C, Ctrl+Shift+C and OSC 52 `c` to CLIPBOARD;
  middle-click pastes PRIMARY; Ctrl+Shift+V/Shift+Insert paste CLIPBOARD;
  standard/PuTTY mode (`syncPrimaryToClipboard`) toggle.
- Multi-line paste confirmation (`E_PASTE_MULTILINE`), a `<textarea>` fallback
  for LAN HTTP/navigator.clipboard denial, no `alert()` and no HTML sinks.
- Toolbar Copy Whole/Clear/Export (.txt/.json/.html)/Print Screen/Print
  Buffer with real handlers and exact `"<Description> (<Shortcut>)"` labels.
- `renderDocument` printable HTML in a print iframe (`srcdoc`, `print()`),
  Blob/object-URL exports with revocation, visible-viewport Print Screen and
  host live-buffer Print Buffer (default 500, ceiling 2000).
- WS link states to `.sure-console__status` plus sure-ui `statusBar`; OSC 133
  `D;0` success toast; `D;1+` sticky sidePanel error with a brain-recall
  placeholder; `E_BUFFER_LIMIT`/507, stale and malformed OSC 52 feedback.

#### M3b-2 — management UI, approvals and updater (done at 0.2.0)

Delivered:

- Host scriptlet run/approval API: exact `semi-auto`/`auto` modes,
  `POST /api/scriptlets/:id/run {pane}`, authenticated `GET /api/approvals`,
  approve/deny with a five-minute TTL and a 128-pending cap, body snapshots
  held only in memory, and exactly-once writes through the pane PTY/SSH.
  `E_CONFIRM` is a 202 pending state; unknown/used/expired approvals are 409
  `E_APPROVAL_NOT_FOUND`. Host writes consume the per-pane `WriteFence`
  sequence and broadcast the next expected number.
- `ApprovalStore` plus host tests for auto writes, semi-auto pending, approve
  exactly once, deny writing nothing, expiry, auth, unknown ids/modes and no
  body in responses or logs.
- Settings drawer with Theme, Terminal, Clipboard, Scriptlets/approvals, Hosts/Groups,
  Keys/Vault and Updates sections. Hosts add/list/remove; groups
  add/list/add-host/remove-host; keys list masked names, set behind a
  passphrase-unlock prompt and remove; scriptlets add/list/remove and Run.
- sure-factor 0.6.3 `generateClientComponent` emits the `form` and `data-table`
  modules at build time from a small synthetic schema; the generated
  `sure-form__*`/`sure-table__*` contract supplies accessible labels and inline
  field errors. Pure state lives in `ui/src/forms.ts` and `ui/src/settings.ts`
  for `node --test`.
- Approval badge in the toolbar (`sure-menu__badge`, label
  `"<Description> (<Shortcut>)"` plus the live count), a name/pane-only
  approve/deny modal, an auto-run toast, and no command body in state, logs or
  toasts.
- Settings → Updates calls authenticated `GET /__update`, shows
  current/latest/available and the channel state (GitHub latest release,
  override or disabled), sends `x-sure-term: 1` on download/apply, requires an
  explicit confirmation before apply, and renders a source-checkout refusal as
  an explanatory message. The GitHub latest-release manifest is the default; no
  URL is stored in UI state.
- The M3b-1 dialog-visibility and duplicate-relay-output fix is merged into
  this branch, including its regression test and the closed-dialog CSS rule.

### M3c — Playwright matrix and v0.3.0 release (done)

Delivered:

- `e2e/run_tests.py` starts the real CLI host in a temporary `SURE_TERM_HOME`
  and `HOME`, parses the printed UI/relay URLs, waits on `/api/health`, serves
  a loopback mock release manifest, and always stops the browser, host process
  group and manifest server on success or failure.
- `e2e/test_agent_term.py` uses `sure-web-testing`'s `BrowserManager` and sets
  `ALLOW_EVALUATE=true` for three local-only seams: a clipboard recorder, a
  captured relay socket and DOM/storage reads. It covers login; 1/2/4 panes,
  focus, `data-layout` and FIT resize; mouse selection copy, Copy Whole,
  single-line paste, multi-line confirmation and the textarea fallback; exact
  toolbar `title`/`aria-label`; relay disconnect/reconnect, OSC 133 `D;1`
  sticky sidePanel, `buffer_limit` and stale toasts; txt/json/html export;
  Print Screen and truncated Print Buffer; semi-auto scriptlet add/run/approve
  once/deny and the badge; mock update check/download, source-run apply refusal
  and a no-secret UI-state scan; logout.
- Print Screen now passes `Terminal.rows` explicitly because xterm 6's
  `IBuffer` has no `rows` member. The browser matrix caught the empty-document
  defect; the pure test now matches the real xterm shape.
- `.github/workflows/ci.yml` keeps the Node verify/bench job and adds an `e2e`
  job with Node 22, Python 3.12, `playwright==1.58.0`, Chromium and
  `ShingWong/sure-web-testing` pinned at
  `d18a3de18528f43271096125b33d0108c0d5008a`.
- Version 0.3.0 in the root, core, host-node and CLI manifests, the lockfile
  and `TERM_VERSION`.

Exit criteria for the committed M3 scope: login, 1/2/4 panes, live resize,
copy/paste, print/export, scriptlet approval, updater refusal, reconnect,
logout and no product logic added to generic packages all pass in the real
browser matrix. Scrollback search and a fully keyboard-only management flow
are explicit post-M3 follow-ups; they are not claimed by v0.3.0.

## M4 — Persistent sessions, multi-tab, geometry and agent CLI (v0.4.0) — done

Delivered:

- Tier-1 in-host persistent sessions behind `SessionManager`/`SessionHost`:
  socket drop detaches, explicit kill or the detached idle TTL ends, host
  restart/`apply-update` ends every child.
- Headless `@xterm/headless` screen model, atomic snapshot barrier, strict
  socket ownership and rolling 2000-line buffer/screen-recall routes.
- Geometry negotiation, fixed/adaptive/font-scale policy and the non-resizable
  `script` fallback.
- Local bearer control channel, `host.lock`/`host.runtime.json`, CLI
  `session`/`vault`/`config` verbs and Windows compatibility.
- Order 3A multi-tab UI: `@shing.wong/sure-ui@0.4.0` tabs, per-tab split trees
  (up to four panes), hidden-tab xterm lifecycle, snapshot reassembly,
  persistence/reconnect reattach, Sessions/Geometry settings and the 3-way
  Kill/Detach/Cancel close prompt.
- `v0.4.0` tag, release assets and installer publication.

Exit criteria: unit/security/docs/cold/package gates pass, the snapshot and
ownership tests are green, the committed browser matrix is 22/22, and the
packaged binary still starts under 350 ms.

## M5 — Federation and SSH host-key UX (v0.5.0)

Planned:

- Brain federation through `BrainPort` and sibling queries.
- Explicit SSH host-key trust UX, agent/ProxyJump and the remaining SSH
  connection-management polish.
- Extend the browser matrix only where federation/SSH add real surfaces.
- Packaging follows the Sure helper pattern; no new runtime dependency is
  implied by federation.

## Android track (post-M4)

The standalone Android APK is a post-M4 track delivered through
`sure-android-helper`, the generic Android host runtime. It is not part of M5
and it is not shipped by `v0.4.1`.

- The product-local native plugin stays in this repository
  (`packages/host-android-plugin`); `sure-android-helper` stays generic and
  carries no terminal or session logic.
- SSH2 is pure-JVM first, measured by a dedicated Android pre-flight spike,
  with mandatory known-hosts / TOFU host-key verification and no security
  regression against the desktop client.
- A local on-device PTY is optional and only after a dedicated spike. If the
  Android platform blocks it, the APK ships honestly as SSH-only; a local
  shell is never faked.
- Offline PWA support remains deferred to `1.0` and is not part of this track.

## Re-scope rules

- M0/M1 must never depend on M2–M4 to pass a gate.
- A later milestone may add ABI exports. Changing an existing export, frame
  header or return-code meaning requires ABI v2 and a migration note.
- Skeletons may grow into implementations, but an interface is not a claim:
  README and session state must say which milestone is real.

### Bugfix 2026-12-01

The M3b-1 browser smoke exposed two defects: closed paste dialogs were visible
in flow because sure-ui's `.sure-dialog` overrides native `dialog` display, and
the relay accumulated a `send` closure per client message, duplicating PTY
output. Both were fixed in `fix/m3b1-dialog-input` and are merged into the
M3b-2 branch, with the regression test and the closed-dialog CSS rule intact.

### Connection management and mouse fix 2026-12-02 (v0.3.1)

The v0.3.0 console exposed host CRUD but no way to open a host connection, and
middle-click could paste the same PRIMARY text twice on Linux.

Delivered:

- GUI Connections section: saved hosts with `Connect`/`Credential`/`Remove`,
  an Active connections table from `GET /api/panes` with `Focus`/`Disconnect`,
  and `New local pane`. Connecting reuses an unallocated pane, adds one up to
  four, or replaces the focused pane; the pane header carries the profile name.
  The vault-unlock check routes to Keys & Vault before an SSH attempt.
- `GET /api/panes` and the create response expose nullable `hostId`/`hostName`
  for SSH panes; the host still owns the PTY/SSH session.
- CLI `host connect <id|name>` pipes an interactive PTY/SSH session through
  the current terminal with SIGWINCH resize, and `host test <id|name>` connects
  once and closes. SSH credentials come from the vault; the passphrase is read
  from `SURE_TERM_VAULT_PASSPHRASE`, never argv. `--agent host.connect` is
  refused as interactive.
- Mouse: middle-click now consumes the native Linux `paste` event and routes
  the PRIMARY payload through the normal multi-line confirmation path exactly
  once. The addon reports DEC mouse-tracking modes, shows a `mouse` badge and
  tells the user to hold Shift and drag; the public xterm CSI params array is
  handled correctly. See ADR-032/ADR-033.

Still M4: explicit SSH host-key trust, agent/ProxyJump, persisted sessions and
a connection manager for a running `serve` process from the CLI. The pane table
and host keys stay in host memory.

### Code-review remediation 2026-12-02

The independent v0.3.1 review is closed for the product tree. P0: the CSRF/Host
gate, child-env secret stripping, pane-id/chunk/error crash paths, OSC 52
staging and single decode, generated-form state/secret handling and the E2E
`_poll` false pass. P1/P2: SEA `ssh2` bundling and port, persistent host keys
and session revocation, script-shell quoting, async scrypt/rate limiting,
core/CoreBridge hardening, CLI stdin/argv secrets and raw-mode cleanup, UI
allocation/stale/middle-click/mouse-mode fixes, updater single-flight, HTML
export CSP/sandbox, keybinding and CSS/a11y corrections, and CI docs currency.

Evidence: 169 unit tests, 15/15 real browser E2E, package/SEA with bundled
`ssh2`, structural + private history scans. Remaining follow-ups are the
`ui/src/main.ts` module split (WO-21) and the additional WO-23 E2E cases.
WO-22 is fixed on upstream branches: sure-factor
`fix/client-form-value-style` (`5725a8b`, property value/select/textarea/style
objects) and sure-wasm-helper `fix/packager-default-port` (`e5112b4`,
configurable `defaultUiPort`); they are not published, so the product keeps its
local post-sync and explicit `--port` mitigation.

### Verification regressions 2026-12-02 (v0.3.3)

The independent verification of v0.3.2 found five newly introduced regressions;
all are closed in v0.3.3:

- CI docs currency now checks out full history (`fetch-depth: 0`) and treats an
  all-zero `github.event.before` as "use the default branch".
- `parseExitCode` accumulates in `i64`, so `-21474836480` is rejected instead of
  wrapping to a successful `0`.
- `--agent null` (and other non-object JSON) is `E_CLI_AGENT`, not a TypeError.
- `addPane` releases its reserved pane id when `CoreBridge.open` fails.
- the host package depends on core `^0.3.3` (not `^0.3.1`).

Also hardened: permanent no-op `stdin`/SSH client error listeners, host-key
first-use recheck, `u64` core bounds, header-after-copy frame encoding, buffer
OOB error stickiness, CoreBridge scratch re-anchor and full `at_*` export
validation, sanitized updater errors on every path, malformed key/approval ids
as 400s, `X_OK`+`isFile` executable checks, print doctype/footer/empty-window
text, proxy-free E2E health checks, and dead-import cleanup from WO-21.

### Verification follow-ups 2026-12-02 (v0.3.4)

- **Host-key first use is atomic.** `HostKeyStore.setIfAbsent` uses
  `INSERT OR IGNORE`; a concurrent first-use connection can no longer overwrite
  the winner and read back its own key.
- **Empty print windows use the computed total.** A missing `total` on an empty
  `lines: []` input renders "(the buffer is empty)" rather than the
  end-of-window message.
- **Exit-code ceiling is enforced per digit.** A 20-digit value cannot wrap the
  `i64` accumulator back into range; `memoryBytes()` widens before multiplying.

### Upstream consumption and gate isolation 2026-12-02 (v0.3.5)

- `@shing.wong/sure-factor@0.6.4` is now installed: generated forms set control
  values as properties, apply style objects and keep secrets out of value
  attributes. The local `syncRenderedForm` workaround was replaced by a small
  secret-class decorator.
- `@shing.wong/sure-wasm-helper` stays at `0.1.3`: 0.1.4 is staged in npm and
  not yet live; the product already passes `--port 8798` explicitly.
- `npm test` runs with `--test-concurrency=1` so the standalone cold-start test
  no longer competes with the parallel unit matrix. The 350 ms budget is
  unchanged; on a loaded host `bench:cold` can still need a rerun.

### Helper 0.1.4 consumption 2026-12-02 (v0.3.6)

`@shing.wong/sure-wasm-helper@0.1.4` is live on npm and now installed. It adds
the configurable `defaultUiPort`; the product still passes `--port 8798`
explicitly in `sure-pack.json`. No code path changed beyond the dependency and
version bump.


### Terminal-first themes 2026-12-02 (v0.3.7)

The theme selector now starts with **CRT** (default), **Amber**, **Green** and
**White**, then the existing sure-ui palettes. The four terminal choices reuse
`positronic.css` and set `.sure-console[data-phosphor]` to `theme`/`amber`/
`green`/`white` with `data-scanlines="true"`; the xterm theme reads the
`--console-*` tokens so panes and chrome repaint together. Selecting a base
palette clears the phosphor override and scanlines.


### Independent terminal appearance 2026-12-02 (v0.3.8)

Settings now has a **Terminal** section generated from a synthetic
`terminal_settings` schema (phosphor enum + scanlines on/off), not hand-written
controls. It drives the console's `data-phosphor`/`data-scanlines` attributes
independently of the theme preset and persists both in `localStorage`; selecting
a preset resets them to that preset's defaults. CRT remains the fresh default.

### Print rule cleanup 2026-12-03 (v0.3.9)

Screen/Buffer print no longer draws a table border under every terminal line,
the synthetic `OUTPUT` table header, or the header/footer rules. Terminal text
now prints as a clean block under the metadata line; the same print CSS change
applies to both the UI Print Screen path and the host buffer-export path.

### Default update channel 2026-12-03 (v0.3.10)

Updates now default to the GitHub latest-release manifest
(`releases/latest/download/latest.json`). An explicit empty
`SURE_TERM_UPDATE_URL` disables updates; a non-empty value overrides the
channel. `doctor` reports the effective URL, and the release workflow publishes
`latest.json` plus the Linux x64 binary so the default resolves.
`scripts/release-manifest.mjs` derives the build stamp from the packaged binary
and writes a tag-specific asset URL.

### Windows packaged PTY 2026-12-03 (v0.3.11)

The SEA package now embeds node-pty's runtime JS and the current platform's
native prebuilds. `scripts/package.mjs` adds them as `node-pty/...` assets; the
launcher extracts them under `SURE_TERM_UI_DIR`, and `loadNodePty` loads that
copy before the bare specifier. `doctor` uses the same loader, and
`npm run smoke:package` asserts a packaged binary reports `pty: node-pty`. The
release workflow now builds Linux x64 and Windows x64 in parallel, merges their
manifest fragments into `latest.json`, and publishes both assets.

### Mobile-safe console 2026-12-03 (v0.3.12)

`sure-ui@0.3.10` adds a separate `@media (max-width: 960px)` block to the opt-in
console layer: the toolbar and `.sure-console__actions` wrap, `.sure-menu`
wraps with them, and console dialogs get a `100dvh` height cap. The 640 px pane
collapse stays a separate block; the shared `mobileLayer` stays byte-frozen.
The terminal gates its unlayered `.sure-console__actions` desktop flex to
`min-width: 961px`, anchors `.sure-menu__popover` at `top: 100%`, and adds
720 px theme/settings rules so the unlayered `.sure-settings` cap is the one
that applies. The E2E matrix now creates fresh authenticated contexts at
390×844, 412×783 and 900×900 and asserts visual-viewport bounds, popover
anchoring, Settings containment/close, and `echo MOBILE_OK`.

### Short-viewport settings fix 2026-12-03 (v0.3.13)

A post-release review found the v0.3.12 `.sure-settings*` mobile rules were
declared before the later unlayered base rules with the same selectors, so
`min-height: 0` and the height/padding caps lost on source order. The block now
follows the base and a new `@media (max-height: 40rem)` rule covers landscape
phones and short windows. The E2E matrix adds 844×390 and 412×340 and asserts
the computed layout minimum, body containment and Close. This release also
uses `@media (width > 960px)` for the action-strip gate, `100dvh` for native
dialogs, and updates the dependency-floor table to the versions the workspace
actually pins. Released 2026-12-03 as `v0.3.13`; the first Release run hit the
known intermittent Linux test-startup hang and succeeded after rerunning the
failed job. A verification review then found the new E2E containment check
measured after the dialog was hidden (zero-height boxes); it now measures
while open, asserts positive heights, and the source-order unit test checks
every `min-height: 0` occurrence. Docs head at the release record: `13e74a3`.

### One-command installers 2026-12-04 (v0.3.14)

`@shing.wong/sure-wasm-helper@0.2.0` adds `./installer` and `./manifest`.
`scripts/release-manifest.mjs` and `scripts/merge-release-manifests.mjs` are now
thin delegates; `scripts/generate-installers.mjs` renders `dist/install.sh` and
`dist/install.ps1` for `ShingWong/sure-agent-term`. The release `publish` job
installs `npm ci`, renders the installers, runs `scripts/smoke-installers.mjs`
(loopback manifest, then the installed binary's `--version`) and uploads
`install.sh`, `install.ps1`, both payloads and `latest.json`. README documents
`curl | sh` and `irm | iex`, plus the inspect-first and `--version` /
`--uninstall` forms. Supported assets remain `linux-x64` and `win32-x64`;
macOS is not built.

Released 2026-12-04 as `v0.3.14` (Release **47427796145**). The publish job
generated both installers, loopback-installed the Linux payload and verified
`0.3.14 (build 06bf7ffb8ecfd855)` before upload; live `curl | sh` repeats that
check. macOS remains deferred.

### Single-port relay by default 2026-12-04 (v0.3.15)

`serve --ui` now runs the HTTP API/UI and the WebSocket relay on one listener
(`--port`, 8798 by default) through the helper's existing `relayPort: false`
mode. `--relay-port <n>` remains the explicit dual-port opt-in, and
`--port N --relay-port N` is rejected as `E_CLI_USAGE` (the host also throws
`E_HOST_BIND`). The UI's `relayWebSocketUrl` compares the relay and UI ports,
copies `location.host` in single-port mode (clearing the port first so `:8798`
never sticks on a proxy's `:443`) and keeps the relay port in dual-port mode.

Host and Origin checks are now shared and strict: normalized
`SURE_TERM_ALLOWED_ORIGINS` entries seed the Host and Origin lists, configured
origins add their explicit `:443`/`:80` Host variants, and WebSocket upgrades
are accepted only on `/` with an allow-listed Host and Origin. Same-port
tunnels (`ssh -L 8798`, `adb reverse tcp:8798 tcp:8798`) need no configuration;
`ssh -L 9000:127.0.0.1:8798` needs
`SURE_TERM_ALLOWED_ORIGINS=http://127.0.0.1:9000`; HTTPS reverse proxies always
need `SURE_TERM_ALLOWED_ORIGINS=https://<host>` even when they rewrite `Host`.
Dual-port behind a public proxy remains out of scope, and the session cookie
stays non-`Secure` because `X-Forwarded-Proto` is deliberately untrusted.

The host/CLI/UI suites, cold bench, SEA smoke and E2E runner all default to
single-port. The new tests cover the missing/foreign Host and non-`/` upgrade
paths, the reverse-proxy and forwarded-port flows, explicit dual-port mode and
the CLI collision error. The test script now passes
`--test-timeout=120000 --test-force-exit` so the intermittent Linux teardown
hang fails fast instead of consuming a release build's whole timeout.

Released 2026-12-05 as `v0.3.15` (Release **47463336913**). The publish job
loopback-installed the Linux payload and the live `curl | sh` installed
`0.3.15 (build ea5d8a1f0bbf9de0)`; a live run reported the UI and relay on the
same port. The first Release attempt timed out in the known intermittent Linux
test-teardown hang, so the test script now uses
`--test-timeout=120000 --test-force-exit` and the tag was moved to the hardened
commit (`cfd54aa`). The docs gate now also fails on stale status-banner
versions.

### Multi-tab workspace and persistent sessions 2026-12-05 (v0.4.0)

Order 2 landed the tier-1 backend without tagging: persistent `SessionManager`
records, the headless emulator and snapshot barrier, socket ownership, rolling
2000-line buffers, geometry/font policy, approvals on detached sessions, the
bearer control channel, CLI `session`/`vault`/`config` verbs, `host.lock` and
the Windows ConPTY gate. Order 3A adds the release surface:

- `@shing.wong/sure-ui@0.4.0` tabs plus a product-owned split tree
  (`ui/src/splits.ts`), font-scale math (`ui/src/geometry.ts`), snapshot
  assembler (`ui/src/protocol.ts`) and the session client.
- Per-tab splits (up to four panes), hidden-tab xterm lifecycle, tab
  persistence (`sure-agent-term.tabs.v1`), reconnect/reattach, Sessions and
  Geometry settings and the 3-way Kill/Detach/Cancel close prompt.
- `POST /api/hosts` now validates and stores an optional geometry profile;
  `POST /api/sessions` inherits it.
- The browser matrix is 22/22 across desktop and five mobile viewports,
  including hidden-tab refit, split focus, geometry lock, fit-floor,
  alternate-screen clear, reload reattach, stale-tab restart and the updater's
  live-session warning.

Released 2026-12-05 as `v0.4.0` (tag `d62a341`, Release **47560183871**,
CI **47560183821**, Security gate **47560185079**). The Release published
`sure-agent-term-linux-x64`, `sure-agent-term-win32-x64.exe`, `install.sh`,
`install.ps1` and `latest.json`; the live installer reported
`0.4.0 (build 24756cb0414093f8)` and the UI and relay share one port. The
first tag run's Linux job hit the known intermittent `cli.test.mjs` teardown
timeout; the failed job was rerun and the release completed with no source
change. The tag was moved once to include the security-scan docs fix for a
path-shaped keybinding row.

### Closed-tab pane leak and Detach→Attach fix 2026-12-05 (v0.4.1)

Independent post-release review found that `requestCloseTab` called
`tabStore.close(tabId)` before `disposeTab(tabId)`. `disposeTab` then read the
already-deleted record and skipped every `sessionClient.disposePane(pane)`,
leaking the xterm/terminal/addon/pane maps and leaving a zombie pane that made
**Settings → Sessions → Attach** focus a non-existent tab instead of
reattaching. `v0.4.1` captures the closing record before the store mutation
(and falls back to the rendered tree), disposes the orphan pane before a fresh
attach, closes Settings after attach, and uses `parseHostSettings` for the
detach-cap pre-flight. A rebind now also resets the client's per-pane write
sequencer to the host fence, so a recycled pane id cannot drop the first
keystrokes of a reattached session. Three browser assertions were added:
same-session Detach→Attach without reload, host-defaults Save round-trip, and
the alternate-screen ANSI 409 (on the authoritative
`/api/sessions/:id/screen?view=screen&ansi=1` route; the patch order named
`/api/buffer`, which does not carry `view`/`ansi`).

Released 2026-12-05 as `v0.4.1` (tag `9e0fea6`, Release **47570663844**,
CI **47570663876**, Security gate **47570664704**). The Release published
`sure-agent-term-linux-x64` (127,470,784 B, build `df1df482a09a24d8`),
`sure-agent-term-win32-x64.exe`, `install.sh`, `install.ps1` and
`latest.json`; the live installer reported `0.4.1 (build df1df482a09a24d8)`.
The e2e job is 24/24; the host-defaults check was made deterministic by
coalescing terminal renders and skipping a reload on the already-active
settings tab. The tag was moved to include the write-sequencer and render-race
fixes after the first CI run failed the new assertions.
