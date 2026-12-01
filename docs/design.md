# Design and decisions

This document records the decisions that shape M0, M1 and M2a and constrain
M2b–M4. It is part of the contract: changing an interface requires changing this
file in the same commit.

## ADR-001 — Scope is M0, M1 and the M2a host foundation

**Decision.** This repository ships the foundation (M0), the zero-I/O core with
A1 tests (M1) and the host-side security and port foundation (M2a). The CLI
server, WebSocket relay, `/__update`, SEA packaging and cold gate replacement
are M2b; the UI and federation are M3–M4.

**Consequences.**

- `packages/host-node` now implements `TermStore`, `Vault`, `TermAuth`,
  `WriteFence`, `createPtyPort`, `createSshPort` and `FakeBrain` behind the
  existing port interfaces.
- `packages/cli` still answers `--version` only. It does not serve, spawn or
  connect; there is no HTTP or WebSocket surface in M2a.
- `ui/README.md` describes the M3 plan. There is no HTML implementation.
- No document, badge or package description claims that M2b–M4 work.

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
`SureAgentAddon`; product logic stays out of the generic packages.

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
  session out**; clients must log in again. Persistent sessions, cookies and
  the WebSocket handshake are M2b.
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
  ConPTY emulation in M2a.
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

## M2a boundary

Implemented in M2a: store, vault, auth, fencing, PTY, SSH and fake brain, plus
their suites. Not implemented: HTTP/WebSocket server, `/__update`, SEA
packaging, cold-gate replacement, persistent sessions, persistent host-key
store, ProxyJump and the real brain adapter. Those are M2b and M4.

## Dependency floors (M0/M1)


The workspace pins these minimums. A lower version is not supported, and a
major bump requires a decision note and a full gate run.

| Dependency | Floor |
| --- | --- |
| `@shing.wong/sure-wasm-helper` | `^0.1.3` |
| `@shing.wong/sure-ui` | `^0.3.9` |
| `@shing.wong/sure-factor` | `^0.6.3` |
| `@shing.wong/sure-store` | `^0.4.1` |
| `@shing.wong/sure-state` | `^0.1.10` |
| `@shing.wong/sure-document` | `^0.1.0` |
| `@xterm/xterm` | `^6.0.0` |
| `@xterm/addon-fit` | `^0.11.0` |
| `assemblyscript` | `^0.28.21` |

`node-pty` `^1.1.0` and `ssh2` `^1.17.0` are host dependencies for M2a and are
installed but never imported by the core or the A1 tests. `ssh2` has no bundled
type declarations, so the host imports it behind its own minimal client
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
  binary themselves.
- **PTY and SSH.** PTY is optional `node-pty` plus a `script` fallback. SSH is
  full (`ssh2`). Windows ConPTY is deferred and must report a capability gap
  rather than silently emulating a terminal.
- **Brain.** `BrainPort` plus a deterministic `FakeBrain` are the M1/M2a
  boundary. A real Positronic CLI/HTTP adapter is M4. M2a ships the fake
  runtime; there is still no network adapter.
- **Version map.** M2 is v0.2.0, M3 is v0.3.0 and M4 is v0.4.0. M0/M1 do not
  claim any of them; `README.md`, this document and `session-state` say what is
  actually implemented.

## Security and supply chain

Local structural scan (external checkout, not part of this repository):

```bash
SURE_SCAN_ROOT=$PWD SUN_DENYLIST=<private-denylist> \
  node <sure-ci-gate-checkout>/scripts/security-check.mjs
node <sure-ci-gate-checkout>/scripts/history-check.mjs
```

CI is authoritative. The workflow is pinned by SHA and runs the full-history
check on every push and pull request.
