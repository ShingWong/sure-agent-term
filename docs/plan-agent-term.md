# Plan: M0–M4

**Delivery status (0.1.0):** M0 and M1 are implemented and green; M2 is
v0.2.0, M3 is v0.3.0 and M4 is v0.4.0. Nothing in the M2–M4 sections is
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

Planned:

- `PtyPort` implementation: `node-pty` first, `script` fallback, resize,
  exit status, backpressure using the bounded buffer rejection.
- `SshPort`: `ssh2` sessions, host-key policy, no credential logging.
- `VaultPort`: encrypted local store; lock/unlock; no plaintext fallback.
- `BrainPort`: CLI adapter and deterministic fake; `ingestTurn`,
  `querySiblings`.
- Wire the core: feed terminal bytes as 0x00 frames, decode resize/group,
  drain effects (new ABI-compatible kinds), forward OSC 133/52.
- CLI beyond `--version`: serve, attach, session commands.
- Bench fixture replaced by the real CLI; the 350 ms budget does not move.

Exit criteria: a local shell runs in a pane through the host; a missing
`node-pty` falls back or reports `E_PTY_UNAVAILABLE`; no secret is logged;
cold-start gate still passes.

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
