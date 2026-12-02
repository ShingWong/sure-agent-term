// SPDX-License-Identifier: MIT
// Pure clipboard state and routing for the M3b-1 console. Nothing here touches
// the DOM, navigator.clipboard or timers, so Node can test every decision
// without a browser. The shell performs the actual Clipboard API calls.

export type ClipboardTarget = "primary" | "clipboard";
export type OscClipboardKind = "52:c" | "52:p";

/** PRIMARY and CLIPBOARD are independent strings until a mode mirrors them. */
export class ClipboardState {
  #primary = "";
  #clipboard = "";
  #syncPrimaryToClipboard = false;

  get primary(): string {
    return this.#primary;
  }

  get clipboard(): string {
    return this.#clipboard;
  }

  get syncPrimaryToClipboard(): boolean {
    return this.#syncPrimaryToClipboard;
  }

  /** PuTTY mode: a selection also becomes the system clipboard value. */
  setSyncPrimaryToClipboard(value: boolean): void {
    this.#syncPrimaryToClipboard = value;
  }

  get(target: ClipboardTarget): string {
    return target === "primary" ? this.#primary : this.#clipboard;
  }

  write(target: ClipboardTarget, text: string): string {
    if (target === "primary") this.#primary = text;
    else this.#clipboard = text;
    return text;
  }

  writeOsc(kind: OscClipboardKind, text: string): ClipboardTarget {
    const target = oscTarget(kind);
    this.write(target, text);
    return target;
  }

  /** Mouse/xterm selection always updates PRIMARY; PuTTY mode mirrors it. */
  select(text: string): void {
    this.#primary = text;
    if (this.#syncPrimaryToClipboard) this.#clipboard = text;
  }
}

export function oscTarget(kind: OscClipboardKind): ClipboardTarget {
  return kind === "52:p" ? "primary" : "clipboard";
}

/**
 * Decode the OSC 52 base64 payload as UTF-8. `null` means the sequence is
 * malformed: the caller keeps the previous value rather than clearing it.
 */
export function decodeOsc52Payload(payload: string): string | null {
  let binary: string;
  try {
    binary = globalThis.atob(payload);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** True when the text contains any newline, including a trailing one. */
export function isMultiline(text: string): boolean {
  return /[\r\n]/.test(text);
}

/** Multi-line paste needs an explicit confirmation unless remembered. */
export function needsPasteConfirmation(text: string, confirmed: boolean): boolean {
  return !confirmed && isMultiline(text);
}

/** NUL bytes never belong in terminal input. xterm handles CR/LF bracketing. */
export function sanitisePaste(text: string): string {
  return text.replace(/\u0000/g, "");
}

/**
 * Choose the text for a middle-click paste. Chromium on Linux supplies the
 * native PRIMARY payload in the paste event, while OSC 52 `p` only exists in
 * the shell buffer. Prefer the browser payload and fall back to the shell
 * PRIMARY so both mouse selections and remote OSC 52 primary work.
 */
export function middlePasteText(nativeText: string, primary: string): string {
  return nativeText.length > 0 ? nativeText : primary;
}

/** A short, textContent-only summary for the paste confirmation dialog. */
export function pasteSummary(text: string): string {
  const lines = text.split(/\r\n|\r|\n/);
  const lineCount = text.length === 0 ? 0 : lines.length;
  return `${lineCount} line${lineCount === 1 ? "" : "s"}, ${text.length} character${text.length === 1 ? "" : "s"}`;
}

export type ConsoleKeyAction =
  | "copy-smart"
  | "copy-selection"
  | "paste-clipboard"
  | "copy-whole"
  | "clear"
  | "export"
  | "print-screen"
  | "print-buffer"
  | "open-approvals"
  | null;

export interface KeyLike {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly metaKey?: boolean;
}

/**
 * Map the M3b-1 console key contract. `Ctrl` also accepts `Meta` for the
 * clipboard bindings on macOS, per docs/keybindings.md. Plain control keys
 * (including Ctrl+C with no selection) are not intercepted here; the shell
 * decides the smart-copy fallback.
 */
export function consoleKeyAction(input: KeyLike): ConsoleKeyAction {
  const key = input.key.toLowerCase();
  const ctrl = input.ctrlKey || input.metaKey === true;
  if (key === "insert" && input.shiftKey && !ctrl && !input.altKey) {
    return "paste-clipboard";
  }
  if (!ctrl) return null;
  if (input.altKey) {
    return key === "p" && !input.shiftKey ? "print-buffer" : null;
  }
  if (key === "c") {
    // Cmd+C on macOS is always a copy gesture, never a SIGINT. With no
    // selection it is a no-op, not \x03.
    if (input.metaKey === true && input.ctrlKey !== true) return "copy-selection";
    return input.shiftKey ? "copy-selection" : "copy-smart";
  }
  if (key === "r" && input.shiftKey) return "open-approvals";
  if (key === "v" && input.shiftKey) return "paste-clipboard";
  if (key === "a" && input.shiftKey) return "copy-whole";
  if (key === "l" && input.shiftKey) return "clear";
  if (key === "e" && input.shiftKey) return "export";
  if (key === "p" && input.shiftKey) return "print-screen";
  return null;
}

/** The LAN-HTTP fallback decision, kept pure for tests. */
export function clipboardReadStrategy(
  scope: { readonly navigator?: { readonly clipboard?: { readonly readText?: unknown } } } | null | undefined,
): "clipboard" | "textarea" {
  const clipboard = scope?.navigator?.clipboard;
  return typeof clipboard?.readText === "function" ? "clipboard" : "textarea";
}

/** The same decision for writes; a missing API uses a local copy fallback. */
export function clipboardWriteStrategy(
  scope: { readonly navigator?: { readonly clipboard?: { readonly writeText?: unknown } } } | null | undefined,
): "clipboard" | "legacy" {
  const clipboard = scope?.navigator?.clipboard;
  return typeof clipboard?.writeText === "function" ? "clipboard" : "legacy";
}
