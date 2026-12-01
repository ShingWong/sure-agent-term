# Documentation index

Public contract and design record for `@shing.wong/sure-agent-term`.

- [README](../README.md) — what the project is, package status and commands.
- [Design and decisions](design.md) — ADR-001…ADR-020: scope, AssemblyScript
  core, PTY strategy, brain boundary, CRT UI, security, buffer policy, SQLite
  store/sure-store, vault, auth, fencing, PTY/script, SSH host keys, fake
  brain, server API, cookie/Origin auth, WebSocket protocol and pane lifecycle.
- [Error codes](errors.md) — every `E_*` code, its owner and the recovery.
- [WASM ABI v1](abi.md) — exact `sure_*` exports, low-level test exports, frame
  format, memory rules and the import policy.
- [Keybindings](keybindings.md) — the console key contract for M3.
- [Plan](plan-agent-term.md) — M0–M4 roadmap and the re-scope.
- [Session state](../session-state) — phase, decisions, commands and results.

The core is zero-I/O and has no product dependencies. See `AGENTS.md` at the
repository root for the rules that keep it that way.

## Support policy

- Node.js `>=22` for the host, CLI and gates.
- AssemblyScript 0.28.x for the core; raw WASM bindings.
- MIT licensed; all first-party files carry an SPDX header.
- M0 + M1 + M2a + M2b-1 are implemented. M2b-2–M4 are planned, not claimed.
