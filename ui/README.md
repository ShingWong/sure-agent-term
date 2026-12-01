# UI — M3 plan

This directory is intentionally empty of implementation in M0/M1. The CRT
console is M3 (v0.3.0). Do not add HTML or a terminal emulator in this
milestone; the core and its contract come first.

## Target

- **Terminal surface:** `@xterm/xterm` 6 with `@xterm/addon-fit` 0.11 per pane.
- **Addon:** `SureAgentAddon` lives in this repository. It renders agent
  metadata, command status and OSC 133 boundaries on top of xterm. It does not
  fork xterm or add product logic to a generic package.
- **Console layer:** a CRT-styled console around the pane tree, built from
  `@shing.wong/sure-ui` primitives plus `sure-state`, `sure-store`,
  `sure-factor`, `sure-gentic` and `sure-document`.
- **Panes:** a tree of terminal panes with focus, split, resize and close.
  Keyboard behaviour is the contract in `../docs/keybindings.md`; implement it
  rather than inventing bindings.
- **Document components:** `document-keyvalue`, `document-table` and
  `document-totals` come from
  `@shing.wong/sure-store/components/document-*.yaml` and are passed to
  sure-factor via `GenerateOptions.componentDefinition`. They are not in
  sure-factor's catalog.
- **Toolbar shortcuts:** use sure-factor 0.6.3 `horizontal-icon-menu`.
- **State:** sure-state 0.1.10's event bus is the closed union
  `action | error | slow | sync | push`; auth denial is `error` with
  `kind: "auth:denied"`. Buffer and command notifications are `ActionRecord`
  payloads.
- **Updates:** the UI triggers `/__update`; the host owns `createSelfUpdater`
  and the `.old` swap. The UI never renames a binary.

## Non-goals for M3

- No PTY implementation in the browser. The host owns processes.
- No SSH or vault UI before their host ports are real.
- No real brain adapter. The deterministic `FakeBrainPort` is enough for UI
  development.
- No product logic in `sure-ui`, `sure-store`, `sure-factor` or xterm.

## Gate for M3

Playwright E2E (M4) covers launch, split, type, resize, copy/paste, approve/deny,
reconnect and shutdown. The cold-start gate continues to use the host CLI and
keeps the 350 ms median budget.
