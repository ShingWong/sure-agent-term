// SPDX-License-Identifier: MIT
// SureAgentAddon: the product-owned xterm addon for sure-agent-term.
//
// It registers OSC 133 (command boundaries) and OSC 52 (clipboard) handlers on
// the terminal and forwards structured events to the shell. It does not fork
// xterm, owns no terminal state and has no runtime dependency: the only import
// is type-only, so the browser bundle contains just this file.

import type { IDisposable, ITerminalAddon, Terminal } from "@xterm/xterm";

export type AgentOscKind = "133:A" | "133:B" | "133:C" | "133:D" | "52:c" | "52:p";

export interface AgentOscEvent {
  readonly kind: AgentOscKind;
  /** The OSC payload after the numeric selector (UTF-8), never interpreted. */
  readonly payload: string;
  /** OSC 133 D exit status when the payload carries a valid integer. */
  readonly exitCode?: number;
}

export interface SureAgentAddonOptions {
  /** Called for every handled OSC 133/52 sequence on this terminal. */
  readonly onOsc?: (event: AgentOscEvent) => void;
  /** Reports DEC mouse-tracking mode changes so the shell can show a hint. */
  readonly onMouseMode?: (active: boolean) => void;
}

const OSC_133 = 133;
const OSC_52 = 52;
const MOUSE_TRACKING_MODES = new Set([1000, 1002, 1003]);
const MAX_OSC52_PAYLOAD = 512 * 1024;

type CsiParams = readonly (number | number[])[];

function splitOnce(value: string, separator: string): [string, string] {
  const at = value.indexOf(separator);
  if (at < 0) return [value, ""];
  return [value.slice(0, at), value.slice(at + 1)];
}

function parseExitCode(value: string): number | undefined {
  if (!/^-?\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/**
 * Implement `ITerminalAddon` and consume OSC 133/52 so xterm does not apply
 * clipboard policy on its own. The shell decides what a copy event means; the
 * addon only reports the selector and payload, and M3b-1 performs the clipboard
 * routing.
 */
export class SureAgentAddon implements ITerminalAddon {
  readonly #options: SureAgentAddonOptions;
  #terminal: Terminal | null = null;
  #disposables: IDisposable[] = [];
  readonly #mouseModes = new Set<number>();

  constructor(options: SureAgentAddonOptions = {}) {
    this.#options = options;
  }

  get active(): boolean {
    return this.#terminal !== null;
  }

  activate(terminal: Terminal): void {
    if (this.#terminal !== null) {
      throw new Error("SureAgentAddon is already active");
    }
    this.#terminal = terminal;
    this.#disposables.push(
      terminal.parser.registerOscHandler(OSC_133, (data) => this.#on133(data)),
    );
    this.#disposables.push(
      terminal.parser.registerOscHandler(OSC_52, (data) => this.#on52(data)),
    );
    this.#disposables.push(
      terminal.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) =>
        this.#onMouseMode(params, true),
      ),
    );
    this.#disposables.push(
      terminal.parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) =>
        this.#onMouseMode(params, false),
      ),
    );
  }

  dispose(): void {
    for (const disposable of this.#disposables.splice(0)) {
      try {
        disposable.dispose();
      } catch {
        // A terminal that is already disposed must not fail addon teardown.
      }
    }
    this.#terminal = null;
  }

  #emit(event: AgentOscEvent): boolean {
    try {
      this.#options.onOsc?.(event);
    } catch {
      // A shell callback must never break terminal parsing.
    }
    return true;
  }

  /** Clear tracking when a pane is reset/reused, and report the change. */
  resetMouseMode(): void {
    const wasActive = this.#mouseModes.size > 0;
    this.#mouseModes.clear();
    if (wasActive) {
      try {
        this.#options.onMouseMode?.(false);
      } catch {
        // A shell callback must never break terminal parsing.
      }
    }
  }

  /**
   * Watch DEC private mode set/reset for mouse tracking (1000/1002/1003).
   * Return false so xterm still applies the mode; the shell only needs to
   * know that a plain drag now belongs to the application, not to selection.
   */
  #onMouseMode(params: CsiParams, enabled: boolean): boolean {
    const wasActive = this.#mouseModes.size > 0;
    for (const param of params) {
      const modes = Array.isArray(param) ? param : [param];
      for (const mode of modes) {
        if (!MOUSE_TRACKING_MODES.has(mode)) continue;
        if (enabled) this.#mouseModes.add(mode);
        else this.#mouseModes.delete(mode);
      }
    }
    const active = this.#mouseModes.size > 0;
    if (active !== wasActive) {
      try {
        this.#options.onMouseMode?.(active);
      } catch {
        // A shell callback must never break terminal parsing.
      }
    }
    return false;
  }

  #on133(data: string): boolean {
    const marker = data.slice(0, 1);
    if (marker !== "A" && marker !== "B" && marker !== "C" && marker !== "D") {
      return false;
    }
    const rest = data.length > 1 && data[1] === ";" ? data.slice(2) : "";
    if (marker === "D") {
      const [code] = splitOnce(rest, ";");
      const exitCode = parseExitCode(code);
      return this.#emit({
        kind: "133:D",
        payload: rest,
        ...(exitCode === undefined ? {} : { exitCode }),
      });
    }
    return this.#emit({ kind: `133:${marker}` as AgentOscKind, payload: rest });
  }

  #on52(data: string): boolean {
    const [selector, payload] = splitOnce(data, ";");
    // '?' is a query, not a value; never base64-decode it.
    if (payload === "?") return false;
    if (payload.length > MAX_OSC52_PAYLOAD) return false;
    if (selector === "" || selector === "c") {
      return this.#emit({ kind: "52:c", payload });
    }
    if (selector === "p") return this.#emit({ kind: "52:p", payload });
    if (selector === "cp" || selector === "pc") {
      const clipboard = this.#emit({ kind: "52:c", payload });
      const primary = this.#emit({ kind: "52:p", payload });
      return clipboard && primary;
    }
    return false;
  }
}
