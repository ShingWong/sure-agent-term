# Design and decisions

This document records the decisions that shape M0–M3 and constrain M4. It is
part of the contract: changing an interface requires changing this file in the
same commit.

## ADR-001 — Scope is M0–M3 (v0.3.0)

**Decision.** This repository ships the foundation (M0), the zero-I/O core with
A1 tests (M1) and the complete M2 host: security and port foundation (M2a), the
loopback server and binary relay (M2b-1), and the CLI, update boundary and SEA
packaging (M2b-2). M3a adds the browser shell; M3b-1 adds the live buffer,
clipboard and print/export; M3b-2 adds the CRUD and settings drawer, the
scriptlet approval API/UI and the updater UI; M3c adds the committed Playwright
matrix in `e2e/` and ships v0.3.0. Federation and the SSH UX are M4 (v0.4.0).

**Consequences.**

- `packages/host-node` implements `TermStore`, `Vault`, `TermAuth`,
  `WriteFence`, `createPtyPort`, `createSshPort` and `FakeBrain` behind the
  existing port interfaces, plus `CoreBridge`, `startHostServer` and the
  self-update boundary.
- `packages/cli` is the real M2 CLI: `doctor`, `serve --ui`, hosts, groups,
  vault keys, scriptlets, the bounded buffer, the `--agent` envelope and
  `apply-update`.
- `ui/` is the M3a/M3b source shell: login, `GET /api/config`, xterm panes,
  the binary relay client, the live buffer, dual-buffer clipboard,
  print/export, the settings/CRUD drawer, scriptlet approvals and the updater
  panel. `ui/dist` is the built output and `sure-pack.json` embeds it.
- `dist/sure-agent-term` is the single-file SEA build; the cold gate measures
  it instead of the M0 fixture.
- No document, badge or package description claims M4 work.

## ADR-002 — The core is AssemblyScript with raw bindings

**Decision.** `packages/core` is AssemblyScript 0.28.x compiled with `asc` to
`packages/core/dist/core.wasm` using raw bindings.

**Why.** There is no `rustc`/`cargo` in the build environment.
`sure-wasm-helper` already proves the AssemblyScript + `sure_*` ABI pattern.
Raw bindings keep the module small, avoid generated JS glue and make the wasm
import section auditable.

**Rules.**

- The module imports nothing except `env.abort` if the AssemblyScript runtime
  requires it. `scripts/check-imports.mjs` parses the wasm import section and
  fails on anything else.
- The module exports `memory` plus the ABI in [abi.md](abi.md).
- The host owns files, sockets, clocks, randomness and configuration. The core
  only transforms bytes already in linear memory.
- Fixed module-owned buffers hold output, clipboard data and the scrollback.
  The growth strategy is documented in [abi.md](abi.md#memory-and-growth).

## ADR-003 — PTY strategy: optional `node-pty`, `script` fallback

**Decision.** M2a attempts `node-pty` first and falls back to a POSIX `script`
process when the native addon is unavailable or cannot load. Windows without a
working `node-pty` reports `E_PTY_UNAVAILABLE`; there is no silent emulation.

**Consequences.**

- `node-pty` is a dependency but is never required by the core or the A1 tests.
  Its absence is a host capability, not a build failure.
- The packaged SEA embeds node-pty's runtime JS and the platform prebuilds, so a
  packaged Windows build has a working ConPTY-backed addon.
- The Linux fallback runs `script -qefc <quoted-command> /dev/null`. macOS runs
  `script -q /dev/null <command> <args...>`, where the command and arguments
  stay separate argv entries. See ADR-013 for quoting and resize limits.
- PTY output is framed by the host with the 0x00 data frame. The core never
  sees a file descriptor.

## ADR-004 — Brain boundary is a port, not a dependency

**Decision.** The brain is reached through `BrainPort` with
`ingestTurn(turn)` and `querySiblings(query)`. M2a provides a deterministic
in-memory fake; a CLI/network adapter and the real Positronic bridge remain M4.

**Consequences.**

- The core never calls a model, reads an API key or waits on a network.
- A missing brain is a degraded feature (`E_BRAIN_UNAVAILABLE`), not a failed
  terminal.
- Tests use the fake port. Real credentials stay outside the repository.

## ADR-005 — CRT UI reuses Sure packages and xterm

**Decision.** M3 builds on `@xterm/xterm`, `@xterm/addon-fit` and the Sure UI
packages (`sure-ui`, `sure-store`, `sure-factor`, `sure-state`, `sure-gentic`,
`sure-document`). The terminal addon lives in this repository as
`SureAgentAddon`; product logic stays out of the generic packages. M3a uses the
stable `@shing.wong/sure-ui/compose` subpath for build-time theme CSS and the
package index only for `showNotification`; it does not add product logic to
sure-ui.

**Consequences.**

- Panes are xterm instances plus a console layer, not a second terminal
  emulator.
- The CRT visual language is a theme over the shared UI primitives.
- Keyboard behaviour is fixed by [keybindings.md](keybindings.md) before the UI
  exists, so M3 implements a contract instead of inventing one.

## ADR-006 — Security and supply chain

**Decision.** The repository relies on the pinned reusable gate at
`ShingWong/sure-ci-gate/.github/workflows/security-gate.yml` (SHA
`2d4e04655f4891ca44d2da9495a7347aed59fe17`) with `history: true`. The private
filter list comes from `SURE_SECURITY_TOKEN`. The AGPL scanner is **not**
vendored.

**Rules.**

- No secrets, tokens, real email addresses, internal hostnames or personal
  filesystem paths in source, tests, fixtures, docs or commit messages.
- Tests use `tmpdir()` and neutral paths such as `/data`.
- The host binds loopback by default; any other bind is an explicit caller
  decision.
- There is no local `security:scan` npm script. A script that silently skipped
  the private filter would be a fake gate. Run the external scanner from its
  checkout or rely on CI.
- The cold-start fixture is a loopback app with static content; it does not
  accept input or expose a shell.

## ADR-007 — Bounded buffers reject instead of growing forever

**Decision.** The scrollback buffer holds at most 2000 lines and 1 MiB of line
bytes. The 2001st line, or a line beyond the byte budget, is rejected with
`-1` and `at_buf_error() == 1` (`E_BUFFER_LIMIT`). `at_buf_clear()` resets the
error.

**Why.** A terminal can produce output faster than a consumer reads it. Silent
unbounded growth is a denial-of-service. Rejecting is observable and lets M2
apply backpressure.

**Consequence.** This is a bounded ring in the "stop at capacity" sense, not an
overwriting ring. Dropping the oldest line is a possible M2 policy change and
would require a new ABI revision.

## ADR-008 — ABI v1 is additive until the host lands

**Decision.** `sure_abi_version()` returns `1`. M1 implements only the
handshake: version, init, idle effects and an accepting feed. The low-level
`at_*` exports are the testable surface.

**Consequence.** M2 may add effect kinds and feed semantics without changing
the version. Removing or renaming an export, changing the frame header or
changing a return-code meaning requires ABI v2 and a migration note.

## ADR-009 — TermStore uses one SQLite engine and the sure-store dialect

**Decision.** The host has exactly one local database: `sure.db` in
`SURE_TERM_HOME` (`~/.sure-agent-term` by default), opened with
`node:sqlite`'s `DatabaseSync`. The schema follows the SQLite dialect declared
by `@shing.wong/sure-store` `contracts/engines.json`; there is no second
storage engine and no ORM.

**Schema (forward-only, `PRAGMA user_version = 1`).**

| Table | Columns | Notes |
| --- | --- | --- |
| `hosts` | `id`, `name`, `kind`, `address`, `port`, `username`, `created_at` | `id` is `INTEGER PRIMARY KEY AUTOINCREMENT`; `name` is unique. |
| `groups` | `id`, `name`, `created_at` | `name` is unique. |
| `group_hosts` | `group_id`, `host_id` | Composite primary key; both foreign keys cascade on delete. |
| `secrets` | `name`, `ciphertext`, `iv`, `tag`, `created_at` | `name` is the primary key. Values are base64 ciphertext only. |
| `scriptlets` | `id`, `name`, `mode`, `body`, `created_at` | `body` is the stored script text, not a secret. |
| `settings` | `key`, `value` | Small scalar settings, including the vault salt/verifier. |

**Operational rules.**

- The home directory is created `0700`; the database file is set to `0600`
  where the platform exposes POSIX modes.
- `journal_mode = WAL`, `foreign_keys = ON`, `busy_timeout = 5000` and
  `synchronous = NORMAL` are applied on open.
- Every DDL statement is `IF NOT EXISTS`. A database with a newer
  `user_version` is refused with `E_STORE_OPEN`; migrations add tables/columns
  and never drop or rename them in place.
- `TermStore` stores ciphertext only. It never encrypts, decrypts or accepts a
  plaintext secret; that boundary belongs to `Vault`.

## ADR-010 — Vault: scrypt + AES-256-GCM, key only in memory

**Decision.** `Vault` derives a 32-byte key with scrypt `N=16384`, `r=8`, `p=1`
and a random 16-byte salt, then seals each record with AES-256-GCM using a
fresh 12-byte IV and a 16-byte authentication tag. `ciphertext`, `iv` and `tag`
are stored as base64 in `secrets`. The record name is the GCM additional
authenticated data, so copying a sealed record to another name fails.

- The salt lives in `settings` under `vault.kdf.salt`; it is not secret, but it
  is unique per vault.
- `settings` also holds `vault.verifier`: a fixed marker encrypted with the
  derived key. `unlock()` decrypts it before accepting the passphrase, so a
  wrong passphrase fails immediately with `E_VAULT_DECRYPT` and the vault stays
  locked.
- `lock()` zero-fills the key buffer and drops the reference. No key, passphrase
  or plaintext value is written to SQLite or to a log.
- There is no plaintext fallback. A missing salt/verifier with existing records,
  tampered ciphertext, or a wrong tag is `E_VAULT_DECRYPT`.
- Any secret operation while locked is `E_VAULT_LOCKED`.

Scrypt is intentionally synchronous in M2a: the vault is unlocked on the host
thread and the call happens once per session, not per keystroke. Moving it to a
worker is a possible M2b change if unlock latency becomes a UI problem.

## ADR-011 — Local auth wraps sure-state; sessions are in memory in M2

**Decision.** `TermAuth` wraps `createSimpleAuth` from
`@shing.wong/sure-state` 0.1.10. It bootstraps a local admin from
`SURE_TERM_ADMIN_EMAIL` and `SURE_TERM_ADMIN_PASSWORD`, then exposes
`login`, `logout`, `session` and `identity`. The bootstrapped email is elevated
to the `admin` role for this host; sure-state still creates the account with its
default policy (`minLength` 8, one uppercase letter, one digit). A password that
does not meet the policy is `E_AUTH_CONFIG`, never a silently weakened policy.

**Consequences.**

- Failed logins map to `E_AUTH_DENIED` (status 401) with one generic message;
  the caller cannot distinguish an unknown email from a wrong password.
- Sure-state's rate limiter still applies. M2a does not bypass it.
- Sessions live in sure-state's in-memory store. **A host restart signs every
  session out**; clients must log in again. Cookie and WebSocket-bound sessions
  exist in M2, but persistent sessions remain a later change.
- Passwords and tokens are never logged. `authDeniedEvent()` produces the
  `auth:denied` payload (identity, action, reason, timestamp) that the product
  layer maps to the closed `error` event kind; it contains no credential.
- `SURE_TERM_ADMIN_PASSWORD` is a development/test bootstrap, not a production
  identity provider. It never appears in source, docs or test output.

## ADR-012 — Write fencing is per pane, in memory

**Decision.** `WriteFence.accept(pane, seq)` accepts exactly the next number
(`last + 1`) for that pane. A duplicate, an older number, a gap or an invalid
number throws `E_STALE_WRITE` with `status: 409` and top-level `expected` /
`got` (also mirrored in `details`). Panes are independent; `reset(pane)` starts
that pane at 1.

**Why.** A network relay can reorder or replay keystrokes. The fence makes the
last writer observable and lets the server reject a stale write instead of
applying it twice. The state is deliberately not durable: it guards a live pane
session, and a restarted pane starts a new sequence.

## ADR-013 — PTY: guarded node-pty, quoted `script` fallback

**Decision.** `createPtyPort` loads `node-pty` with a guarded dynamic import. If
that fails, it uses `script` on POSIX:

- Linux: `script -qefc <quoted command> /dev/null`.
- macOS: `script -q /dev/null <command> <args...>`.

The requested command and its arguments are never interpolated into a shell by
this module. Linux `script -c` requires one string, so each argv element is
wrapped in single quotes and an embedded quote becomes `'\''`
(`quotePosixArg`). macOS keeps the argv array intact. `script` itself starts a
shell for the `-c` string; the quoting is what makes that shell see exactly one
literal argument per element.

**Limits.**

- `script` does not expose the child terminal size, so `resize()` validates its
  arguments and is otherwise best effort. `node-pty` resizes normally.
- Exit code and signal are forwarded by the process `close` event. A child that
  dies without a status reports `null`; that is a successful capability report,
  not a fake exit code.
- On Windows, a failed `node-pty` load reports `E_PTY_UNAVAILABLE`; there is no
  ConPTY emulation. The packaged SEA extracts node-pty's runtime JS and its
  platform prebuilds under `SURE_TERM_UI_DIR/node-pty`, and `loadNodePty` loads
  that copy before the bare specifier.
- Output is delivered directly to subscribers. Up to 64 KiB is replayed if
  output arrives before the first `onData` subscription; after that there is no
  unbounded buffering. Listener sets are cleared on exit and on close.
- `node-pty.write` accepts UTF-8 strings, so a Uint8Array is converted to UTF-8.
  Terminal input is UTF-8 text; arbitrary binary input is not a supported pane
  operation.

## ADR-014 — SSH: strict or accept-new host keys, credentials from the vault

**Decision.** `createSshPort` uses `ssh2`'s `Client`, opens an `xterm-256color`
shell with a PTY and forwards data, resize, close and exit. The host key is
verified against a `sha256:<base64>` fingerprint:

- `strict`: the key must already be stored and match. An unknown key is
  rejected before a connection is attempted with `E_SSH_HOST_KEY` (status 403).
- `accept-new`: an unknown key is accepted and stored on first use; a changed
  key is still rejected. This is trust-on-first-use, not trust-every-time.

The default `MemoryHostKeyStore` is per `createSshPort` instance. M2b must wire a
persistent store (for example a `settings` key per host) before SSH is exposed
as a product feature; a restart otherwise re-runs first-use acceptance. That
limitation is explicit, not hidden.

Credentials are passed by the caller, normally from `Vault`; the module never
logs a password, private key or token. Authentication failures map to
`E_SSH_AUTH` (401); connection/shell failures map to `E_SSH_CONNECT`; a missing
`ssh2` maps to `E_SSH_UNAVAILABLE`. ProxyJump, agent forwarding and known_hosts
file parsing are **not** implemented in M2a; ProxyJump belongs to M2b/M4 if it
stays small, otherwise it is an explicit non-goal.

## ADR-015 — FakeBrain is deterministic and offline

**Decision.** `FakeBrain` is the M2a `BrainPort`: turns are kept in an
instance-local map, `ingestTurn` replaces by id, and `querySiblings` ranks by
word overlap, then id ascending. The default limit is 8 and the hard cap is
100. It uses no network, clock or global state, so two instances are isolated
and repeated queries return identical ordering. `E_BRAIN_INVALID` rejects a
malformed turn or query. `E_BRAIN_UNAVAILABLE` remains reserved for the real
adapter in M4.


## ADR-016 — Server API is a loopback JSON surface

**Decision.** `startHostServer` composes `createLoopbackHost` with an
`onHttp` router. From v0.3.15 the UI and the binary relay share one listener:
`port` (8798 by default), and `createLoopbackHost` runs in `relayPort: false`
single-port mode, so `host.relayPort === host.uiPort` and
`host.relayUrl === ws://<host>:<uiPort>/`. A numeric `relayPort` (the CLI's
`--relay-port <n>`) is the explicit dual-port opt-in; a number equal to `port`
is `E_HOST_BIND`, and the CLI rejects it as `E_CLI_USAGE`. The listener binds
`127.0.0.1` unless `host` is overridden, and a non-loopback bind is an explicit
caller decision that already requires its own network policy.

**Host header.** Every `/api/*` and `/__*` request—and every WebSocket
upgrade—must carry a `Host` in the allow-list: `127.0.0.1:<uiPort>`,
`localhost:<uiPort>`, `[::1]:<uiPort>`, plus each normalized
`SURE_TERM_ALLOWED_ORIGINS` entry's `host` and, when that entry omits a port,
its explicit default (`:443` for `https`, `:80` for `http`). A missing or
foreign Host is 403; Node's HTTP/1.1 parser itself answers 400 before the
router when `Host` is absent.

**Tunnels and proxies.**

- Same-port tunnels (`ssh -L 8798:127.0.0.1:8798`,
  `adb reverse tcp:8798 tcp:8798`) need no extra configuration.
- A different local port (`ssh -L 9000:127.0.0.1:8798`) works only with
  `SURE_TERM_ALLOWED_ORIGINS=http://127.0.0.1:9000`; that entry admits both its
  `Origin` and `Host`.
- An HTTPS reverse proxy (`https://term.example.ts.net`) always requires
  `SURE_TERM_ALLOWED_ORIGINS=https://term.example.ts.net`. Rewriting `Host` to
  `127.0.0.1:8798` satisfies the Host check but not the browser's Origin.
- Single-port is the only supported reverse-proxy mode; dual-port behind a
  public proxy is out of scope.

Routes (all under the UI port):

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/auth/login` | `{email,password}`; sets an HttpOnly cookie and returns `{identity}`. |
| `POST` | `/api/auth/logout` | Revokes the session and clears the cookie. |
| `GET` | `/api/auth/session` | Returns `{identity, expiresAt}` for the live cookie. |
| `GET` | `/api/config` | Authenticated UI config: `uiUrl`, `relayUrl`, `version`, `build`, `coreAbi`. |
| `GET` | `/api/health` | Public `{status:"ok",name}`; no secrets or build internals. |
| `GET/POST` | `/api/hosts` | List or add a host. |
| `DELETE` | `/api/hosts/:id` | Remove a host. |
| `GET/POST` | `/api/groups` | List or add a group. |
| `GET/POST` | `/api/groups/:id/hosts` | List or add group membership. |
| `DELETE` | `/api/groups/:id/hosts/:hostId` | Remove group membership. |
| `GET/POST` | `/api/scriptlets` | List or add a scriptlet. |
| `DELETE` | `/api/scriptlets/:id` | Remove a scriptlet. |
| `POST` | `/api/vault/unlock`, `/api/vault/lock` | Unlock or lock the vault. |
| `GET` | `/api/keys` | Key names plus masked metadata; never plaintext. |
| `PUT/DELETE` | `/api/keys/:name` | Store or delete one key value. |
| `GET/POST` | `/api/panes` | Legacy alias: list attached sessions or create a session/pane. |
| `DELETE` | `/api/panes/:id` | Legacy alias: kill the session behind a pane id. |
| `POST` | `/api/panes/:id/resize` | Legacy alias: resize the session behind a pane id. |
| `GET/POST` | `/api/sessions` | List live/detached sessions or create one (headless without `socketId`). |
| `POST` | `/api/sessions/:id/attach`, `detach` | Attach a socket or explicitly detach; both keep/kill by policy. |
| `GET` | `/api/sessions/:id/screen` | Screen recall: `view=screen|scrollback`, `lines`, `historyOnly`, `ansi`. |
| `POST` | `/api/sessions/:id/send`, `wait` | Agent input and expect-style matching with timeout/abort cleanup. |
| `PUT` | `/api/sessions/:id/geometry` | Live adaptive/fixed geometry and font-scale policy. |
| `DELETE` | `/api/sessions/:id` | Kill a live session. |
| `GET/PUT` | `/api/settings` | Read or update validated host/session/geometry settings. |
| `GET` | `/api/buffer?session=&pane=` | Read the rolling 2000-line normal-buffer view. |
| `POST` | `/api/buffer/clear` | Clear normal scrollback; `409 E_BUFFER_ALT_SCREEN` while alternate is active. |
| `GET` | `/__update` | Authenticated update check; `E_UPDATE_CONFIG` only when updates are explicitly disabled. |
| `POST` | `/__update/download` | Download and verify this platform's payload. |
| `POST` | `/__update/apply` | Packaged only: download, swap and relaunch. |

The console shell and its assets are public (`/` and friends) and are
served by the loopback helper; every `/api/*` and `/__*` path goes through
this router. Every failure is JSON `{error, code, status, message}` with an
optional `expected`/`got`/`details`. `error` and `code` carry the same stable
`E_*` value. Unknown API routes are `E_HTTP_NOT_FOUND`/404. The router never
builds SQL text from request data: `TermStore` uses prepared statements for
every write and read.

## ADR-017 — Cookie sessions and strict Origin checks

**Decision.** Login returns the session only as the `sure_term_session` cookie:
`HttpOnly`, `SameSite=Lax`, `Path=/`, `Max-Age` from the session expiry, and no
`Secure` flag on the loopback HTTP origin. The token is never placed in a JSON
body, URL, WebSocket message or log. Missing/expired sessions are
`E_AUTH_DENIED`/401 with no `WWW-Authenticate` header.

WebSocket upgrades require both a valid cookie and a matching `Origin`. The
allow list is exactly:

- `http://127.0.0.1:<uiPort>`
- `http://localhost:<uiPort>`
- `http://[::1]:<uiPort>`
- every comma-separated value in `SURE_TERM_ALLOWED_ORIGINS`

A missing or foreign Origin is rejected with 403; a missing/invalid session is
rejected with 401. `Origin` is not accepted from a request body or query
parameter, and there is no "null" origin exception.

## ADR-018 — WebSocket relay protocol and the 409 fence

**Decision.** The relay is the helper's WebSocket server; the host supplies
`onWsUpgrade`, `onWsMessage` and `onWsClose`. In single-port mode the helper
attaches upgrades to the UI listener, but the host's `onWsUpgrade` still
decides. An upgrade is accepted only on `/` (any other path is 404), with an
allow-listed `Host` (403 otherwise), an allow-listed `Origin` (403) and a valid
session cookie (401). The Host allow-list is the HTTP one; explicit dual-port
mode additionally accepts
`127.0.0.1|localhost|[::1]:<relayPort>`. An upgrade without `Host` is rejected
defensively with 403, although HTTP/1.1 without Host never reaches the handler
because Node's parser answers 400 first.

Dual-port behind a public reverse proxy is not supported. The session cookie
stays `HttpOnly; SameSite=Lax` without `Secure`; the host deliberately does not
trust `X-Forwarded-Proto`, so direct `http://127.0.0.1` keeps working and an
HTTPS proxy must be treated as the trusted boundary.

Client-to-server frames are JSON text only:

```text
{type:"hello"}
{type:"write",  pane, seq, b64}
{type:"resize", pane, cols, rows}
{type:"close",  pane}
{type:"group",  group, b64}
```

`hello` is a no-op after the server's first-message greeting; it exists so a
client can obtain `{type:"status",socket}` before it creates a pane. `write`
decodes base64 and calls `WriteFence.accept(pane,seq)` before touching the
PTY/SSH session. A stale, duplicate, gapped or invalid sequence writes
nothing and returns:

```json
{"type":"error","code":"stale","status":409,"pane":1,"expected":2,"got":1}
```

Server-to-client frames are binary core frames (`0x00` data, `0x01` resize,
`0x02` group) and JSON text for status/errors. `b64` payloads are copied out of
wasm memory before the next call; a frame never carries a credential. A binary
client frame is rejected with a JSON error because the protocol has no binary
input direction.

The first client message returns `{type:"status",socket}`. The socket id is not
a credential; it lets a client pass `socketId` when creating a pane over HTTP
so the pane is owned by that relay connection.

## ADR-019 — CoreBridge owns wasm memory and keeps the core zero-I/O

> Amended by ADR-035: live sessions keep their 2000-line screen in the
> host-side `@xterm/headless` emulator. CoreBridge remains the zero-I/O frame
> codec and OSC/scriptlet parser; its legacy bounded buffer is retained for
> ABI v1 but is no longer fed raw PTY lines.

**Decision.** `CoreBridge` mounts `packages/core/dist/core.wasm` through
`mountWasmCore` with an `instantiate` hook that supplies `env.abort` plus the
helper's `sure` imports. It exposes `encodeData`, `encodeResize`, `encodeGroup`,
`decodeFrame`, `appendLine`, `bufferLines`, `clearBuffer` and `parseOsc`.

- Input bytes are copied to a host-owned scratch region at the end of linear
  memory. The bridge grows memory at the end when the region is too small,
  writes, calls the core, and copies every output out before the next call.
- The core never receives a file descriptor, socket, path, clock or pointer
  that outlives the call. All I/O stays in the host.
- A pane owns one bridge so its 2000-line scrollback is independent. A separate
  bridge validates client resize/group frames on the shared codec path.
- `appendLine` surfaces `E_BUFFER_LIMIT`/507 when the core rejects the 2001st
  line; `clearBuffer` resets the core error slot.
- `parseOsc` normalises OSC 133 A/B/C/D (including the exit code) and OSC 52
  clipboard/primary; OSC 52 `payload` is the decoded buffer, not the base64
  text.

## ADR-020 — Pane lifecycle is per socket, never leaked

> Superseded by ADR-035 for live sessions. A relay socket close now detaches;
> explicit kill, the idle TTL, host shutdown or `apply-update` ends the child.
> A pane id is only a socket-scoped view of a stable session id.

**Decision.** A pane is either local (`PtyHandle`) or SSH (`SshSession`). It
owns its wasm bridge, subscribers and line-splitting state. Output is split on
LF/CRLF, appended to the core buffer and sent as a `0x00` frame; OSC sequences
at the start of a chunk are forwarded as JSON.

`onWsClose` deletes the socket and closes every pane in its set (PTY
`SIGTERM`, SSH `close()`), resets the pane's fence and closes its bridge. A
pane created over HTTP while relay sockets exist is bound to them; a pane
created before a socket connects binds on the first write/resize/close. The
server's `close()` drains every pane, the codec bridge, the listeners and the
store it created. There is no cross-socket pane map left behind.

## ADR-021 — CLI verbs and the `--agent` JSON envelope

**Decision.** The CLI is a thin, synchronous surface over the host store and
server. Human output is tab-separated; `--agent '<json>'` runs exactly one
command and prints one JSON object. Envelope shape:

```json
{"command":"host.list"}
{"command":"host.add","args":{"positional":["edge"],"kind":"ssh","address":"example.com","port":2222,"username":"deploy"}}
```

`args` may be an argv array or an object (`positional`/`_` plus flags). For
CRUD verbs the conventional keys (`name`, `host`, `group`, `id`) are accepted
as positionals, so `{"command":"host.add","args":{"name":"edge","kind":"ssh"}}`
is accepted as the argv form is. The CLI returns `{ok:false, code, error}` and a
non-zero exit on failure, never a prompt. `serve` is long-running and is
rejected in agent mode with `E_CLI_UNSUPPORTED`.
`apply-update <pid> <target> [--relaunch ...]` is forwarded verbatim to
`runApplyUpdateCli`.

Secrets do not travel through ordinary flags: vault passphrases come from
`SURE_TERM_VAULT_PASSPHRASE` or `--passphrase-stdin`, and key values/bodies
come from stdin or a file. Agent envelopes may carry `value`/`passphrase`/
`body`; they are kept out of argv reconstruction and never echoed. `key list`
returns names and a mask only.

`buffer` verbs are the offline view of a captured stream: the capture file
(`--in`, default `$SURE_TERM_HOME/buffer.txt`) is loaded through the real
`CoreBridge` scrollback, so the 2000-line/1 MiB bound is the core's, not a
second implementation. M3 connects live pane capture to the same core buffer.

## ADR-022 — SEA packaging and the node-pty boundary

**Decision.** `sure-pack.json` is the only packaging manifest:

| Field | Value |
| --- | --- |
| `app` | `sure-agent-term` |
| `entry` | `packages/cli/src/index.ts` |
| `uiDir` | `ui` |
| `core` | `packages/core/dist/core.wasm` |
| `out` | `dist/sure-agent-term` (`.exe` on win32) |
| env | `SURE_TERM_CORE_WASM`, `SURE_TERM_BUILD`, `SURE_TERM_UI_DIR`, `SURE_TERM_LAUNCH_ARGS` |
| `noArgsArgs` | `serve --ui --ui-dir {uiDir}` |
| `external` | `["node-pty"]` |

`scripts/package.mjs` fixes those inputs and preserves `--out`. It also embeds
`node-pty`'s runtime JS and the current platform's native prebuilds as SEA
assets (`node-pty/...`), which the launcher extracts to
`$SURE_TERM_UI_DIR/node-pty`. `loadNodePty` loads that extracted copy first and
falls back to the bare specifier for source runs; the bare `import("node-pty")`
remains external so a missing addon is still a clean capability report. The
source entry has no shebang (the launcher prelude is prepended); `tsc` produces
`dist/index.js` and `packages/cli/scripts/shebang.mjs` restores the shebang for
npm's bin shim.

The shared packager rewrites only the zero-argument launch. The CLI itself maps
a flag-only launch (`--no-open --port 0`) to `serve --ui`, which
is the shape the bench and the packed launcher use.

## ADR-023 — Update boundary: GitHub latest release by default

**Decision.** `serve` resolves the manifest from `SURE_TERM_UPDATE_URL` (or an
injected manifest URL in tests); when neither is set it uses the GitHub
latest-release manifest
(`https://github.com/ShingWong/sure-agent-term/releases/latest/download/latest.json`).
An explicitly empty value disables updates instead of silently using the
network. The running version is `TERM_VERSION` and the build is
`SURE_TERM_BUILD`; a packaged binary also records its mtime as
`SURE_TERM_BUILD_DATE` so a newer local build is not downgraded.

- `GET /__update` requires the session cookie and returns check information;
  when updates are disabled it returns `E_UPDATE_CONFIG` inside a 200 response.
- `.github/workflows/release.yml` builds the Linux x64 and Windows x64
  binaries, generates a manifest fragment from each binary's own build stamp,
  merges them into `latest.json`, renders `install.sh`/`install.ps1` through the
  shared helper, and publishes all five. Asset URLs in the manifest are
  tag-specific; only the manifest itself is fetched from `releases/latest`.
  Platform binaries are uploaded as Actions artifacts only to feed the
  `publish` job in the same run, with one-day retention.
- `POST /__update/download` and `POST /__update/apply` additionally require
  `x-sure-term: 1` (a header a cross-origin form cannot set) and, when an
  `Origin` is present, a loopback UI origin. A missing cookie is 401; a missing
  header or foreign origin is 403.
- `apply` refuses when `basename(process.execPath)` is `node`
  (`E_UPDATE_SOURCE_CHECKOUT`) before any fetch. Only the packaged build may
  return `{ok:true, restarting:true}`; the server then exits after the response
  flushes so the helper can swap the image. Failures never exit the process.

## ADR-024 — Version and build have one runtime source

**Decision.** `packages/host-node/src/version.ts` exports `TERM_VERSION`,
`TERM_APP_NAME`, `currentBuild()` and `versionLine()`. A packaged SEA has no
`package.json`, so the constant is authoritative at runtime; the CLI suite
asserts it equals the root manifest version. All package manifests and the
lockfile share the current version. `--version` prints `<version>` or
`<version> (build <stamp>)`.

## ADR-025 — One-command installers from the shared helper

**Decision.** `scripts/generate-installers.mjs` calls
`writeInstallers({ app, repo, outDir })` from
`@shing.wong/sure-wasm-helper/installer`; the product supplies only its
`sure-pack.json` app and its GitHub repository. The generated `install.sh`
(Linux) and `install.ps1` (Windows) verify SHA-256 and the declared byte size,
stage the replacement inside the install directory, rename atomically, and
refuse to install unverified bytes. The POSIX script uses a self-contained
`awk` manifest parser and needs only `sh`, `awk`, `curl`/`wget` and a SHA-256
tool; the PowerShell script supports 5.1 and 7+, uses `-UseBasicParsing` on
5.1, and swaps a running `.exe` through `.old` with rollback.

The release `publish` job installs from a local loopback manifest
(`scripts/smoke-installers.mjs`) and runs the installed binary's `--version`
**before** uploading the assets. Both installers are attached to every GitHub
release alongside the two payloads and `latest.json`. The loopback exception is
explicit: only a runtime `--manifest-url`/`-ManifestUrl` beginning with
`http://127.0.0.1:` or `http://localhost:` drops the HTTPS-only downloader
flags; production stays HTTPS-only, including redirects.

**Scope.** macOS detection remains in `install.sh`, but no macOS artifact is
built and macOS CI is deferred indefinitely (the owner has only an older Intel
Mac mini and the hosted runner queue is not viable).

## ADR-025 — UI build, theme CSS and the shipped `ui/dist`

**Decision.** `scripts/build-ui.mjs` bundles `ui/src/main.ts` with the existing
root esbuild into `ui/dist/app.js`, emits `ui/dist/app.css` (xterm CSS plus the
unlayered shell CSS), copies `ui/index.html` to `ui/dist/index.html`, and writes
seven theme stylesheets with `compose({ theme, console: true })` from
`@shing.wong/sure-ui/compose`. The themes are `positronic`, `nord`, `forest`,
`dracula`, `dark`, `vision-system` and `vision-atkinson`; `positronic` is the
default. `ui/dist` is gitignored and CI builds it.

**Why.** `compose` is a static subpath export, so the build does not depend on
the package index's top-level `package.json` import for `VERSION`. The browser
bundle may still import `showNotification` from the package index because
esbuild resolves the JSON module at build time; no package.json is fetched by
the browser. The theme link is swapped at runtime, so the terminal and the
console chrome always share the same Sure UI tokens.

**Consequences.**

- `npm run build` ends with `npm run build:ui`. `sure-pack.json` sets
  `uiDir: "ui/dist"`; the CLI default and `SURE_TERM_UI_DIR`/`--ui-dir`
  continue to work.
- `scripts/package.mjs` and `scripts/bench-cold.mjs` fail with a clear input
  error if `ui/dist/index.html` is missing.
- xterm is consumed as the published `@xterm/xterm@6` and
  `@xterm/addon-fit@0.11` packages; no renderer or parser is forked.
- The source template stays `ui/index.html`; the build copies it. The shipped
  output is `ui/dist/index.html`.
- No theme generation happens in the browser and no terminal logic moves into
  `sure-ui`.

## ADR-026 — M3a shell and the WebSocket client contract

> Amended by ADR-035: the relay carries chunked snapshot frames, a monotonic
> per-session output sequence and strict owner checks; the legacy pane alias
> remains for the pre-M4 browser shell.

**Decision.** The shell is a vanilla TypeScript module with pure helpers in
`ui/src/protocol.ts`. It logs in with `POST /api/auth/login`, fetches
`GET /api/config` (`uiUrl`, `relayUrl`, `version`, `build`, `coreAbi`), opens
one WebSocket to the configured relay on the UI hostname, sends
`{type:"hello"}` to obtain `{type:"status",socket}`, and only then creates
panes with `POST /api/panes {kind:"local", cols, rows, socketId}`. A pane is
bound to that socket and no other.

**Protocol rules.**

- Server binary frames are ABI v1: `0x00 <pane:u8> <bytes>` writes to the
  matching xterm; `0x01` and `0x02` are decoded and reported as non-data
  events. The client decodes and never trusts a frame length or pane id.
- Input is `{type:"write", pane, seq, b64}` with a per-pane sequence starting
  at 1. A `{type:"error",code:"stale"}` carries `pane`, `expected` and `got`;
  the client resyncs to `expected` and retries the failed payload once, then
  reports the loss instead of dropping input silently.
- Resize is the FIT addon plus `{type:"resize", pane, cols, rows}`; the
  `ResizeObserver` is debounced by the browser.
- `status`/`error`/`osc` JSON messages update `.sure-console__status` and call
  `showNotification` (`statusBar` for link state, `toast` for errors). No
  `alert()` and no server data is inserted with `innerHTML`.
- Unexpected socket close marks panes disconnected, reconnects with bounded
  backoff (0.5, 1, 2, 4, then 8 seconds) and reallocates local panes after the
  new `status` greeting. Logout and unload stop the loop.

**Relay URL.** `relayWebSocketUrl(relayUrl, location, uiUrl)` compares the
effective ports. When the relay shares the UI port it clears the URL port
first (so `:8798` never sticks on a proxy's `:443`), copies `location.host`,
and upgrades `ws:`/`wss:` from `location.protocol`. In dual-port mode it only
replaces the hostname and keeps the relay's own port. A malformed `uiUrl`
falls back to the dual-port path instead of throwing. This is what makes
`https://term.example.ts.net` produce `wss://term.example.ts.net/` and
`ssh -L 9000` produce `ws://127.0.0.1:9000/`.

**Panes and toolbar.** `.sure-pane-grid` uses `data-layout="1x1|2x1|2x2"` and
M3a actually creates/closes 1, 2 or 4 panes, each with its own xterm, FIT addon
and `SureAgentAddon`. The toolbar is hand-written but follows the sure-factor
0.6.3 menu contract: `.sure-menu__item` buttons carry `title` and `aria-label`
equal to `"<Description> (<Shortcut>)"` when a documented shortcut exists. The
toolbar exposes real Copy Whole/Clear/Export/Print actions (M3b-1), the theme
selector, pane layout controls, the PuTTY clipboard toggle and Logout. CRUD
drawers, scriptlet approval and the updater UI are explicitly M3b-2.

**Addon.** `SureAgentAddon` implements `ITerminalAddon`, registers OSC 133 and
OSC 52 handlers with `terminal.parser.registerOscHandler`, and forwards typed
events to the shell. It is type-only-dependent on xterm, so it adds no runtime
import and does not fork the terminal.

**Authentication signalling.** A login failure includes
`details.adminConfigured`. When it is `false`, the login view says to set
`SURE_TERM_ADMIN_EMAIL` and `SURE_TERM_ADMIN_PASSWORD` instead of implying the
password was merely wrong. The WebSocket still requires the session cookie and
an allow-listed Origin; this adds no unauthenticated surface.

## ADR-027 — M3b-1 live buffer, dual clipboard and printable output

> Amended by ADR-035: `/api/buffer` and export read the emulator normal buffer
> (rolling 2000 lines); `buffer clear` is a 409 while alternate-screen is active.

**Decision.** M3b-1 adds the host live-buffer endpoints, the browser dual-buffer
clipboard and print/export, without starting the M3b-2 management surface.

**Live buffer.** A running pane owns a `CoreBridge`. `GET /api/buffer` returns
`{pane, lines, total, truncated}` from `pane.bridge.bufferLines()`; `offset`
selects a window, `limit` defaults to 500 and is clamped to the 2000-line
ceiling. An offset past `total` is `E_BUFFER_RANGE` (416), not an empty success.
`POST /api/buffer/clear` clears one named pane (the existing all-panes form stays
for compatibility). `GET /api/buffer/export` emits the same window as `txt`,
`json` (`{pane, lines, total, truncated}`) or `html`; every response carries
`x-sure-term-total`, `-lines`, `-offset` and `-truncated`, and a bounded `txt`
or `html` document carries an `@truncated_notice` line. The CLI capture-file
buffer is unchanged.

**Clipboard.** The shell keeps PRIMARY and CLIPBOARD as independent strings in
`ClipboardState`. A mouse/selection change and OSC 52 `p` update PRIMARY; smart
`Ctrl+C` (selection -> copy, no selection -> send `\x03`), `Ctrl+Shift+C` and
OSC 52 `c` update CLIPBOARD. A middle click pastes PRIMARY; `Ctrl+Shift+V` and
`Shift+Insert` paste CLIPBOARD. A "PuTTY" toolbar checkbox sets
`syncPrimaryToClipboard`: selections then also become the clipboard value. The
default is standard mode. `SureAgentAddon` forwards OSC 52 payloads; the shell
decodes them with `atob`/`TextDecoder` and never writes markup.

**Paste safety.** A paste containing a newline raises the browser-only
`E_PASTE_MULTILINE` condition and opens a `<dialog>` with a textContent preview;
the user may confirm once or remember multi-line pastes for the session. No
`alert()` is used. When `navigator.clipboard.readText` is missing (a LAN HTTP
origin is not a secure context) or denied, a `<textarea>` fallback dialog asks
the user to paste manually. Copy writes through the Clipboard API when
available, then a hidden textarea plus `document.execCommand("copy")`; it never
inserts HTML. Browser permission prompts and the secure-context restriction are
documented limits, not silently bypassed.

**Print and export.** `renderBufferDocument` (in `ui/src/print.ts` and the host
buffer module) builds a declarative sure-document layout: Letter portrait,
50 rows per sheet, one table per sheet, a running header/footer/page number and
the optional `@truncated_notice` expression. `renderDocument` produces the
printable HTML. Print Screen uses only the visible xterm viewport rows; Print
Buffer fetches the host's live-buffer HTML with the default 500-line window
(ceiling 2000). The shell writes the trusted generated document to an iframe
`srcdoc` and calls `contentWindow.print()`; it does not use `document.write`,
`innerHTML` with server data or `eval`. Exports are Blob/object-URL downloads
and the URL is revoked. A missing frame/print API is reported, never faked.

**Status routing.** WebSocket states (`connecting`, `open`, `reconnecting`,
`closed`) update `.sure-console__status` and the sure-ui `statusBar`. OSC 133
`D;0` is a 4-second success toast; `D;1+` is a sticky `sidePanel` item naming
the pane and exit code, with an explicit brain-recall placeholder because no
brain adapter exists in M3b-1. `E_BUFFER_LIMIT`/507, `E_PASTE_MULTILINE`,
stale resync and malformed OSC 52 use toasts or the inline status. The shell
uses `showNotification` and never builds its own notification markup.

**Boundary.** CRUD drawers, host/group/key/scriptlet forms, scriptlet approval
and the updater UI were delivered by M3b-2 (ADR-028…ADR-030). The committed
Playwright matrix is M3c (ADR-031); federation remains M4.

## ADR-028 — Scriptlet approval API writes exactly once

**Decision.** Scriptlets have exactly two modes, `semi-auto` and `auto`, and
the host queues a semi-auto run instead of writing it. `POST
/api/scriptlets/:id/run {pane}` validates the authenticated session, the
scriptlet and the live pane before doing anything. `auto` writes the stored
body to the pane's PTY or SSH session and returns `{ran:true}`; `semi-auto`
stores a body snapshot in an in-memory `ApprovalStore` and returns HTTP 202
`{pending:true, approvalId, code:"E_CONFIRM"}` without writing.

**Queue rules.** `GET /api/approvals` returns only
`{id, scriptletId, pane, name, createdAt}`; the body is not in a summary,
response, status message or log. `POST /api/approvals/:id/approve` removes the
record and writes the snapshot once; a second approve is
`E_APPROVAL_NOT_FOUND` (409). `POST .../deny` removes it without writing. The
TTL is five minutes (`SURE` host default in `ApprovalStore`), swept lazily on
list/take/deny, and the queue is capped at 128 pending with
`E_APPROVAL_LIMIT` (429). Delete now reports `E_SCRIPTLET_NOT_FOUND` (404), and
an invalid create mode is `E_SCRIPTLET_MODE` (400); the CLI default is
`semi-auto`.

**Fence semantics.** A host write consumes the next per-pane sequence through
`WriteFence.hostWrite` and the server broadcasts
`{type:"status",pane,state:"fence",expected}`. The client resynchronises its
sequencer, so an approved scriptlet cannot silently stale the next human
write. PTY/SSH failures still mark the pane unusable and never replay the body.
Approvals are memory-only: a host restart forgets them (and must not pretend
otherwise), while the scriptlet definition stays in SQLite.

## ADR-029 — CRUD/settings UI is generated from the sure-factor catalog

**Decision.** The settings surface is one overlay/drawer with the catalog
`settings` family (`sure-dialog-overlay`, `sure-dialog`, `sure-settings__nav`,
`sure-settings__panel`) and a `sure-menu` tab list. The seven sections are
Theme, Terminal, Clipboard, Scriptlets/approvals, Connections, Keys/Vault and
Updates. The
drawer owns no terminal state and never replaces the console.

**Generation.** `scripts/generate-client-components.mjs` declares a small
synthetic SQL-shaped schema for hosts, groups, keys, scriptlets and terminal
appearance and calls
sure-factor 0.6.3 `generateClientComponent` for the catalog `form` and
`data-table` entries. `scripts/build-ui.mjs` runs it before esbuild, writing
`ui/src/generated/` (gitignored). The form renderer supplies the
`sure-form__*` contract, `renderForm` labels/controls/messages, textContent-only
values and inline `sure-form__error`; the table renderer supplies
`sure-table__*` cells and accepts a Node for an action cell. The lists use the
catalog `search-filter` contract (`sure-search__label`/`sure-search__input`) for
a local, case-insensitive filter. `ui/src/forms.ts` holds the pure
values/errors/payload state, and `ui/src/settings.ts` normalises API data. A
duplicate name maps back to the `name` field; every other host message stays on
the form line.

**Why not more components.** sure-ui 0.3.9 emits the catalog's `settings` class
names but no `sure-settings__*` layout rules, so `ui/src/app.css` supplies only
the drawer grid, nav column, search spacing and action spacing around the
catalog names. It does not invent replacement form or table classes.
`crud-resource`, `session-list` and `preview-panel` add no capability this
surface needs (the lists are small and already have generated tables plus a
search filter), so they are not used.

**Safety.** The UI parses scriptlets into `{id,name,mode}` and drops `body`;
toasts and the approval modal show the scriptlet name and pane only. Hosts,
groups, keys and scriptlets are create/list/remove where the API exists; there
is no invented edit route. Keys list masked names only, the value goes to
`PUT /api/keys/:name`, and the passphrase lives in the form input until the
unlock request, is cleared in `finally`, is never stored, and is locked on
logout. All server-derived text uses `textContent` or generated DOM nodes; no
server data reaches `innerHTML`.

## ADR-030 — Updater UI is explicit, local and refuses source runs

**Decision.** Settings → Updates calls the authenticated `GET /__update` only
when the section opens or Check is pressed. It renders current, latest,
available, the configured/unconfigured state and the explanatory message. The
UI never invents a manifest URL: `E_UPDATE_CONFIG` is shown as "disabled" and
the host remains the only owner of the channel (`SURE_TERM_UPDATE_URL` override
plus the GitHub latest-release default).

Download and Apply POST to `/__update/download` and `/__update/apply` with
`x-sure-term: 1`; the browser adds the loopback Origin and the host keeps its
existing Origin/CSRF rule. Apply always opens a confirmation dialog first —
there is no automatic or keyboard-only path to it. A source-run refusal
(`E_UPDATE_SOURCE_CHECKOUT`) is rendered as an explanatory message, not a
thrown UI error or a crash. Update view state keeps only current/latest/
availability/self-update/code/message; it never stores the update URL, a
download path or a digest.

## ADR-031 — The M3c browser matrix runs the real host

**Decision.** `e2e/` is a committed Python matrix over `sure-web-testing`'s
`BrowserManager`. `e2e/run_tests.py` allocates a temporary `SURE_TERM_HOME`
and `HOME`, starts a loopback mock release manifest, then runs the real CLI:

```bash
node packages/cli/dist/index.js serve --ui --port 0 --no-open
```

The UI and relay URLs are parsed from the host's stdout; readiness is the
public `/api/health` route. A `finally` path stops the browser, SIGTERMs the
host's process group and shuts down the manifest server on success and failure.
Every credential is generated per run; the only address is `admin@example.com`
and no external network is used.

**Test seams.** The matrix sets `ALLOW_EVALUATE=true` before importing the
manager, as the sure-examples chatbot does, for three local-only seams: a fake
Clipboard API that records `writeText`/`readText` (browsers do not expose X11
PRIMARY or a headless system copy), a captured `WebSocket` instance used to
close the relay and inject one stale write, and DOM/`localStorage` reads after
the update check. It does not execute server data or cross an origin. In
headless Chromium a print dialog does not exist, so an init script replaces
`window.print` in each frame with a `postMessage` marker; the assertion still
covers the real `iframe.srcdoc` -> `contentWindow.print()` path.

**Coverage.** Login and session; 1/2/4 panes with `data-layout`, focus, FIT
resize and distinct live ids; mouse selection + `Ctrl+Shift+C`, Copy Whole,
single-line paste, multi-line `E_PASTE_MULTILINE` confirmation and the
textarea fallback; exact toolbar `title`/`aria-label`; client relay reconnect,
OSC 133 `D;1` sticky sidePanel, `buffer_limit` and a stale 409 toast; live
buffer txt/json/html downloads; Print Screen and truncated Print Buffer
`srcdoc`; semi-auto scriptlet add/run/approve-once/deny and the badge; a
loopback mock manifest check/download, source-run apply refusal and a scan that
the URL, digest and download path never enter UI state; logout.

**Bug found by the matrix.** The first real Print Screen produced an empty
document because `visibleBufferLines` read a `rows` field from xterm's
`IBuffer`; xterm 6 exposes the viewport height on `Terminal`, not `IBuffer`.
The function now takes `viewportRows` explicitly and Print Screen passes
`pane.terminal.rows`. The pure test was updated to the real xterm shape rather
than the invented field.

**CI.** `.github/workflows/ci.yml` keeps the Node verify/bench job and adds an
`e2e` job on `ubuntu-24.04`: Node 22, Python 3.12, `playwright==1.58.0`,
Chromium, and
`ShingWong/sure-web-testing` pinned at
`d18a3de18528f43271096125b33d0108c0d5008a`. The job runs
`npm ci && npm run build` then `python3 e2e/run_tests.py`. External checkouts
and pip packages are pinned; no branch floats.

**Limits.** PRIMARY is shell state, not an OS selection, because browsers do
not expose it. The print dialog is stubbed while the document and call are
real. The source-run updater asserts the refusal, not a binary swap. The
matrix signs in once because the host rate-limits repeated logins. Scrollback
search and a fully keyboard-only management flow are not part of the committed
M3c matrix; they are recorded as follow-ups rather than claimed.

## ADR-032 — Connection management connects real panes, not just profiles

**Decision.** Saved hosts remain the connection profiles, and the host API is
the same pane API the console already uses. The GUI Connections section now
offers `Connect`, `Credential` and an Active connections table; `Connect` posts
`POST /api/panes {kind:"ssh", hostId, cols, rows, socketId}` (or `kind:"local"`
for a local host entry) and binds the new or reused pane to the relay socket.
The pane header shows the profile name and a `mouse` badge when the application
owns mouse input. Active connections come from the authenticated
`GET /api/panes`; `Focus` selects the local pane and `Disconnect` deletes the
host pane and leaves a fresh local shell in that grid slot.

**Host metadata.** A pane record now carries `hostId`/`hostName` for SSH panes;
`GET /api/panes` and the create response expose them as nullable fields. This
lets the UI label a live connection without a second lookup and without
exposing credentials. The pane table is still per-host-process memory; a
restart closes the sessions and the client must reconnect.

**Credentials.** SSH credentials are vault keys named
`host:<id>:password` and `host:<id>:privateKey`, matching the host's existing
`sshCredentials` lookup. The GUI Credential action pre-fills the key name for
the selected host and never shows the stored value; the vault must be unlocked
first. The CLI reads the same names when `SURE_TERM_VAULT_PASSPHRASE` is set.
No passphrase or key value is accepted through argv, logged or returned by an
API.

**CLI.** `host connect <id|name>` opens a real interactive PTY or SSH shell in
the current terminal, forwards stdin/stdout and SIGWINCH resize, and closes on
the remote exit, stdin end or a signal. `host test <id|name>` connects once and
closes. `--agent host.connect` is refused (`E_CLI_UNSUPPORTED`) because stdout
is a one-value JSON channel; `host.test` remains usable in an envelope.

**Limits.** Host-key policy is still `accept-new`; the explicit trust UX and
SSH agent/ProxyJump support remain M4. `host connect` is a separate client, so
its session is not visible in a concurrently running `serve --ui` pane table.
Local-first and loopback-only rules are unchanged.

## ADR-033 — Mouse selection owns its paste, including Linux PRIMARY

**Decision.** Mouse selection is xterm's, not a custom overlay. A drag updates
xterm's selection, `onSelectionChange` updates the shell PRIMARY, and
`Ctrl+Shift+C` copies to CLIPBOARD (or PuTTY mode mirrors immediately). In an
application that enables DEC mouse tracking, the addon detects modes
1000/1002/1003 through `terminal.parser.registerCsiHandler` and the pane shows
a `mouse` badge plus a one-time hint: hold **Shift** and drag to select. The
handler returns `false`, so xterm still applies the mode.

**Duplicate middle-click fix.** On Linux, xterm places the current selection in
its helper `<textarea>` (registering the X11 PRIMARY) and Chromium emits a
native `paste` event on middle-click. The shell also handled middle click to
support OSC 52 PRIMARY and multi-line confirmation, so both paths wrote the
text. The shell now marks a middle-click mousedown as pending, consumes exactly
that next native `paste` event (`preventDefault` + `stopImmediatePropagation`),
and routes the browser payload, falling back to shell PRIMARY, through the same
`pasteText`/`E_PASTE_MULTILINE` path. A short fallback timer covers browsers
that do not emit the native paste. There is no double write and no bypass of
the confirmation dialog.

**Parser API note.** The public xterm 6 `registerCsiHandler` callback receives
the **plain parameters array** (`readonly (number | number[])[]`), while the
internal parser uses an `IParams` object. Reading `.params` from the public
callback threw on the shell's first `?2004h`, which aborted the chunk and left
the terminal blank. The addon consumes the public array shape and the unit test
mirrors it; the browser check renders prompt and command output again.

## M2 boundary

Implemented: store, vault, auth, fencing, PTY, SSH, fake brain, `CoreBridge`,
the loopback HTTP API, the binary WebSocket relay, the CLI verbs, the static
status page (superseded by the M3a shell), the `/__update` boundary, the SEA
package and the real cold gate.

## M3a boundary

Implemented: the esbuild UI build into `ui/dist`, seven generated Sure UI theme
stylesheets, the login view and local-admin message, authenticated
`GET /api/config`, the single-socket relay client with the `hello` greeting,
1/2/4 local xterm panes with FIT resize, `SureAgentAddon` OSC 133/52 events,
per-pane sequences with stale resync/retry, bounded reconnect, toolbar
Clear/theme/layout/logout and the `.sure-console*` / `.sure-pane-grid` markup.
The relay now includes `pane` on stale and buffer-limit errors and accepts a
`hello` message that only triggers the socket greeting.

M3b-1 (also in this tree) implements the live-pane buffer endpoints, the
dual-buffer clipboard (PRIMARY/CLIPBOARD with OSC 52 routing, smart Ctrl+C,
middle-click, multi-line confirmation and the LAN-HTTP fallback), the toolbar
Copy/Clear/Export/Print actions, printable `renderDocument` output in an iframe,
and the WS/OSC 133/507 status routing. M3b-2 adds the settings/CRUD drawer, the
generated forms/tables, scriptlet approvals and the updater panel. M3c adds the
committed browser matrix in `e2e/` (ADR-031) and the 0.3.0 release candidate.
Not implemented (M4): real brain federation, the SSH UX and bundled native
`node-pty`. Sessions, SSH host keys, approvals and pane ownership stay in
memory; the server documents that a restart signs clients out, forgets host
keys and discards pending approvals.

## Dependency floors

The workspace pins these minimums. A lower version is not supported, and a
major bump requires a decision note and a full gate run.

| Dependency | Floor |
| --- | --- |
| `@shing.wong/sure-wasm-helper` | `^0.2.0` |
| `@shing.wong/sure-ui` | `^0.4.0` |
| `@shing.wong/sure-factor` | `^0.6.4` |
| `@shing.wong/sure-state` | `^0.1.10` |
| `@shing.wong/sure-document` | `^0.1.0` |
| `@xterm/xterm` | `^6.0.0` |
| `@xterm/addon-fit` | `^0.11.0` |
| `@xterm/headless` | `6.0.0` |
| `@xterm/addon-serialize` | `0.14.0` |
| `assemblyscript` | `^0.28.21` |

`node-pty` `^1.1.0` and `ssh2` `^1.17.0` are host dependencies and are
installed but never imported by the core or the A1 tests. `node-pty` is
explicitly external in the SEA (ADR-022); `ssh2` is bundled. `ssh2` has no
bundled type declarations, so the host imports it behind its own minimal client
interfaces instead of adding a second type package.

## Corrections accepted during M0/M1 review

These are binding notes for M0/M1 and the later milestones. They do not add
M2–M4 implementation; they record interfaces and integration facts so M3/M4
do not rediscover them incorrectly.

- **sure-state 0.1.10 event bus.** The closed union is
  `action | error | slow | sync | push`. Auth denials are `error` with
  `kind: "auth:denied"`. Buffer and command notifications are valid
  `ActionRecord` payloads. No M0/M1 code emits any of these events.
- **Document components.** `document-keyvalue`, `document-table` and
  `document-totals` come from
  `@shing.wong/sure-store/components/document-*.yaml`. M3 passes them to
  sure-factor through `GenerateOptions.componentDefinition`; they are not in
  sure-factor's catalog.
- **Toolbar shortcuts.** M3 takes toolbar shortcuts from sure-factor 0.6.3's
  `horizontal-icon-menu`.
- **Self-update ownership.** The UI triggers `/__update`; the host owns
  `createSelfUpdater` and the `.old` swap. The core and UI never rename a
  binary themselves. Only the packaged build may apply; a source run refuses
  with `E_UPDATE_SOURCE_CHECKOUT`.
- **PTY and SSH.** PTY is optional `node-pty` plus a `script` fallback. SSH is
  full (`ssh2`). Windows ConPTY is deferred and must report a capability gap
  rather than silently emulating a terminal.
- **Brain.** `BrainPort` plus a deterministic `FakeBrain` are the M1/M2a
  boundary. A real Positronic CLI/HTTP adapter is M4. M2a ships the fake
  runtime; there is still no network adapter.
- **Version map.** M2 is v0.2.0, M3 is v0.3.0, the connection/mouse follow-up
  is v0.3.1, the review remediation is v0.3.2 and M4 is v0.4.0. M2 and the committed M3 scope are complete in
  v0.3.0; v0.3.1 adds the GUI/CLI connection manager and the middle-click
  selection fix. M4 remains the real Positronic adapter, explicit SSH
  host-key trust UX, persistent sessions and federation. `README.md`, this
  document and `session-state` say what is actually implemented.

## Security and supply chain

Local structural scan (external checkout, not part of this repository):

```bash
SURE_SCAN_ROOT=$PWD SUN_DENYLIST=<private-denylist> \
  node <sure-ci-gate-checkout>/scripts/security-check.mjs
node <sure-ci-gate-checkout>/scripts/history-check.mjs
```

CI is authoritative. The workflow is pinned by SHA and runs the full-history
check on every push and pull request.

## Bugfix 2026-12-01 — closed dialogs and duplicate relay output

- **Closed native dialogs.** sure-ui's `.sure-dialog` sets `display:flex`, which
  overrides the browser's `dialog:not([open]) { display:none }`. The paste
  dialogs therefore rendered in normal flow on the login page and capped the
  terminal height. `ui/src/app.css` now pins
  `dialog.sure-dialog:not([open]) { display:none }` and centres an open dialog
  as a fixed, height-bounded layer.
- **Duplicate characters.** `SocketState.sends` stored the per-message `send`
  closure in a `Set`; every client message added another closure, so one PTY
  chunk was emitted once per accumulated message. Sockets now hold one
  `send: Send | null`, panes bind socket ids, and `sendToPane` resolves the
  current sender. A regression test asserts exactly one binary frame after
  several client messages.

## ADR-034 — Code-review remediation for the v0.3.1 audit

**Decision.** The 2026-12-02 review findings are closed in the product tree with
regression tests; generic-component fixes stay upstream. The concrete changes:

- **CSRF and DNS rebinding.** Every mutating `/api/*` route (including login
  and logout) now requires `x-sure-term: 1`, an allowed or absent Origin, and
  `application/json` when a body is present. Every API/update request must
  carry a loopback `Host` (or an explicit `SURE_TERM_ALLOWED_ORIGINS` host).
  `ui/src/main.ts` sends the header on every `api()` call.
- **Child environment.** `pty.ts` builds a child env without
  `SURE_TERM_ADMIN_PASSWORD`, `SURE_TERM_VAULT_PASSPHRASE`,
  `SURE_TERM_ADMIN_EMAIL` or `SURE_TERM_UPDATE_URL`; `TermAuth.create()` deletes
  the bootstrap password from the process env after registering the admin.
- **Availability.** Pane ids are allocated from the lowest free slot in
  `1..255` and released on close/error. PTY/SSH output is chunked to the core's
  `MAX_OUT - 2` limit and the whole handler is guarded; a failing pane closes
  instead of crashing the host. `ScriptHandle` listens for stdin `error`, and
  `SshSessionImpl` listens for stream errors plus a permanent no-op client
  error listener during teardown.
- **OSC 52.** The core decodes into a staging buffer and copies only after full
  validation (a malformed `QUFB!!!=` cannot partially overwrite the clipboard).
  The UI passes the server's base64 through once, deduplicates addon/WS events,
  and calls `writeClipboard` for `52:c`. The addon ignores `?`, supports
  `cp`/`pc`/empty selectors and caps the payload.
- **Forms.** The generated renderer's attribute-only `value` is followed by a
  live `.value` sync for `<select>`, `<textarea>` and `<input>`; secret fields
  remove their `value` attribute. The key form uses a masked textarea so PEM
  private keys keep newlines and are not truncated at 4096 bytes.
- **E2E truth.** `_poll()` only satisfies a predicate inside the `try`; an
  exception is retried, never treated as a pass. The 15-step matrix was rerun
  and genuinely passes.
- **Packaging and SSH.** `ssh2` is a static literal import; optional native
  `cpu-features` and `sshcrypto.node` are esbuild externals with pure-JS
  fallbacks, so the SEA embeds the SSH client. `noArgsArgs` passes `--port
  8798`, and `defaultCoreWasmPath` resolves the core package's `./wasm` export
  before the monorepo fallback.
- **Host keys and sessions.** A `StoreHostKeyStore` persists fingerprints in
  the settings table; first acceptance pins the key for the connection, host
  names are lowercased, initial SSH bytes are buffered up to 64 KiB, and a
  rejected key maps to `E_SSH_HOST_KEY` on close. Logout revokes all relay
  sockets for the token, closes their panes and locks the vault; every relay
  message re-checks the HTTP session.
- **Vault and shell.** `unlock()` uses async scrypt, zeroizes the key on failure
  and copies plaintext before sealing; unlock is rate-limited after five
  failures. The `script` fallback forces `SHELL=/bin/sh` for the outer
  invocation; CLI key/host helpers lock the vault in `finally`.
- **Core and bridge.** Exit codes reject i32 overflow, `at_buf_append` keeps an
  overflow sticky and only strips `\r` after `\n`, embedded ESC in OSC bodies is
  rejected, resize payload pointers are zero, bounds use `u32`, and
  `copyIntoOut` uses `memory.copy`. The bridge validates pane/size/frame limits
  before growing memory, extends scratch by delta pages, and checks required
  `at_*` exports.
- **CLI/UI/updater.** `--agent -`/`--agent-stdin` read envelopes from stdin and
  argv secrets are rejected; CRLF passphrases, `--no-open`, raw-mode cleanup,
  `E_SCRIPTLET_NOT_FOUND`, prototype-safe agent positionals and the shebang
  mode are fixed. The UI guards pane allocation, replays only the exact stale
  sequence, starts middle-click fallback on mouseup, tracks mouse modes as a
  set, and resets them on reuse. Update checks are wrapped, package detection
  uses `isSea()`, and downloads/applies are single-flight.
- **Defence in depth.** HTML buffer exports carry a CSP and a doctype/meta;
  the print iframe is sandboxed without scripts; the vault passphrase input is
  `autocomplete="off"`; group/footer offsets no longer collide with page
  numbers.

**Limits.** The shell is split into focused modules (`dom`, `http`, `status`,
`table`, `auth-ui`, `clipboard-ui`, `settings-ui`, `connection-manager`,
`update-panel`); `main.ts` remains the pane/relay composition root. WO-22 is
fixed upstream on sure-factor `fix/client-form-value-style` (`5725a8b`) and
sure-wasm-helper `fix/packager-default-port` (`e5112b4`) but those packages are
not published; the product therefore keeps the local post-sync and explicit
`--port` mitigation. The committed E2E matrix is now 18 steps.

### Verification follow-up (v0.3.3)

The v0.3.2 verification report's five regressions are closed: CI fetches full
history and handles the all-zero `before` SHA; exit-code parsing accumulates in
`i64`; `--agent null` is `E_CLI_AGENT`; `addPane` releases its reserved id if
`CoreBridge.open` throws; and the host depends on core `^0.3.3`. The same pass
added permanent PTY-stdin/SSH-client error fallbacks, a host-key first-use
recheck, `u64` core bounds, pre-header frame copies, CoreBridge scratch/export
validation, sanitized updater errors, safer path decoding, print doctype/footer
fixes, proxy-free E2E health checks and dead-import cleanup.

### Verification follow-up 2 (v0.3.4)

Host-key first use now writes through `setIfAbsent` (`INSERT OR IGNORE`) and
re-reads only on a lost race, so two concurrent `accept-new` connections cannot
overwrite each other. The print empty-window branch uses the computed `total`,
and `parseExitCode` checks the 32-bit ceiling after every digit so a 20-digit
input cannot wrap `i64`; `memoryBytes()` widens before multiplying.

### v0.3.5 dependency consumption

The product now resolves `@shing.wong/sure-factor@^0.6.4`, whose generated form
renderer sets `select`/`textarea`/`input` values as properties and handles
style objects; `syncRenderedForm` was reduced to the key textarea's secret
class. `@shing.wong/sure-wasm-helper` remains `^0.1.3` because 0.1.4 is staged,
not live; `sure-pack.json` already passes the explicit UI port. The unit matrix
runs serially (`--test-concurrency=1`) to keep the cold-start package test from
competing with parallel suites; the 350 ms budget is unchanged.

### v0.3.6 helper release

`@shing.wong/sure-wasm-helper@^0.1.4` is now consumed after the staged publish
became live. The explicit `--port 8798` in `sure-pack.json` remains the
deterministic default; `defaultUiPort` is available to other consumers.


### Terminal-first theme choices (v0.3.7)

The theme selector is a list of `ThemeChoice` records rather than bare sure-ui
names. `crt`/`amber`/`green`/`white` reuse the `positronic` stylesheet and set
`data-phosphor` (`theme`/`amber`/`green`/`white`) plus `data-scanlines="true"`
on `.sure-console`; `crt` is the fresh default. Base palettes clear both
attributes. The shell's unlayered surface rules resolve `--console-bg`,
`--console-fg`, `--console-border` and `--console-accent`, and xterm's theme
reads the same tokens, so the terminal and chrome stay in one palette.


### Terminal appearance settings (v0.3.8)

`scripts/generate-client-components.mjs` now also emits a `terminal` form from a
synthetic `terminal_settings` schema (phosphor enum, scanlines enum). The
Settings -> Terminal panel renders that generated `sure-form__*` form, so the
controls stay catalog-owned. Changes update `data-phosphor`/`data-scanlines` on
`.sure-console`, persist in `localStorage`, and repaint xterm through the
`--console-*` tokens. Theme presets reset the two settings; CRT remains the
fresh default.

### Print output has no synthetic rules (v0.3.9)

The printable terminal document keeps the metadata header/footer but removes
`.sure-document__header/footer` rules, `.sure-table__header/cell` borders and
the `sure-table--print thead`. A terminal line is content, not a table row; the
generated document now prints as continuous text. Both `ui/src/print.ts` and
`packages/host-node/src/buffer-export.ts` carry the same print CSS.

### Mobile-safe console (v0.3.12)

The console toolbar is wide by construction: the brand, status and icon strip
have an intrinsic width near 922 px, and the action strip alone is ~715 px.
On Android Chrome the layout viewport was inflated to 746 px while
`visualViewport.width` stayed at 412 px, pushing the theme/settings controls
off-screen and centering the Settings dialog against the inflated width.

`sure-ui@0.3.10` owns the generic responsive rule in the opt-in console block:
`@media (max-width: 960px)` makes `.sure-console__toolbar` wrap and turns
`.sure-console__actions` into a full-width wrapping row, with
`#console-actions .sure-menu` wrapping inside it. The existing
`@media (max-width: 640px)` block still owns the one-column pane collapse, and
the terminal's `@media (max-width: 720px)` block still owns brand hiding and
pane stacking; the three breakpoints are deliberately separate. Console
dialogs get `max-height: calc(100dvh - 1rem)` in the same opt-in block. The
dialog bounds do not live in the shared `mobileLayer`: that block is byte-frozen
across themes by the 0.1.9 lineage proof, while console output is opt-in.

The terminal keeps only product rules. Its unlayered `flex: 0 0 auto` on
`.sure-console__actions` is gated to `@media (width > 960px)` so it cannot
outrank the layered 960 px wrap and cannot fall into a fractional-width gap.
`.sure-menu__popover` anchors at `top: 100%` so it sits below the whole wrapped
menu rather than a fixed 2.35 rem header height. At ≤ 720 px the
`.sure-settings` overrides (`width: 100%`, `max-width: calc(100vw - 2rem)`,
`max-height: calc(100dvh - 2rem)`) are declared after the base rules: media
queries add no specificity, so source order is what makes them win. The
overlay scrolls and `.sure-settings__layout` drops its 24 rem minimum. A
separate `@media (max-height: 40rem)` block applies the same containment to
landscape phones and short windows, which stay wider than 720 px. v0.3.13
moved these rules below the base after review found the original mobile block
was losing on source order, and added the height query because the width query
does not match an 844×390 landscape viewport.

The browser matrix runs each mobile case in a fresh Playwright context using a
reused authenticated storage state, never by resizing the live desktop page.
It asserts at 390×844, 412×783 (the Android emulator's visual viewport),
900×900, 844×390 and 412×340 that `clientWidth` and `visualViewport.width` match the requested
width, `scrollWidth` does not exceed the visual viewport, the theme/settings
controls and the whole action strip stay inside it, the export popover starts
below the menu and fits, the Settings dialog and its close button fit and the
close button dismisses it, and `printf 'MOBILE_%s\n' OK` reaches the active pane.

### Short-viewport settings containment (v0.3.13)

Review of v0.3.12 found the mobile `.sure-settings*` block was declared before
the later unlayered desktop rules with the same selectors. Media queries add no
specificity, so `min-height: 0`, the 0.5 rem overlay padding and the height caps
were dead; portrait tests passed only because 783 px is taller than the 24 rem
(384 px) layout minimum. The block is now after the base rules. A separate
`@media (max-height: 40rem)` query covers landscape phones and short windows
(including 844×390), where the width query does not match. The browser matrix
adds 844×390 and 412×340 cases and asserts the computed `min-height` is `0px`,
the settings body stays inside the dialog, and Close remains reachable. The
same review fixed the `100vh` → `100dvh` cap on native dialogs, replaced the
fractional-width gap between `max-width: 960px` and `min-width: 961px` with
`(width > 960px)`, and reconciled the dependency-floor table.

A verification review found the new E2E containment check itself was measured
after `#settings-close` had hidden the overlay; a `display: none` ancestor
collapses every descendant box to zero, so `bodyBottom <= settingsBottom + 1`
was really `0 <= 1`. The measurement now runs while Settings is open and
asserts both heights are positive. The source-order unit test checks every
`min-height: 0` occurrence instead of only the last one, so the 720 px block
cannot drift back above the base rule unnoticed.

### Single-port relay by default (v0.3.15)

`serve --ui` now serves the API/UI and the WebSocket relay on `--port` (8798)
by default; `--relay-port <n>` is an explicit dual-port opt-in and a colliding
value is a usage error. Same-port tunnels (`ssh -L 8798`,
`adb reverse tcp:8798 tcp:8798`) need no configuration. A different local port
(`ssh -L 9000:127.0.0.1:8798`) needs
`SURE_TERM_ALLOWED_ORIGINS=http://127.0.0.1:9000`; an HTTPS reverse proxy
(`https://term.example.ts.net`) always needs
`SURE_TERM_ALLOWED_ORIGINS=https://term.example.ts.net`, even when the proxy
rewrites `Host`. Single-port is the only supported reverse-proxy mode. See
ADR-016 and ADR-018 for the Host/Origin rules and the non-`Secure` cookie
limitation. `scripts/verify-docs.mjs` now also pins the README and plan status
banners to the `package.json` version, so a stale release banner fails
`npm run verify` instead of reaching review. The test script adds
`--test-timeout=120000 --test-force-exit` because this repository has seen the
known intermittent Linux teardown hang: a file whose tests pass but leaves an
active handle could keep `node --test` waiting indefinitely. A real test hang
now fails in two minutes and a leaked handle cannot stall the run. The CI
currency step peels `github.event.before` to a commit and falls back to
`origin/main` when the object is not in the clone; a force-moved annotated tag
otherwise reports an old tag object that `git diff` cannot resolve.


## ADR-035 — Persistent sessions, headless screen model and local control (M4)

**Decision.** A live session owns a `PtyHandle`/`SshSession`, one bounded
`CoreBridge` (ABI v1 frame/OSC/scriptlet codec) and one lazy-loaded
`@xterm/headless` terminal with `scrollback: 2000`. `@xterm/headless` plus
`@xterm/addon-serialize` is the host-side screen model; the WASM core remains
zero-I/O and does not grow a VT screen emulator. Screen/scrollback stays in
memory only.

**Sessions and ownership.** `SessionManager` keeps stable `ses_<short>` ids.
Each socket owns a `paneId` and an `attachGeneration`; write/resize/close/group
messages are accepted only from the owner and only for the current generation.
A socket drop detaches, keeping the child and emulator alive. Explicit kill,
the detached idle TTL, host shutdown or `apply-update` ends it. Reattach
allocates a fresh pane id, resets the socket's `WriteFence`, notifies the old
viewer and sends a snapshot barrier.

**Snapshot barrier.** `outputSeq` increments only when a chunk is submitted to
`emulator.write`. Attach pauses the source, buffers residual chunks without
submitting them, drains the emulator with an empty write sentinel, captures
`barrierSeq`, serializes (cursor-visibility suffix when hidden), sends
`snapshot-start` / 192 KiB raw chunks / `snapshot-end`, then submits and
forwards only the buffered chunks with new sequences above `barrierSeq`.
Source backpressure uses `pause()`/`resume()` at 256/64 KiB; non-pausable
sources use a bounded 2 MiB coalesced queue and an `output-truncated` status.

**Buffers and screen recall.** `/api/buffer` and export read `buffer.normal`
(trimmed, capped at 2000 lines). `view=screen` reads
`buffer.active.viewportY + y`; `view=scrollback` reads the normal history with
optional `historyOnly`. ANSI recall is escape-safe and capped at 256 KiB with a
reduction ladder; the alternate-screen ANSI view returns `E_BUFFER_ALT_SCREEN`.
`buffer clear` is a 409 while alternate-screen is active. A normal clear also
erases the current viewport (`ESC[2J ESC[H`) so a freshly cleared quiet pane
reports `total: 0`; the shell prompt reappears with the next output.

**Geometry.** `SessionGeometry` carries mode, size, font scale, minimum font
size and `resizable`. Fixed mode ignores client resize with a
`geometry-locked` status. The POSIX `script` fallback is non-resizable: the
emulator is never resized independently, and size changes return
`E_PTY_NOT_RESIZABLE` while font settings remain allowed. Per-host geometry is
stored in `hosts.geometry_json` (schema v2, nullable, forward-only migration).

**Settings/approvals.** Host settings are read from `TermStore.settings` on
every operation, so CLI/GUI changes apply immediately. Detached sessions are
capped by `maxDetachedSessions`; explicit detach over the cap is 429, while an
involuntary disconnect never kills a child. Approvals are keyed by `sessionId`,
survive reattach when `approvalOnDetach = keep`, and are cancelled on kill, exit
or `cancel`.

**Local control.** One host per `SURE_TERM_HOME` is enforced by an atomic
`host.lock` (`wx`, 0600, PID+token). The bound host writes
`host.runtime.json` atomically with its URL, PID and a 32-byte bearer token.
The CLI probes the authenticated loopback health route and never unlinks a live
PID's files. A valid bearer token is checked before body/CSRF handling,
bypasses cookie/`x-sure-term` checks for the local control channel, and is never
accepted from a query or cookie. The complete bearer route list is in the work
order and `server.ts`. One-shot CLI control requests send `Connection: close`
so the process exits promptly after the response. A dedicated `windows-latest`
CI job runs `windows-compat.test.mjs` and the shared control tests to lock the
PowerShell/ComSpec default, the non-pausable queue cap and lock recovery.

## ADR-036 — Multi-tab workspace, per-tab splits and geometry scaling (M4)

**Decision.** The console is a tab workspace, not a fixed 1/2/4 grid.
`@shing.wong/sure-ui@0.4.0` supplies the tab CSS and the zero-DOM
`createTabStore`/`tablistKeyAction` controller; the product owns the split
tree, the pane lifecycle and the snapshot client. The split tree lives in
`ui/src/splits.ts` and is never pushed into sure-ui. A tab holds one tree with
at most four leaves; `horizontal` means side-by-side and `vertical` means
stacked, and ratios clamp to `[0.15, 0.85]`.

**Hidden tabs stay mounted.** Switching tabs never disposes an xterm. Inactive
`.sure-tabs__panel` elements carry `hidden`; activation refits adaptive panes
inside `requestAnimationFrame`, applies fixed geometry/font size, and focuses
the active pane. `.sure-pane.is-active` is set only for the focused pane in the
active tab, so DOM selectors have exactly one focus target.

**Snapshot reassembly.** `attach` sends `snapshot-start` / chunks /
`snapshot-end` before the HTTP response. `SnapshotAssembler` keys chunks by
`snapshotId`, accepts out-of-order indices, handles `totalChunks = 0`, and
buffers post-barrier binary frames per pane (64 KiB cap). The pane is registered
by `sessionId` before `attach`; a create-with-socket pane is registered as the
FIFO pending create so its early snapshot is not dropped. Snapshot bytes are
written after `terminal.reset()`, then buffered binary frames are flushed; a
truncated snapshot raises a non-intrusive toast.

**Activity is not `dirty`.** `TabRecord.dirty` is reserved for unsaved modal/
form state because it drives `snapshot().hasDirty` and `beforeunload`.
Background terminal output uses the `badge`/`status` fields (`•`, `!`), and a
non-zero OSC 133:D sets the tab status to `error`.

**Geometry scaling.** Fixed geometry is a font-size change, never a CSS
`transform: scale(...)`: xterm mouse hit-testing must stay exact. Fixed panes
resize the terminal to the host's `cols × rows`, size the terminal host to the
computed content box and let `.sure-pane__scroll` provide native scrollbars.
`fit-floor` picks the largest integer font size in `[minFontPx, baseFontPx]`
that fits both axes and clamps at `minFontPx`.

**Close policy.** Closing a tab or split with a running session opens
Kill/Detach/Cancel. A multi-session detach pre-flights the detached-session cap;
if a concurrent detach still returns `429 E_SESSION_LIMIT`, the already
detached panes are removed from the tree, the remaining live panes stay open,
and the tab close is vetoed. No session is silently lost.

**Persistence and reattach.** `localStorage["sure-agent-term.tabs.v1"]` stores
`{ version: 1, activeId, tabs }`; each tab meta stores `{ tree,
activePaneKey }` with no scrollback and no secrets. On relay ready the client
fetches `GET /api/sessions` once, reattaches live ids, marks missing ids
`session ended` with a one-click Restart shell, and starts only panes that were
never started. A tab is never destroyed because its host session vanished.

**Settings wire shape.** `GET /api/settings` returns camelCase
`HostSettings`; `PUT /api/settings` accepts only the canonical dot keys
(`session.*`, `terminal.geometry.*`). The UI parses camelCase and maps back with
`toHostSettingsPayload`; the round-trip is covered by a test. `POST /api/hosts`
validates an optional `geometry` object with the same policy and stores it in
`hosts.geometry_json`; `POST /api/sessions` inherits it when no explicit
geometry is given.

**Keybindings.** `Alt+Shift+T/W/]/[/1..9/D/E` are global when focus is not in a
text field or modal. Arrow keys inside `.xterm` always belong to the PTY; the
`Alt+Arrow` split-focus binding fires only when focus is on the tab strip, a
pane header or a split divider. The tab strip owns WAI-ARIA roving tabindex and
`tablistKeyAction`.

**v0.4.1 fix.** A tab close must dispose its panes from a record captured
before `tabStore.close()` removes it; relying on `tabStore.get()` afterwards
leaked every xterm/addon and left a zombie pane that made
Settings → Sessions → Attach a no-op. `disposeTab` now accepts the closing
record (with the rendered tree as fallback), `openDetachedSession` drops an
orphan pane before attaching a fresh one, and the detach-cap pre-flight uses
`parseHostSettings`. A rebind also resets the client's per-pane write
sequencer to match the host fence, so a recycled pane id cannot drop the first
keystrokes of a reattached session. The browser matrix now proves Detach→Attach
without a reload, host-defaults Save, and the alternate-screen ANSI 409 on the
authoritative `/api/sessions/:id/screen` route.
