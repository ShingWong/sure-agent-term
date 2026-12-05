// SPDX-License-Identifier: MIT
// Shared pane shape. Separated from main.ts so the connection manager, the
// session client and the clipboard UI can agree on one type without importing
// the browser shell at runtime.

import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";

import type { SureAgentAddon } from "./sure-agent-addon";
import type { ConnectionTarget, SessionGeometry } from "./settings";

export interface PaneState {
  readonly paneKey: string;
  sessionId: string | null;
  /** The relay pane id; changes on every attach until snapshot-start binds it. */
  relayPaneId: number | null;
  readonly terminal: Terminal;
  readonly fit: FitAddon;
  readonly addon: SureAgentAddon;
  readonly element: HTMLElement;
  readonly header: HTMLElement;
  readonly scroll: HTMLElement;
  readonly terminalHost: HTMLElement;
  readonly label: HTMLElement;
  readonly status: HTMLElement;
  readonly mouse: HTMLElement;
  readonly geometryBadge: HTMLElement;
  readonly reattach: HTMLButtonElement;
  target: ConnectionTarget;
  exited: boolean;
  disposed: boolean;
  allocating: boolean;
  opened: boolean;
  /** A fresh tab pane that should start a session once the relay is ready. */
  awaitingStart: boolean;
  mouseReporting: boolean;
  mouseHintShown: boolean;
  geometry: SessionGeometry | null;
  lastCols: number;
  lastRows: number;
  sentCols: number;
  sentRows: number;
}
