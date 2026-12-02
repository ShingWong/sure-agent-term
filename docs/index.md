# Documentation index

Public contract and design record for `@shing.wong/sure-agent-term`.

- [README](../README.md) — what the project is, package status and commands.
- [Design and decisions](design.md) — ADR-001…ADR-026: scope, AssemblyScript
  core, PTY strategy, brain boundary, CRT UI, security, buffer policy, SQLite
  store/sure-store, vault, auth, fencing, PTY/script, SSH host keys, fake
  brain, server API, cookie/Origin auth, WebSocket protocol, pane lifecycle,
  the CLI/agent envelope, SEA packaging, the update boundary, versioning and
  the M3a UI build/shell/WebSocket client.
- [Error codes](errors.md) — every `E_*` code, its owner, HTTP status and
  recovery, including the CLI, update and packaging codes.
- [WASM ABI v1](abi.md) — exact `sure_*` exports, low-level test exports, frame
  format, memory rules and the import policy.
- [Keybindings](keybindings.md) — the console key contract for M3.
- [Plan](plan-agent-term.md) — M0–M4 roadmap and the re-scope; M2 is complete
  and M3a is the delivered shell.
- [Session state](../session-state) — phase, decisions, commands and results.

The core is zero-I/O and has no product dependencies. See `AGENTS.md` at the
repository root for the rules that keep it that way.

## Support policy

- Node.js `>=22` for the host, CLI and gates.
- AssemblyScript 0.28.x for the core; raw WASM bindings.
- MIT licensed; all first-party files carry an SPDX header.
- M0 + M1 + M2 + M3a (v0.2.0) are implemented. M3b/M3c (clipboard, print,
  CRUD, updater UI, full Playwright) and M4 (federation/E2E) are planned, not
  claimed.
- The SEA ships `node-pty` as an external optional dependency and falls back to
  the POSIX `script` PTY; a bundled native addon is a follow-up.
