# Design and decisions

This document records the decisions that shape M0 and M1 and constrain M2–M4.
It is part of the contract: changing an interface requires changing this file
in the same commit.

## ADR-001 — Scope is M0 + M1, and later milestones are explicit

**Decision.** This repository ships the foundation (M0) and the zero-I/O core
with A1 tests (M1). The host, UI and federation arrive in M2–M4.

**Consequences.**

- `packages/host-node` exports interfaces only. It contains no PTY, SSH, vault
  or brain implementation.
- `packages/cli` answers `--version` only. It does not serve, spawn or connect.
- `ui/README.md` describes the M3 plan. There is no HTML implementation.
- No document, badge or package description claims that M2–M4 work.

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

**Decision.** M2 will attempt `node-pty` first and fall back to a POSIX
`script` process when the native addon is unavailable or cannot load. Windows
without ConPTY support reports `E_PTY_UNAVAILABLE`; there is no silent
emulation.

**Consequences.**

- `node-pty` is a dependency but is never required for the core or the A1
  tests. Its absence is a host capability, not a build failure.
- The fallback uses `script -q -c <command> /dev/null` and documents the
  differences (resize is best-effort, exit status is forwarded) in M2.
- PTY output is framed by the host with the 0x00 data frame. The core never
  sees a file descriptor.

## ADR-004 — Brain boundary is a port, not a dependency

**Decision.** The brain is reached through `BrainPort` with
`ingestTurn(turn)` and `querySiblings(query)`. M2 provides a CLI adapter and a
deterministic fake; no network implementation belongs in the core.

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

`node-pty` `^1.1.0` and `ssh2` `^1.17.0` are host dependencies for M2; they are
installed but not imported by the core or the A1 tests.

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
- **Brain.** `BrainPort` plus a deterministic `FakeBrainPort` are the M1/M2
  boundary. A real Positronic CLI/HTTP adapter is M4. Only types/docs exist in
  M1; there is no host runtime.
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
