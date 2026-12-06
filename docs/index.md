# Documentation index

Public contract and design record for `@shing.wong/sure-agent-term`.

- [README](../README.md) — what the project is, package status and commands.
- [Design and decisions](design.md) — ADR-001…ADR-036: scope, AssemblyScript
  core, PTY strategy, brain boundary, CRT UI, security, buffer policy, SQLite
  store/sure-store, vault, auth, fencing, PTY/script, SSH host keys, fake
  brain, server API, cookie/Origin auth, WebSocket protocol, pane lifecycle,
  the CLI/agent envelope, SEA packaging, the update boundary, versioning, the
  M3a UI build/shell/WebSocket client, the M3b-1 live buffer/clipboard/print,
  the M3b-2 approval API, generated CRUD/settings UI and updater panel, the
  M3c real-host browser matrix (ADR-031), the M4 persistent-session manager
  (ADR-035) and the M4 multi-tab splits & geometry control (ADR-036).
- [Error codes](errors.md) — every `E_*` code, its owner, HTTP status and
  recovery, including the CLI, update and packaging codes.
- [WASM ABI v1](abi.md) — exact `sure_*` exports, low-level test exports, frame
  format, memory rules and the import policy.
- [Keybindings](keybindings.md) — the console, tab, split and clipboard
  key contract.
- [Plan](plan-agent-term.md) — M0–M4 delivery record (v0.4.1), the M5
  roadmap and the post-M4 Android track; federation and the explicit SSH
  host-key UX remain planned.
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
- M0 + M1 + M2 + M3 + M4 (v0.4.1) are implemented, including the committed
  Playwright matrix, persistent sessions, the multi-tab workspace and per-tab
  splits. M5 (real Positronic federation and the explicit SSH host-key trust
  UX, v0.5.0) is planned, not claimed. A standalone Android APK is planned for
  the post-M4 Android track delivered through `sure-android-helper`; offline
  PWA support remains deferred to `1.0`.
- The SEA embeds `node-pty`'s runtime JS and platform native prebuilds as
  assets and extracts them on launch, so packaged Linux and Windows builds have
  native PTY/ConPTY support; it falls back to the POSIX `script` PTY or
  `E_PTY_UNAVAILABLE` when unavailable.
