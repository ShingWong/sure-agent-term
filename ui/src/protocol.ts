// SPDX-License-Identifier: MIT
// Pure browser-side protocol helpers for the M3a shell. Nothing here touches
// the DOM, WebSocket, timers or storage, so `node --test` can cover it without
// a browser or a built bundle.

/** A decoded binary frame from the host relay (ABI v1). */
export type ServerFrame =
  | { readonly kind: "data"; readonly pane: number; readonly payload: Uint8Array }
  | {
      readonly kind: "resize";
      readonly pane: number;
      readonly cols: number;
      readonly rows: number;
    }
  | { readonly kind: "group"; readonly group: number; readonly payload: Uint8Array };

/** A client `write` message; the host fences `seq` per pane. */
export interface ClientWrite {
  readonly type: "write";
  readonly pane: number;
  readonly seq: number;
  readonly b64: string;
}

/** A client `resize` message. */
export interface ClientResize {
  readonly type: "resize";
  readonly pane: number;
  readonly cols: number;
  readonly rows: number;
}

/**
 * Decode `0x00 <pane:u8> <bytes>`, `0x01 <pane:u8> <cols:u16be> <rows:u16be>`
 * and `0x02 <group:u8> <bytes>`. Returns null for an unknown kind, a truncated
 * header or a resize frame whose length is not exactly six bytes. The payload
 * is a view onto the input; callers must copy it if they retain it.
 */
export function decodeServerFrame(bytes: Uint8Array): ServerFrame | null {
  if (!(bytes instanceof Uint8Array) || bytes.length < 2) return null;
  const kind = bytes[0];
  const pane = bytes[1];
  if (kind === 0x00) {
    return { kind: "data", pane, payload: bytes.subarray(2) };
  }
  if (kind === 0x01) {
    if (bytes.length !== 6) return null;
    const cols = (bytes[2] << 8) | bytes[3];
    const rows = (bytes[4] << 8) | bytes[5];
    return { kind: "resize", pane, cols, rows };
  }
  if (kind === 0x02) {
    return { kind: "group", group: pane, payload: bytes.subarray(2) };
  }
  return null;
}

/** Base64 for an arbitrary byte string, browser and Node compatible. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return globalThis.btoa(binary);
}

/** Decode base64 into bytes. Invalid input throws, as `atob` does. */
export function base64ToBytes(value: string): Uint8Array {
  const binary = globalThis.atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/** Build the JSON write envelope the relay expects. */
export function encodeClientWrite(pane: number, seq: number, bytes: Uint8Array): ClientWrite {
  return { type: "write", pane, seq, b64: bytesToBase64(bytes) };
}

/** Build the JSON resize envelope the relay expects. */
export function encodeClientResize(pane: number, cols: number, rows: number): ClientResize {
  return { type: "resize", pane, cols, rows };
}

/**
 * Per-pane monotonic sequence numbers. The first value is 1. `resync` moves
 * the counter so the next `next()` returns the server's expected sequence;
 * that is the only recoverable response to `{type:"error",code:"stale"}`.
 */
export class WriteSequencer {
  readonly #last = new Map<number, number>();

  next(pane: number): number {
    const seq = (this.#last.get(pane) ?? 0) + 1;
    this.#last.set(pane, seq);
    return seq;
  }

  last(pane: number): number {
    return this.#last.get(pane) ?? 0;
  }

  /** Make the next `next(pane)` return `expected` (the fence's next value). */
  resync(pane: number, expected: number): void {
    if (!Number.isInteger(expected) || expected < 1) {
      throw new RangeError("expected must be a positive integer");
    }
    this.#last.set(pane, expected - 1);
  }

  reset(pane: number): void {
    this.#last.delete(pane);
  }

  resetAll(): void {
    this.#last.clear();
  }
}

/**
 * The sure-factor 0.6.3 menu contract: `title` and `aria-label` are
 * `"<Description> (<Shortcut>)"`, and an optional badge appends
 * `" (<N> new)"`. A missing shortcut leaves the name unchanged.
 */
export function menuLabel(description: string, shortcut?: string | null, badge?: number): string {
  let label = description;
  if (typeof shortcut === "string" && shortcut.length > 0) label += ` (${shortcut})`;
  if (typeof badge === "number" && badge > 0) label += ` (${badge} new)`;
  return label;
}

/** Layout names are the `data-layout` values on `.sure-pane-grid`. */
export type PaneLayout = "1x1" | "2x1" | "2x2";

export const PANE_LAYOUT_CAPACITY: Readonly<Record<PaneLayout, number>> = {
  "1x1": 1,
  "2x1": 2,
  "2x2": 4,
};

/** M3a supports exactly one, two or four panes. Other values round up. */
export function normalisePaneCount(count: number): 1 | 2 | 4 {
  if (!Number.isFinite(count) || count <= 1) return 1;
  if (count <= 2) return 2;
  return 4;
}

export function layoutForPaneCount(count: number): PaneLayout {
  const normalised = normalisePaneCount(count);
  if (normalised === 1) return "1x1";
  if (normalised === 2) return "2x1";
  return "2x2";
}

export interface PaneChange {
  readonly from: 1 | 2 | 4;
  readonly to: 1 | 2 | 4;
  readonly layout: PaneLayout;
  readonly create: number;
  readonly close: number;
}

/** Pure plan for a 1/2/4 toggle; the shell performs the DOM and HTTP work. */
export function planPaneChange(currentCount: number, targetCount: number): PaneChange {
  const from = normalisePaneCount(currentCount);
  const to = normalisePaneCount(targetCount);
  return {
    from,
    to,
    layout: layoutForPaneCount(to),
    create: Math.max(0, to - from),
    close: Math.max(0, from - to),
  };
}

/**
 * Point the configured relay URL at the hostname the UI was opened with, so a
 * browser on `localhost` sends its host-scoped session cookie to the relay
 * port instead of the configured `127.0.0.1` literal. The Origin stays the UI
 * origin and the server's allow-list does the rest.
 */
export interface BrowserLocationLike {
  readonly protocol?: string;
  readonly host?: string;
  readonly hostname?: string;
  readonly port?: string;
}

function effectivePort(url: URL): string {
  if (url.port.length > 0) return url.port;
  if (url.protocol === "https:" || url.protocol === "wss:") return "443";
  if (url.protocol === "http:" || url.protocol === "ws:") return "80";
  return "";
}

function hostnameFromLocation(location: BrowserLocationLike): string {
  if (typeof location.hostname === "string" && location.hostname.length > 0) {
    return location.hostname;
  }
  if (typeof location.host === "string" && location.host.length > 0) {
    try {
      return new URL(`http://${location.host}`).hostname;
    } catch {
      return "";
    }
  }
  return "";
}

export function relayWebSocketUrl(
  relayUrl: string,
  location: BrowserLocationLike,
  uiUrl?: string,
): string {
  const url = new URL(relayUrl);
  let samePort = false;
  if (typeof uiUrl === "string" && uiUrl.length > 0) {
    try {
      samePort = effectivePort(url) === effectivePort(new URL(uiUrl));
    } catch {
      samePort = false;
    }
  }

  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";

  if (samePort) {
    // WHATWG URL spec: assigning `url.host` without a port does NOT clear an
    // existing `url.port`. Clear `url.port` first so `:8798` does not stick on `:443`.
    url.port = "";
    if (typeof location.host === "string" && location.host.length > 0) {
      url.host = location.host;
    } else {
      const hostname = hostnameFromLocation(location);
      if (hostname.length > 0) {
        url.hostname = hostname;
        if (typeof location.port === "string" && location.port.length > 0) {
          url.port = location.port;
        }
      }
    }
  } else {
    const hostname = hostnameFromLocation(location);
    if (hostname.length > 0) url.hostname = hostname;
  }
  return url.toString();
}
