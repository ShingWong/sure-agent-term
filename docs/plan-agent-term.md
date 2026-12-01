# Plan: M0–M4

**Delivery status (0.1.0):** M0, M1 and M2a are implemented and green. M2b is
v0.2.0, M3 is v0.3.0 and M4 is v0.4.0. Nothing in the M2b–M4 sections is
implemented in this tree.

The original work order described a terminal with a full host, CRT UI and brain
federation. This delivery is deliberately re-scoped: the zero-I/O core and its
contract are built and tested first; side effects come later.

## M0 — Foundation (done)

Delivered:

- `git init -b main`, MIT licence (2026 Shing Wong / Project Sure), root
  workspace manifest.
- `AGENTS.md`, `README.md` and the docs contract.
- Pinned security gate workflow plus a Node 22 CI workflow.
- `githooks/pre-commit`, `scripts/verify-docs.mjs` (orphan links and `--base`
  currency mapping).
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

### M2b-2 — CLI, update and packaging (planned)

- CLI bytes beyond `--version`: serve, attach, session commands and the
  packaged loopback host.
- Persistent sessions, persistent SSH host-key storage, `/__update` and SEA
  packaging; bump the package/version to 0.2.0.
- Replace the bench fixture with the real CLI; the 350 ms budget does not move.

Exit criteria: a local shell runs in a pane through the host; a missing
`node-pty` falls back or reports `E_PTY_UNAVAILABLE`; no secret is logged;
cold-start gate still passes. M2b-1 meets the server and relay half; M2b-2
meets the CLI and packaging half.

## M3 — CRT console UI (v0.3.0)

Planned:

- xterm + fit addon per pane, `SureAgentAddon` in this repository.
- Console layer, pane tree, focus and resize driven by
  [keybindings.md](keybindings.md).
- CRT theme over the shared Sure UI primitives; no forked generic components.
- OSC 52 clipboard mirroring only after a user gesture.
- Accessibility: command palette action for every binding.

Exit criteria: keyboard-only pane management, copy/paste, scrollback search,
live resize and a visible agent console; no product logic added to generic
packages.

## M4 — Federation, SSH and end-to-end proof (v0.4.0)

Planned:

- Brain federation through `BrainPort`, sibling queries, session summaries.
- SSH panes and host-key trust UX.
- Playwright E2E for launch, split, type, resize, copy/paste, approve/deny,
  reconnect and shutdown.
- Packaging: SEA binary including core and UI; update/rollback follows the
  Sure helper pattern.

Exit criteria: E2E green in CI, packaged binary runs without a checkout, full
history scan passes, and the cold-start median is still at or below 350 ms.

## Re-scope rules

- M0/M1 must never depend on M2–M4 to pass a gate.
- A later milestone may add ABI exports. Changing an existing export, frame
  header or return-code meaning requires ABI v2 and a migration note.
- Skeletons may grow into implementations, but an interface is not a claim:
  README and session state must say which milestone is real.
