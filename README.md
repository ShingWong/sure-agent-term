# sure-agent-term

A headless WASM terminal core, Node host, CLI and CRT console UI, built as part
of Project Sure. The terminal core is deterministic, zero-I/O AssemblyScript;
the host owns every side effect.

**Status: M0 + M1 + M2 + M3 + M4 (version 0.4.1).**
The repository foundation, gates, docs, the zero-I/O core with A1 tests, the
host-side security/port foundation (SQLite store, encrypted vault, local auth,
write fencing, PTY, SSH and a deterministic fake brain), the loopback host
server (HTTP API, cookie/Origin auth, core bridge, binary WebSocket relay), the
full CLI, the `/__update` boundary and the single-file SEA package are
implemented and tested. M3a adds the browser shell: local-admin login,
authenticated `GET /api/config`, one relay socket, 1/2/4 xterm panes, FIT
resize, OSC 133/52 forwarding, terminal-first CRT/phosphor themes and bounded reconnect. M3b-1 adds the
live-pane buffer API, dual-buffer clipboard (PRIMARY/CLIPBOARD, OSC 52, smart
Ctrl+C, middle-click, multi-line confirmation), toolbar Copy/Clear/Export/Print,
sure-document printable HTML and status routing. M3b-2 adds the settings drawer
and CRUD forms, the real scriptlet approval API/UI and the updater panel. M3c
adds the committed Playwright matrix in `e2e/` and the 0.3.0 release candidate:
login, panes, clipboard, print/export, approvals, updates, reconnect and
shutdown against the real host. v0.3.1 adds the GUI Connections panel
(Connect/Disconnect, active panes, credentials), `host connect`/`host test`,
a host-key `mouse` badge and the single-write middle-click fix. v0.3.2 closes
the independent security/correctness review (CSRF/Host, child env, crash paths,
OSC 52, forms, SEA/SSH, sessions, vault, core and CLI hardening). v0.4.0 adds
the multi-tab workspace built on `@shing.wong/sure-ui@0.4.0`, persistent
detached sessions with snapshot reattach, per-tab splits (up to four panes),
live and saved-host geometry/font scaling, the Sessions settings panel and the
3-way Kill/Detach/Cancel close prompt. v0.4.1 fixes a closed-tab pane leak that
broke Detach -> Settings -> Sessions -> Attach, and adds the regression
assertions for that flow, host-defaults Save and the alternate-screen ANSI
409. Real federation and the explicit SSH host-key trust UX are M5.

## Install

Linux:

```sh
curl -fsSL https://github.com/ShingWong/sure-agent-term/releases/latest/download/install.sh | sh
```

Windows PowerShell:

```powershell
irm https://github.com/ShingWong/sure-agent-term/releases/latest/download/install.ps1 | iex
```

Both scripts verify the release SHA-256 (and declared size) before replacing
anything, install to `~/.local/bin` (Windows: `%LOCALAPPDATA%\sure-agent-term\bin`),
and print a `PATH` hint instead of editing shell dotfiles. To inspect first:

```sh
curl -fsSLO https://github.com/ShingWong/sure-agent-term/releases/latest/download/install.sh
less install.sh
sh install.sh
```

Flags: `sh install.sh --version v0.4.1` (or `--uninstall`); on Windows save
`install.ps1` and run `.\install.ps1 -Version v0.4.1` / `-Uninstall`.
Supported assets are `linux-x64` and `win32-x64`; macOS is not built in this
milestone.

### Android and mobile browsers

There is no Android APK or PWA in v0.4.1; both are deferred to `1.0`. The
console is a browser UI served by the host, so Android Chrome can use the same
loopback-only host:

1. Start the host on the computer (`sure-agent-term serve --ui`). It prints the
   UI URL, normally `http://127.0.0.1:8798/`.
2. **USB:** enable Developer options and USB debugging, connect the phone, then
   run `adb reverse tcp:8798 tcp:8798`. Open `http://127.0.0.1:8798/` in
   Chrome. Same-port tunnels need no extra configuration.
3. **SSH or Tailscale:** forward the same port, for example
   `ssh -L 8798:127.0.0.1:8798 user@host`, then open
   `http://127.0.0.1:8798/`. A different local port (for example
   `-L 9000:127.0.0.1:8798`) requires
   `SURE_TERM_ALLOWED_ORIGINS=http://127.0.0.1:9000` on the host.
4. Sign in with the local admin account. "Add to Home screen" is only a browser
   shortcut; it is not an offline PWA.

The host intentionally refuses non-loopback binds. Do not expose it directly on
a LAN interface; use a same-port tunnel or an allow-listed reverse proxy.

## Packages

| Package | Status | Purpose |
| --- | --- | --- |
| `@shing.wong/sure-agent-term-core` | M1 | AssemblyScript core: frame codec, OSC 133/52, bounded output buffer, scriptlet FSM, `sure_*` ABI v1 |
| `@shing.wong/sure-agent-term-host-node` | M2 | `TermStore`, `Vault`, `TermAuth`, `WriteFence`, `createPtyPort`, `createSshPort`, `FakeBrain`, `CoreBridge`, `ApprovalStore`, `startHostServer` and the self-update boundary |
| `@shing.wong/sure-agent-term-cli` | M2 | `serve`, `doctor`, hosts/groups, vault keys, scriptlets, the bounded buffer, the `--agent` JSON envelope and `apply-update` |

`ui/` is the M3a/M3b browser shell. `ui/index.html` is the source template;
the build writes `ui/dist/index.html`, `ui/dist/app.js`, `ui/dist/app.css` and
seven theme stylesheets from Sure UI's `compose({ theme, console: true })`. Each
pane is a real xterm 6 instance with the FIT addon and the local
`SureAgentAddon` (OSC 133/52 forwarding). The shell logs in against
`/api/auth/login`, fetches `/api/config`, opens the binary relay and creates
local panes through `POST /api/panes`. M3b-1 wires the live buffer, dual-buffer
clipboard, exports and print. M3b-2 adds one settings drawer (Theme, Clipboard,
Scriptlets/approvals, Hosts/Groups, Keys/Vault, Updates), generated
`sure-form__*`/`sure-table__*` CRUD panels, the scriptlet approve/deny modal and
the updater panel. The CRUD forms and tables are generated at build time by
`generateClientComponent` from a small synthetic schema; `ui/src/generated` is
produced by `npm run build:ui` and is not committed. Key values are write-only
and masked; the vault passphrase stays in the form input and is cleared.

`dist/sure-agent-term` is the packaged single-file CLI (`npm run package`). It
embeds the core and `ui/dist`, serves the shell and the relay, and carries the
same verbs as the source CLI.

## Quick start

```bash
npm install
npm run build          # includes npm run build:ui -> ui/dist
npm test
npm run verify:docs
npm run package
npm run bench:cold
```

Then:

```bash
node packages/cli/dist/index.js doctor
node packages/cli/dist/index.js serve --ui --port 8788
node packages/cli/dist/index.js host add local --kind local
node packages/cli/dist/index.js host test local
node packages/cli/dist/index.js host connect local
node packages/cli/dist/index.js --agent '{"command":"doctor"}'
```

The cold-start gate packages the real CLI with `sure-pack`, runs it five times
with `--no-open --port 0`, requires a first response body over 1 KiB and a
median at or below 350 ms. The budget is never adjusted silently.

## Packaging and updates

`sure-pack.json` fixes the app name, entry (`packages/cli/src/index.ts`), UI
directory (`ui/dist`), core wasm, output path and environment names. `node-pty` stays external to the esbuild bundle, but `scripts/package.mjs`
embeds its runtime JS and this platform's native prebuilds as SEA assets. The
launcher extracts them under `SURE_TERM_UI_DIR/node-pty`, and `loadNodePty`
loads that copy first, so a packaged Windows build has a working ConPTY-backed
terminal. A missing addon still falls back to POSIX `script` or reports
`E_PTY_UNAVAILABLE`.

The default update channel is the GitHub latest-release manifest
(`releases/latest/download/latest.json`). `SURE_TERM_UPDATE_URL` overrides it;
an explicitly empty value disables updates. The host exposes authenticated
`GET /__update`, `POST /__update/download` and `POST /__update/apply`. A source
checkout (execPath is `node`) may check and download but `apply` refuses with
`E_UPDATE_SOURCE_CHECKOUT`; only the packaged build returns `restarting`.

## Releasing

Push a `v*` tag. `.github/workflows/release.yml` runs the Linux gates, builds
the Linux x64 and Windows x64 binaries, writes a manifest fragment from each
binary's own `--version` build stamp, merges them into `latest.json`, and
attaches all three to that tag's GitHub release. The default channel reads
`releases/latest/download/latest.json`; the manifest's asset URLs are
tag-specific so a cached manifest cannot point at another release's bytes.
`npm run release:manifest -- --binary <path> --tag <tag>` regenerates one
fragment by hand, and `npm run release:merge` combines fragments.

## Gates

- `npm run verify` — build every workspace in dependency order plus `build:ui`,
  run the core, host, CLI and UI helper suites, check docs.
- `npm test` — `node --test` over `packages/core/test`,
  `packages/host-node/test`, `packages/cli/test` and `ui/test` (run
  `npm run build` first: the host/CLI suites import `dist` and the UI build
  test reads `ui/dist`). The CLI suite includes a real SEA package and a
  standalone smoke from a directory without the checkout.
- `npm run build:ui` — esbuild bundle, HTML copy and seven generated themes in
  `ui/dist` (gitignored; CI builds it).
- `npm run verify:docs` — orphan docs plus `--base <ref>` currency mapping.
- `npm run package` — `sure-pack` produces `dist/sure-agent-term`.
- `npm run bench:cold` — packages and measures the real binary.
- `.github/workflows/ci-gate.yml` — pinned reusable structural and full-history
  security gate. The private filter list is supplied by
  `SURE_SECURITY_TOKEN`; without it, only public rules run.
- `python3 e2e/run_tests.py` — the committed browser matrix. It starts the real
  CLI host with a temporary home and a loopback mock update manifest, drives
  Chromium through `sure-web-testing`'s `BrowserManager` and always stops the
  host, browser and manifest server. See [`e2e/README.md`](e2e/README.md).
- `.github/workflows/ci.yml` — the existing Node 22 verify/bench job plus an
  `e2e` job: Node 22, Python 3.12, Playwright Chromium, a pinned
  `sure-web-testing` commit, `npm ci && npm run build`, then
  `python3 e2e/run_tests.py`.

There is intentionally **no** `security:scan` npm script and no vendored copy
of the AGPL scanner. Run the external gate locally exactly as documented in
[`docs/design.md`](docs/design.md#security-and-supply-chain), or rely on the
pinned CI workflow. A local script that pretended to scan would be worse than
no script.

## Documentation

Start at [`docs/index.md`](docs/index.md). The contract documents are
`docs/abi.md` (exports and frame format), `docs/errors.md` (every `E_*` code),
`docs/keybindings.md` and `docs/plan-agent-term.md` (M0–M4 roadmap). The CLI,
packaging and update decisions are ADR-021…ADR-024 in `docs/design.md`; the
server and relay are ADR-016…ADR-020; the M3a UI build, shell and WebSocket
client are ADR-025…ADR-026; the M3b-1 live buffer, clipboard and print are
ADR-027; the M3b-2 approval API, generated CRUD/settings UI and updater panel
are ADR-028…ADR-030; the M3c browser matrix and release evidence are ADR-031.

## Licence

MIT. See [`LICENSE`](LICENSE).
