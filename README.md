# sure-agent-term

A headless WASM terminal core, Node.js host, CLI and browser console UI built as
part of Project Sure. The terminal core is deterministic, zero-I/O
AssemblyScript; the host owns every side effect.

**Status: M0–M4 delivered (version 0.4.1).** Real Positronic federation and
explicit SSH host-key trust UX are planned for M5 (`v0.5.0`); a standalone
Android APK is planned for the post-M4 Android track delivered through
`sure-android-helper`, while offline PWA support remains deferred to `1.0`.

## Highlights

- **Multi-tab CRT console (`ui/`)** — built on `@shing.wong/sure-ui@0.4.0` and
  xterm 6 with per-tab split trees (up to 4 panes/tab), seven themes (CRT,
  Amber, Green, White, Nord, Positronic and more), dual-buffer clipboard
  (PRIMARY/CLIPBOARD, OSC 52, single-write middle-click, multi-line paste
  confirmation) and mobile overflow sheet (`390px` viewports).
- **Persistent sessions & geometry control** — in-host `SessionManager` backed
  by `@xterm/headless` + `@xterm/addon-serialize` keeps PTY/SSH sessions alive
  across disconnects and browser reloads with chunked snapshot reattach,
  3-way **Detach / Kill / Cancel** tab closing, adaptive or fixed geometry
  (including `fit-floor` font scaling) and saved per-host geometry profiles.
- **Agent-friendly CLI** — control a running host over a loopback bearer
  channel (`session list/create/screen/send/wait/detach/kill`,
  `vault unlock/lock`, `config list/get/set`), plus `doctor`, `host`, `group`,
  `key`, `scriptlet`, `buffer`, and the `--agent` JSON envelope.
- **Single-file binary & self-updater** — packaged with `sure-pack` (embedded
  core WASM, `ui/dist`, and platform `node-pty` prebuilds), serving the UI and
  WebSocket relay on one loopback port (`127.0.0.1:8798` by default) with
  SHA-256 verified updates via `/__update`.

## Install

Linux (`x64`):

```sh
curl -fsSL https://github.com/ShingWong/sure-agent-term/releases/latest/download/install.sh | sh
```

Windows PowerShell (`x64`):

```powershell
irm https://github.com/ShingWong/sure-agent-term/releases/latest/download/install.ps1 | iex
```

Both installers verify the release SHA-256 and declared byte size before
replacing anything, install to `~/.local/bin` (Windows:
`%LOCALAPPDATA%\sure-agent-term\bin`), and print a `PATH` hint without modifying
shell dotfiles. To inspect first:

```sh
curl -fsSLO https://github.com/ShingWong/sure-agent-term/releases/latest/download/install.sh
less install.sh
sh install.sh
```

Pin a version or uninstall:

- Linux: `sh install.sh --version v0.4.1` or `sh install.sh --uninstall`
- Windows: `.\install.ps1 -Version v0.4.1` or `.\install.ps1 -Uninstall`

Supported release binaries are `linux-x64` and `win32-x64`; macOS is not built
in this milestone.

### Using from Android or mobile browsers

There is no Android APK in `v0.4.1`; the standalone APK is planned for the
post-M4 Android track delivered through `sure-android-helper`. Offline PWA
support remains deferred to `1.0`. Until that APK ships, the tunnel is the
interim path: because the console is served over HTTP/WebSocket by the loopback
host, mobile browsers can connect over a same-port tunnel:

1. Start the host on your computer: `sure-agent-term serve --ui` (listens on
   `http://127.0.0.1:8798/` by default).
2. **USB (Android):** enable USB debugging and run
   `adb reverse tcp:8798 tcp:8798`, then open `http://127.0.0.1:8798/` in
   Chrome.
3. **SSH or Tailscale:** forward the same port
   (`ssh -L 8798:127.0.0.1:8798 user@host`) and open `http://127.0.0.1:8798/`.
   If you map to a different local port (such as `-L 9000:127.0.0.1:8798`), set
   `SURE_TERM_ALLOWED_ORIGINS=http://127.0.0.1:9000` on the host.
4. Sign in with your local admin account.

The host refuses non-loopback binds by default. Do not expose it directly on a
LAN interface; use a tunnel or an allow-listed reverse proxy.

## Quick start

### Run from the installed binary

```bash
sure-agent-term doctor
sure-agent-term serve --ui                  # serves UI + relay on 127.0.0.1:8798
```

Manage hosts, persistent sessions and host settings from another shell:

```bash
sure-agent-term host add local --kind local
sure-agent-term host test local
sure-agent-term host connect local

sure-agent-term session list
sure-agent-term session create --title build
sure-agent-term session send <id> --text "echo hello" --enter
sure-agent-term session wait <id> --match "hello" --timeout 5000
sure-agent-term session screen <id> --view screen
sure-agent-term config list
sure-agent-term --agent '{"command":"doctor"}'
```

### Build and run from source (Node.js >= 22)

```bash
npm install
npm run build          # builds core, host-node, cli and ui/dist
npm test               # runs core, host-node, cli (incl. SEA smoke) and ui tests
npm run verify:docs    # checks doc links and version banners
npm run package        # builds dist/sure-agent-term
npm run bench:cold     # cold-start gate (median <= 350 ms)
```

Run the source CLI with `node packages/cli/dist/index.js <verb>` (for example,
`node packages/cli/dist/index.js serve --ui`).

## Architecture & Packages

| Package | Role |
| --- | --- |
| `@shing.wong/sure-agent-term-core` | Zero-I/O AssemblyScript core (`sure_*` ABI v1): frame codec, OSC 133/52 parser, bounded output buffer, scriptlet FSM |
| `@shing.wong/sure-agent-term-host-node` | Node host: `SessionManager` (persistent sessions, `@xterm/headless` + `@xterm/addon-serialize` screen model, snapshot barrier, geometry policy), `TermStore` (SQLite), encrypted `Vault`, `TermAuth`, `WriteFence`, PTY/SSH ports, `FakeBrain`, `CoreBridge`, `ApprovalStore`, `startHostServer`, control channel (`host.lock`/`host.runtime.json`) and `/__update` boundary |
| `@shing.wong/sure-agent-term-cli` | CLI & `--agent` JSON envelope: `serve`, `doctor`, `session`, `vault`, `config`, `host`, `group`, `key`, `scriptlet`, `buffer`, `apply-update` |

### Browser UI (`ui/`)

`npm run build:ui` compiles `ui/src/` with esbuild, generates build-time CRUD
forms and tables into `ui/src/generated/` (gitignored), and emits
`ui/dist/{index.html,app.js,app.css}` plus seven theme stylesheets from
`@shing.wong/sure-ui@0.4.0`'s `compose({ theme, console: true, tabs: true })`.

- Each pane runs an xterm 6 instance with `@xterm/addon-fit` and the local
  `SureAgentAddon` (OSC 133/52 forwarding and DEC mouse-mode detection).
- The shell authenticates via `/api/auth/login`, reads `/api/config`, opens one
  binary WebSocket relay on the same port, and manages persistent sessions via
  `/api/sessions` (with chunked snapshot restore on attach and browser reload).
- One Settings drawer covers **Theme**, **Terminal** (appearance, live pane
  geometry/font scaling, host defaults), **Sessions** (attach/kill live and
  detached sessions), **Clipboard**, **Scriptlets** (with single-write approval
  modals), **Connections** (Hosts/Groups with optional saved geometry),
  **Keys** (write-only masked vault entries) and **Updates**.

## Packaging, updates and releases

- **Single-file binary (`npm run package`):** `sure-pack.json` defines the entry
  (`packages/cli/src/index.ts`), embedded core WASM, `ui/dist`, and output
  (`dist/sure-agent-term`). `scripts/package.mjs` embeds `node-pty`'s runtime
  JS and platform native prebuilds as SEA assets; on launch, `loadNodePty`
  extracts and loads them so packaged Linux and Windows builds have native
  PTY/ConPTY support (falling back to POSIX `script` or `E_PTY_UNAVAILABLE` if
  unavailable).
- **Cold-start budget (`npm run bench:cold`):** Packages the binary and runs it
  five times with `--no-open --port 0`, requiring a first response over 1 KiB
  and a median `<= 350 ms`.
- **Self-update channel:** Defaults to GitHub's latest release manifest
  (`releases/latest/download/latest.json`). Override with
  `SURE_TERM_UPDATE_URL` or set it empty to disable updates. The host exposes
  authenticated `GET /__update`, `POST /__update/download`, and
  `POST /__update/apply` (source checkouts running under `node` refuse `apply`
  with `E_UPDATE_SOURCE_CHECKOUT`).
- **Cutting a release:** Push a `v*` tag. `.github/workflows/release.yml` runs
  the Linux gates, builds `linux-x64` and `win32-x64`, generates per-binary
  manifests from `--version`, merges them into `latest.json`, builds
  `install.sh` and `install.ps1`, and attaches all five assets to the GitHub
  release. Helper scripts: `npm run release:manifest`, `npm run release:merge`,
  `npm run release:installers`, and `npm run release:smoke-installers`.

## Verification gates

| Gate | What it checks |
| --- | --- |
| `npm run verify` | Builds all workspaces + `ui/dist`, runs `npm test`, and runs `npm run verify:docs` |
| `npm test` | `node --test` across `core`, `host-node`, `cli` (including real SEA package + isolated smoke), and `ui` (run `npm run build` first) |
| `npm run verify:docs` | Orphan doc links, version-banner parity (`README.md` & `docs/plan-agent-term.md`), and `--base <ref>` doc currency |
| `npm run bench:cold` | Packages and verifies cold-start median `<= 350 ms` |
| `python3 e2e/run_tests.py` | Committed Playwright matrix against the real host (desktop + 5 mobile viewports). See [`e2e/README.md`](e2e/README.md) |
| `.github/workflows/ci.yml` | Runs three jobs: Linux `verify` + cold bench, `windows` ConPTY/lock compatibility, and Playwright `e2e` |
| `.github/workflows/ci-gate.yml` | Pinned reusable structural and full-history security gate (`SURE_SECURITY_TOKEN` supplies private rules; public rules run without it) |

There is intentionally **no** local `security:scan` npm script or vendored AGPL
scanner. Run the external gate as documented in
[`docs/design.md`](docs/design.md#security-and-supply-chain), or rely on the
pinned CI workflow.

## Documentation

Start at [`docs/index.md`](docs/index.md). Key contract documents:

- [`docs/design.md`](docs/design.md) — Architecture Decision Records
  (`ADR-001`…`ADR-036`), covering the zero-I/O core, store/vault/auth/PTY/SSH,
  HTTP/WebSocket relay, CLI/SEA/updates, browser console, persistent sessions
  (`ADR-035`) and multi-tab splits & geometry (`ADR-036`)
- [`docs/abi.md`](docs/abi.md) — `sure_*` WASM ABI v1 exports and binary frame format
- [`docs/errors.md`](docs/errors.md) — Every stable `E_*` error code, HTTP status and recovery
- [`docs/keybindings.md`](docs/keybindings.md) — Console, tab, split and clipboard keybindings
- [`docs/plan-agent-term.md`](docs/plan-agent-term.md) — Delivery record (M0–M4) and M5 roadmap
- [`docs/phase0-spike.md`](docs/phase0-spike.md) — Headless emulator spike measurements and GO decision
- [`e2e/README.md`](e2e/README.md) and [`ui/README.md`](ui/README.md) — Browser matrix and UI build notes

## Licence

MIT. See [`LICENSE`](LICENSE).
