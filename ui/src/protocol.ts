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

/* Snapshot reassembly ------------------------------------------------------ */

export interface SnapshotGeometry {
  readonly mode: "adaptive" | "fixed";
  readonly cols: number;
  readonly rows: number;
  readonly fontScale: "none" | "fit-floor";
  readonly minFontPx: number;
  readonly resizable: boolean;
}

export interface SnapshotStart {
  readonly pane: number;
  readonly sessionId: string;
  readonly snapshotId: string;
  readonly seq: number;
  readonly totalChunks: number;
  readonly totalBytes: number;
  readonly truncated: boolean;
  readonly geometry: SnapshotGeometry | null;
  readonly activeBuffer: "normal" | "alternate";
}

export interface SnapshotMeta extends SnapshotStart {}

export interface SnapshotChunk {
  readonly snapshotId: string;
  readonly index: number;
  readonly b64: string;
}

export interface SnapshotEnd {
  readonly snapshotId: string;
}

export interface SnapshotResult {
  readonly snapshotBytes: Uint8Array;
  readonly pendingBinary: readonly Uint8Array[];
  readonly meta: SnapshotMeta;
}

interface AssembleState {
  readonly meta: SnapshotMeta;
  readonly chunks: Array<Uint8Array | null>;
  received: number;
}

export const DEFAULT_EARLY_BINARY_CAP_BYTES = 64 * 1024;
const MAX_SNAPSHOT_CHUNKS = 1024;

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function parseGeometry(value: unknown): SnapshotGeometry | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const mode = record.mode;
  const fontScale = record.fontScale;
  if (mode !== "adaptive" && mode !== "fixed") return null;
  if (fontScale !== "none" && fontScale !== "fit-floor") return null;
  if (!Number.isInteger(record.cols) || !Number.isInteger(record.rows)) return null;
  if (!Number.isInteger(record.minFontPx)) return null;
  return {
    mode,
    cols: record.cols as number,
    rows: record.rows as number,
    fontScale,
    minFontPx: record.minFontPx as number,
    resizable: record.resizable !== false,
  };
}

/**
 * Reassembles the chunked `snapshot-start` / `snapshot-chunk` / `snapshot-end`
 * stream Order 2 sends before the attach response, and buffers any binary
 * output that arrives while the snapshot is being assembled. Chunks are keyed
 * by `snapshotId`, so two panes attaching at once cannot mix bytes.
 */
export class SnapshotAssembler {
  readonly #states = new Map<string, AssembleState>();
  readonly #pending = new Map<number, Uint8Array[]>();
  readonly #pendingBytes = new Map<number, number>();
  readonly #maxPendingBytes: number;

  constructor(options: { readonly maxPendingBytes?: number } = {}) {
    this.#maxPendingBytes =
      typeof options.maxPendingBytes === "number" &&
      Number.isFinite(options.maxPendingBytes) &&
      options.maxPendingBytes >= 0
        ? options.maxPendingBytes
        : DEFAULT_EARLY_BINARY_CAP_BYTES;
  }

  start(input: SnapshotStart): boolean {
    const geometry = parseGeometry(input.geometry);
    if (
      !isNonNegativeInteger(input.pane) ||
      typeof input.sessionId !== "string" ||
      input.sessionId.length === 0 ||
      typeof input.snapshotId !== "string" ||
      input.snapshotId.length === 0 ||
      !isNonNegativeInteger(input.seq) ||
      !isNonNegativeInteger(input.totalChunks) ||
      input.totalChunks > MAX_SNAPSHOT_CHUNKS ||
      !isNonNegativeInteger(input.totalBytes) ||
      (input.activeBuffer !== "normal" && input.activeBuffer !== "alternate")
    ) {
      return false;
    }
    this.#states.set(input.snapshotId, {
      meta: {
        pane: input.pane,
        sessionId: input.sessionId,
        snapshotId: input.snapshotId,
        seq: input.seq,
        totalChunks: input.totalChunks,
        totalBytes: input.totalBytes,
        truncated: input.truncated === true,
        geometry,
        activeBuffer: input.activeBuffer,
      },
      chunks: new Array<Uint8Array | null>(input.totalChunks).fill(null),
      received: 0,
    });
    return true;
  }

  pushChunk(input: SnapshotChunk): boolean {
    const state = this.#states.get(input.snapshotId);
    if (state === undefined) return false;
    if (
      !Number.isInteger(input.index) ||
      input.index < 0 ||
      input.index >= state.meta.totalChunks ||
      typeof input.b64 !== "string" ||
      state.chunks[input.index] !== null
    ) {
      return false;
    }
    let bytes: Uint8Array;
    try {
      bytes = base64ToBytes(input.b64);
    } catch {
      return false;
    }
    state.chunks[input.index] = bytes;
    state.received += 1;
    return true;
  }

  finish(input: SnapshotEnd): SnapshotResult | null {
    const state = this.#states.get(input.snapshotId);
    if (state === undefined) return null;
    this.#states.delete(input.snapshotId);
    if (state.received !== state.meta.totalChunks) return null;
    let total = 0;
    for (const chunk of state.chunks) total += chunk?.length ?? 0;
    const snapshotBytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of state.chunks) {
      if (chunk === null) continue;
      snapshotBytes.set(chunk, offset);
      offset += chunk.length;
    }
    return {
      snapshotBytes,
      pendingBinary: this.takePending(state.meta.pane),
      meta: state.meta,
    };
  }

  discard(snapshotId: string): void {
    this.#states.delete(snapshotId);
  }

  has(snapshotId: string): boolean {
    return this.#states.has(snapshotId);
  }

  /** Queue output that arrived before the snapshot barrier was released. */
  bufferBinary(pane: number, bytes: Uint8Array): void {
    if (!isNonNegativeInteger(pane) || !(bytes instanceof Uint8Array) || bytes.length === 0) {
      return;
    }
    const queue = this.#pending.get(pane) ?? [];
    let chunk = Uint8Array.from(bytes);
    if (chunk.length > this.#maxPendingBytes) {
      chunk = chunk.subarray(chunk.length - this.#maxPendingBytes);
    }
    queue.push(Uint8Array.from(chunk));
    let total = (this.#pendingBytes.get(pane) ?? 0) + chunk.length;
    while (total > this.#maxPendingBytes && queue.length > 1) {
      const dropped = queue.shift();
      total -= dropped?.length ?? 0;
    }
    this.#pending.set(pane, queue);
    this.#pendingBytes.set(pane, total);
  }

  pendingBytes(pane: number): number {
    return this.#pendingBytes.get(pane) ?? 0;
  }

  takePending(pane: number): Uint8Array[] {
    const queue = this.#pending.get(pane) ?? [];
    this.#pending.delete(pane);
    this.#pendingBytes.delete(pane);
    return queue;
  }

  reset(): void {
    this.#states.clear();
    this.#pending.clear();
    this.#pendingBytes.clear();
  }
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
