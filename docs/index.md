# Documentation index

Public contract and design record for `@shing.wong/sure-agent-term`.

- [README](../README.md) — what the project is, package status and commands.
- [Design and decisions](design.md) — ADR-001…ADR-031: scope, AssemblyScript
  core, PTY strategy, brain boundary, CRT UI, security, buffer policy, SQLite
  store/sure-store, vault, auth, fencing, PTY/script, SSH host keys, fake
  brain, server API, cookie/Origin auth, WebSocket protocol, pane lifecycle,
  the CLI/agent envelope, SEA packaging, the update boundary, versioning, the
  M3a UI build/shell/WebSocket client, the M3b-1 live buffer/clipboard/print and
  the M3b-2 approval API, generated CRUD/settings UI and updater panel, and
  the M3c real-host browser matrix (ADR-031).
- [Error codes](errors.md) — every `E_*` code, its owner, HTTP status and
  recovery, including the CLI, update and packaging codes.
- [WASM ABI v1](abi.md) — exact `sure_*` exports, low-level test exports, frame
  format, memory rules and the import policy.
- [Keybindings](keybindings.md) — the console key contract for M3.
- [Plan](plan-agent-term.md) — M0–M4 roadmap and the re-scope; M2 and the
  committed M3 scope (including M3c) are delivered; M4 is next.
- [Mobile console plan](plan-mobile-console.md) — approved v0.3.12 work:
  `sure-ui@0.3.10` compact toolbar wrap plus terminal CSS/E2E.
- [Phase 0 spike](phase0-spike.md) — headless emulator, backpressure,
  snapshot-barrier, tmux and SEA measurements; **GO** for Order 2.
- [Browser matrix](../e2e/README.md) — install, `PYTHONPATH`, the pinned CI
  checkout, the seams and the exact assertions.
- [Session state](../session-state) — phase, decisions, commands and results.

The core is zero-I/O and has no product dependencies. See `AGENTS.md` at the
repository root for the rules that keep it that way.

## Support policy

- Node.js `>=22` for the host, CLI and gates.
- AssemblyScript 0.28.x for the core; raw WASM bindings.
- MIT licensed; all first-party files carry an SPDX header.
- M0 + M1 + M2 + M3 (v0.3.0) are implemented, including the committed
  Playwright matrix. v0.3.1 adds the GUI/CLI connection manager and the mouse
  selection fix; v0.3.2 closes the independent review findings. M4 (real
  Positronic adapter, explicit SSH host-key trust UX and federation) is
  planned, not claimed.
- The SEA ships `node-pty` as an external optional dependency and falls back to
  the POSIX `script` PTY; a bundled native addon is a follow-up.
