// SPDX-License-Identifier: MIT
// Host server: the loopback HTTP API and binary WebSocket relay for
// sure-agent-term. M2b-1 implements the server and relay only; the CLI verbs,
// /__update, SEA packaging and the real cold gate are M2b-2.
//
// Every HTTP route except login and health needs a live session cookie. The
// token is never returned in JSON or written to a log. WebSocket upgrades also
// require a session cookie and an allow-listed Origin.

import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { createLoopbackHost } from "@shing.wong/sure-wasm-helper/loopback-host";
import type { LoopbackHostHandle } from "@shing.wong/sure-wasm-helper/loopback-host";

import { TermAuth, type AuthSession } from "./auth.js";
import { ApprovalStore } from "./approvals.js";
import {
  BUFFER_DEFAULT_LIMIT,
  BUFFER_MAX_LIMIT,
  clampBufferLimit,
  renderBufferDocument,
  sliceBuffer,
} from "./buffer-export.js";
import { CoreBridge, type CoreWasmSource } from "./core-bridge.js";
import { TermError } from "./errors.js";
import { WriteFence } from "./fencing.js";
import type { BrainPort, PtyHandle, PtyPort, SshPort, SshSession, VaultPort } from "./ports.js";
import { createPtyPort } from "./pty.js";
import { StoreHostKeyStore, createSshPort } from "./ssh.js";
import { TermStore } from "./store.js";
import {
  applyTermUpdate,
  checkTermUpdate,
  downloadTermUpdate,
  type TermUpdateOptions,
} from "./update.js";
import { Vault } from "./vault.js";
import { TERM_VERSION, currentBuild } from "./version.js";

const COOKIE_NAME = "sure_term_session";
const DEFAULT_UI_PORT = 8798;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_PENDING_LINE_BYTES = 1024 * 1024;
const MAX_PANES = 255;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const SCRIPTLET_MODES = new Set(["semi-auto", "auto"]);

/** The host is loopback-only by contract; a remote bind needs a separate decision. */
function requireLoopbackHost(host: string): string {
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new TermError(
      "E_HOST_BIND",
      `refusing non-loopback bind '${host}': the host serves credentials and PTY/SSH sessions`,
      { status: 500 },
    );
  }
  return host;
}

type Send = (payload: unknown) => void;

export interface HostServerOptions {
  /** SURE_TERM_HOME override; used when `store` is not supplied. */
  home?: string;
  /** Static UI directory. Required; tests use a temporary fixture. */
  uiDir: string;
  port?: number;
  /** `false` (the default) shares `port`; a number opts into a second relay port. */
  relayPort?: number | false;
  host?: string;
  noOpen?: boolean;
  auth?: TermAuth;
  store?: TermStore;
  vault?: VaultPort;
  pty?: PtyPort;
  ssh?: SshPort;
  brain?: BrainPort;
  coreWasm?: CoreWasmSource;
  /** Self-update boundary. Omit to keep the default `SURE_TERM_UPDATE_URL`. */
  update?: TermUpdateOptions;
  /** Pending scriptlet approvals. Tests inject a deterministic clock. */
  approvals?: ApprovalStore;
  maxFrameBytes?: number;
  log?: (message: string) => void;
}

export interface HostServerHandle {
  readonly uiPort: number;
  readonly relayPort: number;
  readonly uiUrl: string;
  readonly relayUrl: string;
  close(): Promise<void>;
}

interface PaneRecord {
  readonly id: number;
  readonly kind: "local" | "ssh";
  cols: number;
  rows: number;
  readonly bridge: CoreBridge;
  readonly pty?: PtyHandle;
  readonly ssh?: SshSession;
  readonly detach: Array<() => void>;
  readonly sends: Set<string>;
  createdBy?: string;
  hostId?: number;
  hostName?: string;
  pending: Buffer;
  bufferFull: boolean;
  exited: boolean;
  closed: boolean;
}

interface SocketState {
  readonly id: string;
  readonly sessionToken: string;
  send: Send | null;
  readonly panes: Set<number>;
  greeted: boolean;
  revoked: boolean;
}

const STATUS_BY_CODE = new Map<string, number>([
  ["E_AUTH_DENIED", 401],
  ["E_AUTH_CONFIG", 500],
  ["E_STORE_INVALID", 400],
  ["E_STORE_CONFLICT", 409],
  ["E_STORE_OPEN", 500],
  ["E_STORE_CLOSED", 500],
  ["E_VAULT_LOCKED", 423],
  ["E_VAULT_DECRYPT", 401],
  ["E_VAULT_RATE_LIMIT", 429],
  ["E_STALE_WRITE", 409],
  ["E_PTY_INVALID", 400],
  ["E_PTY_UNAVAILABLE", 501],
  ["E_PTY_CLOSED", 409],
  ["E_SSH_AUTH", 401],
  ["E_SSH_HOST_KEY", 403],
  ["E_SSH_CONNECT", 502],
  ["E_SSH_UNAVAILABLE", 501],
  ["E_SSH_CLOSED", 409],
  ["E_BRAIN_INVALID", 400],
  ["E_BUFFER_LIMIT", 507],
  ["E_BUFFER_RANGE", 416],
  ["E_FRAME_INVALID", 400],
  ["E_OSC_INVALID", 400],
  ["E_CORE_CLOSED", 500],
  ["E_CORE_MEMORY", 500],
  ["E_PANE_NOT_FOUND", 404],
  ["E_PANE_KIND", 400],
  ["E_PANE_LIMIT", 409],
  ["E_HOST_NOT_FOUND", 404],
  ["E_SCRIPTLET_NOT_FOUND", 404],
  ["E_SCRIPTLET_MODE", 400],
  ["E_APPROVAL_NOT_FOUND", 409],
  ["E_APPROVAL_LIMIT", 429],
  ["E_HTTP_BODY", 400],
  ["E_HTTP_FORBIDDEN", 403],
  ["E_HTTP_NOT_FOUND", 404],
  ["E_HOST_INTERNAL", 500],
]);

function statusOf(error: TermError): number {
  return error.status ?? STATUS_BY_CODE.get(error.code) ?? 500;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(text);
}

function text(
  res: ServerResponse,
  status: number,
  body: string,
  contentType: string,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, {
    "content-type": contentType,
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  res.end(body);
}

function errorBody(error: TermError): Record<string, unknown> {
  const body: Record<string, unknown> = {
    error: error.code,
    code: error.code,
    status: statusOf(error),
    message: error.message,
  };
  if (error.expected !== undefined) body.expected = error.expected;
  if (error.got !== undefined) body.got = error.got;
  if (error.details !== undefined) body.details = error.details;
  return body;
}

function fail(res: ServerResponse, error: unknown): void {
  if (error instanceof TermError) {
    json(res, statusOf(error), errorBody(error));
    return;
  }
  json(res, 500, {
    error: "E_HOST_INTERNAL",
    code: "E_HOST_INTERNAL",
    status: 500,
    message: "internal server error",
  });
}

function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (typeof header !== "string" || header.length === 0) return cookies;
  for (const part of header.split(";")) {
    const at = part.indexOf("=");
    if (at <= 0) continue;
    const name = part.slice(0, at).trim();
    const raw = part.slice(at + 1).trim();
    if (name.length === 0) continue;
    try {
      cookies.set(name, decodeURIComponent(raw));
    } catch {
      cookies.set(name, raw);
    }
  }
  return cookies;
}

function sessionCookie(token: string, maxAgeSeconds: number): string {
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`;
}

function clearCookie(): string {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new TermError("E_HTTP_BODY", "request body is too large", { status: 413 });
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.length;
    if (total > MAX_BODY_BYTES) {
      throw new TermError("E_HTTP_BODY", "request body is too large", { status: 413 });
    }
    chunks.push(bytes);
  }
  if (total === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new TermError("E_HTTP_BODY", "request body is not valid JSON", { status: 400 });
  }
  if (!isRecord(parsed)) {
    throw new TermError("E_HTTP_BODY", "request body must be a JSON object", { status: 400 });
  }
  return parsed;
}

function integer(value: unknown, field: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new TermError("E_HTTP_BODY", `${field} must be an integer in ${min}..${max}`, {
      status: 400,
    });
  }
  return value;
}

/**
 * Read a non-negative integer from the query string. The caller supplies the
 * default and the ceiling; a value above the ceiling is clamped (the contract
 * calls 2000 a ceiling, not a request the host can exceed).
 */
function queryInteger(
  url: URL,
  name: string,
  fallback: number,
  minimum: number,
  ceiling: number,
): number {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new TermError("E_HTTP_BODY", `${name} must be a non-negative integer`, {
      status: 400,
    });
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new TermError("E_HTTP_BODY", `${name} must be an integer in ${minimum}..${ceiling}`, {
      status: 400,
    });
  }
  return Math.min(value, ceiling);
}

function nonEmpty(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TermError("E_HTTP_BODY", `${field} must be a non-empty string`, { status: 400 });
  }
  return value;
}

function decodeBase64(value: unknown, field: string): Buffer {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) {
    throw new TermError("E_HTTP_BODY", `${field} must be base64`, { status: 400 });
  }
  return Buffer.from(value, "base64");
}

function splitLines(pending: Buffer, chunk: Buffer): { lines: Buffer[]; rest: Buffer } {
  const data = Buffer.concat([pending, chunk]);
  const lines: Buffer[] = [];
  let start = 0;
  for (let index = 0; index < data.length; index += 1) {
    if (data[index] !== 0x0a) continue;
    let end = index;
    if (end > start && data[end - 1] === 0x0d) end -= 1;
    lines.push(data.subarray(start, end));
    start = index + 1;
  }
  let rest = data.subarray(start);
  if (rest.length > MAX_PENDING_LINE_BYTES) {
    lines.push(rest);
    rest = Buffer.alloc(0);
  }
  return { lines, rest };
}

function randomSocketId(): string {
  return `ws_${randomUUID()}`;
}

/**
 * Start the loopback host server. Resolves only with both listeners open.
 * The handle closes every pane, the core bridges and (when this call created
 * it) the store.
 */
export async function startHostServer(options: HostServerOptions): Promise<HostServerHandle> {
  if (typeof options.uiDir !== "string" || options.uiDir.length === 0) {
    throw new TermError("E_HOST_BIND", "uiDir is required", { status: 500 });
  }
  const bindHost = requireLoopbackHost(options.host ?? "127.0.0.1");
  const requestedUiPort = options.port ?? DEFAULT_UI_PORT;
  if (
    typeof options.relayPort === "number" &&
    options.relayPort !== 0 &&
    options.relayPort === requestedUiPort
  ) {
    throw new TermError(
      "E_HOST_BIND",
      "relayPort must differ from port; omit relayPort for single-port mode",
      { status: 500 },
    );
  }
  const log = options.log ?? (() => {});
  const ownsStore = options.store === undefined;
  const store = options.store ?? new TermStore({ home: options.home });
  const vault = options.vault ?? new Vault(store);
  const pty = options.pty ?? createPtyPort();
  const ssh = options.ssh ?? createSshPort({ hostKeyStore: new StoreHostKeyStore(store.settings) });
  const auth = options.auth ?? (await TermAuth.create());
  const fence = new WriteFence();
  const approvals = options.approvals ?? new ApprovalStore();
  const panes = new Map<number, PaneRecord>();
  const sockets = new Map<string, SocketState>();
  const allowedOrigins = new Set<string>();
  const extraOrigins = (process.env.SURE_TERM_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
    .map((value) => {
      // Normalise once so the Host, Origin and WebSocket checks share one list.
      try {
        return new URL(value).origin;
      } catch {
        return value;
      }
    });
  for (const origin of extraOrigins) allowedOrigins.add(origin);

  const usedPaneIds = new Set<number>();
  const vaultFailures = { count: 0, until: 0 };
  let uiPort = requestedUiPort;
  let relayPort: number = typeof options.relayPort === "number" ? options.relayPort : uiPort;
  let codec: CoreBridge | null = null;
  let codecPending: Promise<CoreBridge> | null = null;
  let shutdown: (() => Promise<void>) | null = null;
  let updateBusy = false;

  const coreOptions = { wasm: options.coreWasm };
  const codecBridge = async (): Promise<CoreBridge> => {
    if (codec !== null) return codec;
    if (codecPending === null) {
      codecPending = CoreBridge.open(coreOptions).then(
        (bridge) => {
          codec = bridge;
          codecPending = null;
          return bridge;
        },
        (error) => {
          codecPending = null;
          throw error;
        },
      );
    }
    return codecPending;
  };

  const sessionOf = async (req: IncomingMessage): Promise<AuthSession | null> => {
    const token = parseCookies(req.headers.cookie).get(COOKIE_NAME);
    if (token === undefined) return null;
    return auth.session(token);
  };

  const requireSession = async (req: IncomingMessage, res: ServerResponse): Promise<AuthSession | null> => {
    const session = await sessionOf(req);
    if (session === null) {
      json(res, 401, {
        error: "E_AUTH_DENIED",
        code: "E_AUTH_DENIED",
        status: 401,
        message: "authentication required",
        details: { adminConfigured: auth.adminConfigured },
      });
      return null;
    }
    return session;
  };

  const broadcast = (buffer: Buffer | string): void => {
    for (const socket of sockets.values()) socket.send?.(buffer);
  };

  const sendToPane = (pane: PaneRecord, buffer: Buffer | string): void => {
    if (pane.sends.size > 0) {
      for (const socketId of pane.sends) sockets.get(socketId)?.send?.(buffer);
      return;
    }
    broadcast(buffer);
  };

  const forwardOsc = (pane: PaneRecord, chunk: Buffer): void => {
    if (chunk.length === 0 || chunk[0] !== 0x1b) return;
    let event;
    try {
      event = pane.bridge.parseOsc(chunk);
    } catch {
      return;
    }
    if (event === null) return;
    const text: Record<string, unknown> = {
      type: "osc",
      pane: pane.id,
      kind: event.kind,
    };
    if (event.exitCode !== undefined) text.exitCode = event.exitCode;
    if (event.payload !== undefined) text.b64 = event.payload.toString("base64");
    sendToPane(pane, JSON.stringify(text));
  };

  const bindPane = (pane: PaneRecord, socket: SocketState): void => {
    socket.panes.add(pane.id);
    pane.sends.add(socket.id);
    if (pane.createdBy === undefined) pane.createdBy = socket.id;
  };

  const closePane = async (pane: PaneRecord): Promise<void> => {
    if (pane.closed) return;
    pane.closed = true;
    for (const detach of pane.detach) {
      try {
        detach();
      } catch {
        // Cleaning up a dead pane must not fail the request.
      }
    }
    pane.detach.length = 0;
    pane.sends.clear();
    fence.reset(pane.id);
    approvals.cancelForPane(pane.id);
    for (const socket of sockets.values()) socket.panes.delete(pane.id);
    panes.delete(pane.id);
    usedPaneIds.delete(pane.id);
    try {
      if (pane.pty) pane.pty.kill("SIGTERM");
      else if (pane.ssh) await pane.ssh.close();
    } catch {
      // The child may already be gone.
    }
    pane.bridge.close();
  };

  const revokeSocket = async (socket: SocketState): Promise<void> => {
    if (socket.revoked) return;
    socket.revoked = true;
    sockets.delete(socket.id);
    const owned = [...socket.panes]
      .map((id) => panes.get(id))
      .filter((pane): pane is PaneRecord => pane !== undefined);
    socket.panes.clear();
    for (const pane of owned) {
      try {
        await closePane(pane);
      } catch {
        // Revocation must not fail because one pane is already gone.
      }
    }
    socket.send?.({
      type: "error",
      code: "E_AUTH_DENIED",
      status: 401,
      message: "session revoked",
    });
  };

  const paneById = (value: unknown): PaneRecord => {
    const numeric =
      typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
    const id = integer(numeric, "pane", 0, 255);
    const pane = panes.get(id);
    if (pane === undefined) {
      throw new TermError("E_PANE_NOT_FOUND", `pane ${id} does not exist`, { status: 404 });
    }
    return pane;
  };

  /**
   * Write a scriptlet body once through the pane's PTY/SSH session. The write
   * consumes a host sequence in the same fence the relay uses, then tells every
   * attached socket what the next client sequence is. The body is not logged,
   * returned, or included in a status message.
   */
  const writePaneBody = (pane: PaneRecord, body: string): void => {
    if (pane.closed) {
      throw new TermError("E_PTY_CLOSED", "the pane is closed", { status: 409 });
    }
    const bytes = Buffer.from(body, "utf8");
    fence.hostWrite(pane.id);
    let failure: unknown = null;
    try {
      if (pane.pty) pane.pty.write(bytes);
      else if (pane.ssh) pane.ssh.write(bytes);
      else throw new TermError("E_PTY_UNAVAILABLE", "the pane has no PTY or SSH session", {
        status: 501,
      });
    } catch (error) {
      failure = error;
    }
    // Even a failed write consumed the host sequence; resynchronise clients.
    sendToPane(
      pane,
      JSON.stringify({
        type: "status",
        pane: pane.id,
        state: "fence",
        expected: fence.last(pane.id) + 1,
      }),
    );
    if (failure !== null) {
      if (failure instanceof TermError) throw failure;
      throw new TermError("E_PTY_CLOSED", "the pane could not accept the scriptlet body", {
        status: 409,
        cause: failure,
      });
    }
  };

  const allocatePaneId = (): number => {
    for (let candidate = 1; candidate <= MAX_PANES; candidate += 1) {
      if (!usedPaneIds.has(candidate)) {
        usedPaneIds.add(candidate);
        return candidate;
      }
    }
    throw new TermError("E_PANE_LIMIT", "the pane table is full", { status: 409 });
  };

  /** One core data frame carries at most MAX_OUT - 2 bytes. */
  const RELAY_CHUNK_BYTES = (1 << 20) - 2;

  const handlePaneOutput = (pane: PaneRecord, chunk: Buffer): void => {
    if (pane.closed || chunk.length === 0) return;
    try {
      for (let offset = 0; offset < chunk.length; offset += RELAY_CHUNK_BYTES) {
        const end = Math.min(offset + RELAY_CHUNK_BYTES, chunk.length);
        sendToPane(pane, pane.bridge.encodeData(pane.id, chunk.subarray(offset, end)));
      }
      forwardOsc(pane, chunk);
      if (pane.bufferFull) return;
      const { lines, rest } = splitLines(pane.pending, chunk);
      pane.pending = Buffer.from(rest);
      for (const line of lines) {
        try {
          pane.bridge.appendLine(line);
        } catch (error) {
          if (error instanceof TermError && error.code === "E_BUFFER_LIMIT") {
            pane.bufferFull = true;
            pane.pending = Buffer.alloc(0);
            sendToPane(
              pane,
              JSON.stringify({ type: "error", code: "buffer_limit", status: 507, pane: pane.id }),
            );
            break;
          }
          throw error;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`pane ${pane.id} output failed: ${message}`);
      void closePane(pane).catch(() => {});
    }
  };

  const addPane = async (
    kind: unknown,
    hostId: unknown,
    cols: unknown,
    rows: unknown,
    socketId: unknown,
  ): Promise<PaneRecord> => {
    if (usedPaneIds.size >= MAX_PANES) {
      throw new TermError("E_PANE_LIMIT", "the pane table is full", { status: 409 });
    }
    if (kind !== "local" && kind !== "ssh") {
      throw new TermError("E_PANE_KIND", "kind must be 'local' or 'ssh'", { status: 400 });
    }
    const sizeCols = integer(cols, "cols", 1, 65535);
    const sizeRows = integer(rows, "rows", 1, 65535);
    // Reserve synchronously so concurrent addPane calls cannot collide.
    const id = allocatePaneId();
    let bridge: CoreBridge;
    try {
      bridge = await CoreBridge.open(coreOptions);
    } catch (error) {
      usedPaneIds.delete(id);
      throw error;
    }
    const pane: PaneRecord = {
      id,
      kind,
      cols: sizeCols,
      rows: sizeRows,
      bridge,
      detach: [],
      sends: new Set(),
      pending: Buffer.alloc(0),
      bufferFull: false,
      exited: false,
      closed: false,
    };
    try {
      if (kind === "local") {
        const handle = await pty.spawn({
          command: process.env.SURE_TERM_SHELL || process.env.SHELL || "/bin/sh",
          args: [],
          cwd: options.home,
          cols: sizeCols,
          rows: sizeRows,
        });
        (pane as { pty?: PtyHandle }).pty = handle;
        pane.detach.push(
          handle.onData((data) => handlePaneOutput(pane, Buffer.from(data))),
        );
        pane.detach.push(handle.onExit((exitCode) => {
          pane.exited = true;
          if (pane.closed) return;
          sendToPane(
            pane,
            JSON.stringify({ type: "status", pane: pane.id, state: "exited", exitCode }),
          );
        }));
      } else {
        if (hostId === undefined) {
          throw new TermError("E_HTTP_BODY", "hostId is required for an ssh pane", { status: 400 });
        }
        const record = store.hosts.get(integer(hostId, "hostId", 1));
        if (record === null) {
          throw new TermError("E_HOST_NOT_FOUND", "the SSH host is not in the store", { status: 404 });
        }
        pane.hostId = record.id;
        pane.hostName = record.name;
        const credentials = await sshCredentials(vault, record.id);
        const session = await ssh.connect({
          host: record.address,
          port: record.port,
          username: record.username,
          hostKey: "accept-new",
          cols: sizeCols,
          rows: sizeRows,
          ...credentials,
        });
        (pane as { ssh?: SshSession }).ssh = session;
        pane.detach.push(
          session.onData((data) => handlePaneOutput(pane, Buffer.from(data))),
        );
        pane.detach.push(session.onExit((reason) => {
          pane.exited = true;
          if (pane.closed) return;
          sendToPane(
            pane,
            JSON.stringify({ type: "status", pane: pane.id, state: "exited", reason }),
          );
        }));
      }
      panes.set(id, pane);
      if (typeof socketId === "string") {
        const socket = sockets.get(socketId);
        if (socket !== undefined) bindPane(pane, socket);
      }
      if (pane.sends.size === 0) {
        // A pane created before its socket connects is picked up by the first
        // socket that touches it; a pane created while sockets exist is bound
        // to them so onWsClose cleans it up.
        for (const socket of sockets.values()) bindPane(pane, socket);
      }
      return pane;
    } catch (error) {
      usedPaneIds.delete(id);
      pane.bridge.close();
      throw error;
    }
  };

  const allowedUiOrigins = (): string[] => [
    `http://127.0.0.1:${uiPort}`,
    `http://localhost:${uiPort}`,
    `http://[::1]:${uiPort}`,
    ...extraOrigins,
  ];

  /**
   * A Host header is part of the DNS-rebinding defence: the loopback API must
   * only answer for the loopback UI host and the explicit extra origins. The
   * listener already refuses non-loopback binds, but an attacker-controlled
   * DNS name resolving to 127.0.0.1 would otherwise carry a foreign Host.
   */
  const allowedHosts = (): Set<string> => {
    const hosts = new Set([
      `127.0.0.1:${uiPort}`,
      `localhost:${uiPort}`,
      `[::1]:${uiPort}`,
    ]);
    for (const origin of extraOrigins) {
      try {
        const parsed = new URL(origin);
        hosts.add(parsed.host.toLowerCase());
        // A proxy may preserve an explicit default port (`:443` / `:80`) even
        // though `new URL(origin).host` omits it.
        if (parsed.port === "") {
          hosts.add(
            `${parsed.hostname.toLowerCase()}:${parsed.protocol === "https:" ? "443" : "80"}`,
          );
        }
      } catch {
        // An invalid extra origin is ignored for Host matching; the Origin
        // check still compares the normalized entry and will reject it.
      }
    }
    return hosts;
  };

  /**
   * The relay shares the UI listener by default, so its Host allow-list is the
   * UI's. Explicit dual-port mode also accepts the loopback relay-port hosts.
   */
  const allowedWsHosts = (): Set<string> => {
    const hosts = allowedHosts();
    if (relayPort !== uiPort) {
      hosts.add(`127.0.0.1:${relayPort}`);
      hosts.add(`localhost:${relayPort}`);
      hosts.add(`[::1]:${relayPort}`);
    }
    return hosts;
  };

  const forbidden = (res: ServerResponse, message: string): void => {
    json(res, 403, {
      error: "E_HTTP_FORBIDDEN",
      code: "E_HTTP_FORBIDDEN",
      status: 403,
      message,
    });
  };

  /**
   * `/__update` is part of the authenticated surface: a live session cookie is
   * required before this is reached. POSTs additionally carry the
   * `x-sure-term: 1` header, which a cross-origin HTML form cannot set, and any
   * supplied Origin must be a loopback UI origin. That is the CSRF rule; the
   * cookie alone is not enough.
   */
  const handleUpdate = async (
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    method: string,
  ): Promise<void> => {
    if (pathname === "/__update" && method !== "GET") {
      throw new TermError("E_HTTP_NOT_FOUND", "route not found", { status: 404 });
    }
    if (pathname !== "/__update" && method !== "POST") {
      throw new TermError("E_HTTP_NOT_FOUND", "route not found", { status: 404 });
    }
    if (method === "POST") {
      if (req.headers["x-sure-term"] !== "1") {
        json(res, 403, {
          error: "E_HTTP_FORBIDDEN",
          code: "E_HTTP_FORBIDDEN",
          status: 403,
          message: "the x-sure-term header is required",
        });
        return;
      }
      const origin = req.headers.origin;
      if (typeof origin === "string" && !allowedUiOrigins().includes(origin)) {
        json(res, 403, {
          error: "E_HTTP_FORBIDDEN",
          code: "E_HTTP_FORBIDDEN",
          status: 403,
          message: "origin not allowed",
        });
        return;
      }
    }
    const optionsUpdate = options.update ?? {};
    if (pathname === "/__update") {
      json(res, 200, await checkTermUpdate(optionsUpdate));
      return;
    }
    if (updateBusy) {
      json(res, 409, {
        error: "E_UPDATE_BUSY",
        code: "E_UPDATE_BUSY",
        status: 409,
        message: "an update operation is already in progress",
      });
      return;
    }
    updateBusy = true;
    let result;
    try {
      result =
        pathname === "/__update/apply"
          ? await applyTermUpdate(optionsUpdate)
          : await downloadTermUpdate(optionsUpdate);
    } finally {
      updateBusy = false;
    }
    json(res, result.ok ? 200 : 500, result);
    // The process owns the image being replaced: exit only after the response
    // has flushed, and only when the packaged updater really reported a swap.
    if (pathname === "/__update/apply" && result.ok && "restarting" in result && result.restarting === true) {
      setTimeout(() => {
        void (shutdown?.() ?? Promise.resolve()).finally(() => process.exit(0));
      }, 400).unref();
    }
  };

  const route = async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      throw new TermError("E_HTTP_BODY", "request URL is malformed", { status: 400 });
    }
    const pathname = url.pathname;
    const method = req.method ?? "GET";

    // The console shell and its assets are public static files served by the
    // loopback helper; only the API and the update boundary are behind auth.
    if (!pathname.startsWith("/api/") && !pathname.startsWith("/__")) return false;

    const hostHeader = req.headers.host;
    if (typeof hostHeader !== "string" || !allowedHosts().has(hostHeader.toLowerCase())) {
      forbidden(res, "Host header not allowed");
      return true;
    }

    /**
     * Same-site cookies are port-agnostic, so a page on any other loopback
     * port could otherwise POST here with the session cookie. Mutations must
     * carry the header an HTML form cannot set, an allowed (or absent) Origin,
     * and a JSON content type when a body is present. This covers login and
     * logout as well as every pane/scriptlet/key/host mutation.
     */
    const mutating = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
    if (mutating) {
      if (req.headers["x-sure-term"] !== "1") {
        forbidden(res, "the x-sure-term header is required");
        return true;
      }
      const origin = req.headers.origin;
      if (typeof origin === "string" && !allowedUiOrigins().includes(origin)) {
        forbidden(res, "origin not allowed");
        return true;
      }
      const contentType = req.headers["content-type"];
      const hasBody =
        Number(req.headers["content-length"] ?? 0) > 0 ||
        req.headers["transfer-encoding"] !== undefined;
      if (
        hasBody &&
        (typeof contentType !== "string" || !/^application\/json\b/i.test(contentType))
      ) {
        forbidden(res, "content-type must be application/json");
        return true;
      }
    }

    if (method === "POST" && pathname === "/api/auth/login") {
      const body = await readJson(req);
      const email = nonEmpty(body.email, "email");
      const password = requireString(body.password, "password");
      let session: AuthSession;
      try {
        session = await auth.login(email, password);
      } catch (error) {
        if (error instanceof TermError && error.code === "E_AUTH_DENIED") {
          // The browser needs to tell "wrong password" from "no local admin
          // was bootstrapped"; the boolean is not a credential and the form
          // otherwise looks broken on a fresh host.
          throw new TermError(
            "E_AUTH_DENIED",
            auth.adminConfigured
              ? "authentication denied"
              : "no local admin is configured; set SURE_TERM_ADMIN_EMAIL and SURE_TERM_ADMIN_PASSWORD",
            {
              status: 401,
              details: { adminConfigured: auth.adminConfigured },
            },
          );
        }
        throw error;
      }
      const maxAge = Math.max(0, Math.floor((session.expiresAt - Date.now()) / 1000));
      res.setHeader("set-cookie", sessionCookie(session.token, maxAge));
      json(res, 200, { identity: session.identity });
      return true;
    }

    if (method === "GET" && pathname === "/api/health") {
      json(res, 200, { status: "ok", name: "sure-agent-term" });
      return true;
    }

    const session = await requireSession(req, res);
    if (session === null) return true;

    if (pathname === "/__update" || pathname === "/__update/download" || pathname === "/__update/apply") {
      await handleUpdate(req, res, pathname, method);
      return true;
    }

    if (method === "POST" && pathname === "/api/auth/logout") {
      const token = parseCookies(req.headers.cookie).get(COOKIE_NAME);
      if (token !== undefined) await auth.logout(token);
      for (const socket of [...sockets.values()]) {
        if (socket.sessionToken === token) await revokeSocket(socket);
      }
      // The vault is host-wide state; a logout is an explicit end of the
      // browser session, so do not leave decrypted material resident.
      try {
        await vault.lock();
      } catch {
        // A vault that was already locked is not an error.
      }
      res.setHeader("set-cookie", clearCookie());
      json(res, 200, { ok: true });
      return true;
    }

    if (method === "GET" && pathname === "/api/auth/session") {
      json(res, 200, { identity: session.identity, expiresAt: session.expiresAt });
      return true;
    }

    if (method === "GET" && pathname === "/api/config") {
      const bridge = await codecBridge();
      json(res, 200, {
        uiUrl: host.uiUrl,
        relayUrl: host.relayUrl,
        version: TERM_VERSION,
        build: currentBuild(),
        coreAbi: bridge.abiVersion,
      });
      return true;
    }

    if (method === "GET" && pathname === "/api/hosts") {
      json(res, 200, { hosts: store.hosts.list() });
      return true;
    }
    if (method === "POST" && pathname === "/api/hosts") {
      const body = await readJson(req);
      const kind = nonEmpty(body.kind, "kind");
      if (kind !== "local" && kind !== "ssh") {
        throw new TermError("E_HTTP_BODY", "host kind must be 'local' or 'ssh'", { status: 400 });
      }
      const host = store.hosts.add({
        name: nonEmpty(body.name, "name"),
        kind,
        address: nonEmpty(body.address, "address"),
        port: integer(body.port, "port", 1, 65535),
        username: nonEmpty(body.username, "username"),
      });
      json(res, 201, { host });
      return true;
    }
    const hostDelete = /^\/api\/hosts\/(\d+)$/.exec(pathname);
    if (method === "DELETE" && hostDelete) {
      const id = Number(hostDelete[1]);
      if (!store.hosts.remove(id)) {
        throw new TermError("E_HOST_NOT_FOUND", `host ${id} does not exist`, { status: 404 });
      }
      json(res, 200, { ok: true });
      return true;
    }

    if (method === "GET" && pathname === "/api/groups") {
      json(res, 200, { groups: store.groups.list() });
      return true;
    }
    if (method === "POST" && pathname === "/api/groups") {
      const body = await readJson(req);
      json(res, 201, { group: store.groups.add(nonEmpty(body.name, "name")) });
      return true;
    }
    const groupHosts = /^\/api\/groups\/(\d+)\/hosts$/.exec(pathname);
    if (groupHosts) {
      const groupId = Number(groupHosts[1]);
      if (method === "GET") {
        json(res, 200, { hosts: store.groups.listHosts(groupId) });
        return true;
      }
      if (method === "POST") {
        const body = await readJson(req);
        store.groups.addHost(groupId, integer(body.hostId, "hostId", 1));
        json(res, 200, { ok: true });
        return true;
      }
    }
    const groupHost = /^\/api\/groups\/(\d+)\/hosts\/(\d+)$/.exec(pathname);
    if (method === "DELETE" && groupHost) {
      const removed = store.groups.removeHost(Number(groupHost[1]), Number(groupHost[2]));
      if (!removed) {
        throw new TermError("E_STORE_INVALID", "group membership does not exist", { status: 404 });
      }
      json(res, 200, { ok: true });
      return true;
    }

    if (method === "GET" && pathname === "/api/scriptlets") {
      json(res, 200, { scriptlets: store.scriptlets.list() });
      return true;
    }
    if (method === "POST" && pathname === "/api/scriptlets") {
      const body = await readJson(req);
      const mode = nonEmpty(body.mode, "mode");
      if (!SCRIPTLET_MODES.has(mode)) {
        throw new TermError("E_SCRIPTLET_MODE", "mode must be 'semi-auto' or 'auto'", {
          status: 400,
        });
      }
      json(res, 201, {
        scriptlet: store.scriptlets.add({
          name: nonEmpty(body.name, "name"),
          mode,
          body: requireString(body.body, "body"),
        }),
      });
      return true;
    }
    const scriptletDelete = /^\/api\/scriptlets\/(\d+)$/.exec(pathname);
    if (method === "DELETE" && scriptletDelete) {
      const id = Number(scriptletDelete[1]);
      if (!store.scriptlets.remove(id)) {
        throw new TermError("E_SCRIPTLET_NOT_FOUND", `scriptlet ${id} does not exist`, {
          status: 404,
        });
      }
      json(res, 200, { ok: true });
      return true;
    }
    const scriptletRun = /^\/api\/scriptlets\/(\d+)\/run$/.exec(pathname);
    if (method === "POST" && scriptletRun) {
      const id = Number(scriptletRun[1]);
      const scriptlet = store.scriptlets.get(id);
      if (scriptlet === null) {
        throw new TermError("E_SCRIPTLET_NOT_FOUND", `scriptlet ${id} does not exist`, {
          status: 404,
        });
      }
      const request = await readJson(req);
      const pane = paneById(request.pane);
      if (scriptlet.mode === "auto") {
        writePaneBody(pane, scriptlet.body);
        json(res, 200, { ran: true });
        return true;
      }
      const approval = approvals.create({
        scriptletId: scriptlet.id,
        pane: pane.id,
        name: scriptlet.name,
        body: scriptlet.body,
      });
      json(res, 202, {
        pending: true,
        approvalId: approval.id,
        code: "E_CONFIRM",
      });
      return true;
    }

    if (method === "GET" && pathname === "/api/approvals") {
      json(res, 200, { approvals: approvals.list() });
      return true;
    }
    const approvalAction = /^\/api\/approvals\/([^/]+)\/(approve|deny)$/.exec(pathname);
    if (method === "POST" && approvalAction) {
      let approvalId: string;
      try {
        approvalId = decodeURIComponent(approvalAction[1]);
      } catch {
        throw new TermError("E_HTTP_BODY", "approval id is malformed", { status: 400 });
      }
      if (approvalAction[2] === "deny") {
        const denied = approvals.deny(approvalId);
        json(res, 200, { ok: true, denied: true, approvalId: denied.id });
        return true;
      }
      const approval = approvals.take(approvalId);
      const pane = paneById(approval.pane);
      writePaneBody(pane, approval.body);
      json(res, 200, {
        ok: true,
        ran: true,
        approvalId: approval.id,
        scriptletId: approval.scriptletId,
        pane: approval.pane,
      });
      return true;
    }

    if (method === "POST" && pathname === "/api/vault/unlock") {
      const now = Date.now();
      if (vaultFailures.until > now) {
        throw new TermError("E_VAULT_RATE_LIMIT", "too many unlock attempts; try again shortly", {
          status: 429,
        });
      }
      const body = await readJson(req);
      try {
        await vault.unlock(requireString(body.passphrase, "passphrase"));
        vaultFailures.count = 0;
        vaultFailures.until = 0;
      } catch (error) {
        vaultFailures.count += 1;
        if (vaultFailures.count >= 5) {
          vaultFailures.count = 0;
          vaultFailures.until = now + 30_000;
        }
        throw error;
      }
      json(res, 200, { unlocked: true });
      return true;
    }
    if (method === "POST" && pathname === "/api/vault/lock") {
      await vault.lock();
      json(res, 200, { locked: true });
      return true;
    }
    if (method === "GET" && pathname === "/api/keys") {
      const names = await vault.list();
      json(res, 200, {
        keys: names.map((name) => ({ name, masked: "••••••", value: null })),
      });
      return true;
    }
    const keyPath = /^\/api\/keys\/(.+)$/.exec(pathname);
    if (keyPath) {
      let name: string;
      try {
        name = decodeURIComponent(keyPath[1]);
      } catch {
        throw new TermError("E_HTTP_BODY", "key name is malformed", { status: 400 });
      }
      if (method === "PUT") {
        const body = await readJson(req);
        await vault.set(name, Buffer.from(requireString(body.value, "value"), "utf8"));
        json(res, 200, { stored: true, name, masked: "••••••" });
        return true;
      }
      if (method === "DELETE") {
        const removed = await vault.delete(name);
        if (!removed) {
          throw new TermError("E_HTTP_NOT_FOUND", "key does not exist", { status: 404 });
        }
        json(res, 200, { ok: true });
        return true;
      }
    }

    if (method === "GET" && pathname === "/api/panes") {
      json(res, 200, {
        panes: [...panes.values()].map((pane) => ({
          id: pane.id,
          kind: pane.kind,
          hostId: pane.hostId ?? null,
          hostName: pane.hostName ?? null,
          cols: pane.cols,
          rows: pane.rows,
          alive: !pane.closed && !pane.exited,
        })),
      });
      return true;
    }
    if (method === "POST" && pathname === "/api/panes") {
      const body = await readJson(req);
      const pane = await addPane(
        body.kind,
        body.hostId,
        body.cols,
        body.rows,
        body.socketId,
      );
      json(res, 201, {
        pane: {
          id: pane.id,
          kind: pane.kind,
          hostId: pane.hostId ?? null,
          hostName: pane.hostName ?? null,
          cols: pane.cols,
          rows: pane.rows,
          alive: true,
        },
      });
      return true;
    }
    const paneDelete = /^\/api\/panes\/(\d+)$/.exec(pathname);
    if (method === "DELETE" && paneDelete) {
      const pane = paneById(Number(paneDelete[1]));
      await closePane(pane);
      json(res, 200, { ok: true });
      return true;
    }
    const paneResize = /^\/api\/panes\/(\d+)\/resize$/.exec(pathname);
    if (method === "POST" && paneResize) {
      const pane = paneById(Number(paneResize[1]));
      const body = await readJson(req);
      const cols = integer(body.cols, "cols", 1, 65535);
      const rows = integer(body.rows, "rows", 1, 65535);
      // Validate through the same core codec the relay uses.
      const decoded = (await codecBridge()).decodeFrame(
        (await codecBridge()).encodeResize(pane.id, cols, rows),
      );
      if (decoded.kind !== "resize" || decoded.cols !== cols || decoded.rows !== rows) {
        throw new TermError("E_FRAME_INVALID", "resize did not round-trip", { status: 400 });
      }
      if (pane.pty) pane.pty.resize(cols, rows);
      else if (pane.ssh) pane.ssh.resize(cols, rows);
      pane.cols = cols;
      pane.rows = rows;
      json(res, 200, { ok: true, cols, rows });
      return true;
    }

    /**
     * A pane owns a live CoreBridge buffer. `offset` selects a window, `limit`
     * defaults to 500 and is clamped to 2000. `truncated` is true when the
     * window omits either earlier lines (offset > 0) or later lines.
     */
    const bufferWindow = (pane: PaneRecord): ReturnType<typeof sliceBuffer> => {
      const all = pane.bridge.bufferLines().map((line) => line.toString("utf8"));
      const offset = queryInteger(url, "offset", 0, 0, Number.MAX_SAFE_INTEGER);
      const limit = queryInteger(url, "limit", BUFFER_DEFAULT_LIMIT, 1, BUFFER_MAX_LIMIT);
      if (offset > all.length) {
        throw new TermError(
          "E_BUFFER_RANGE",
          `offset ${offset} is past the end of ${all.length} buffered line(s)`,
          { status: 416, details: { total: all.length, offset } },
        );
      }
      return sliceBuffer(pane.id, all, offset, clampBufferLimit(limit));
    };

    if (method === "GET" && pathname === "/api/buffer") {
      const pane = paneById(url.searchParams.get("pane"));
      const slice = bufferWindow(pane);
      json(res, 200, {
        pane: pane.id,
        lines: slice.lines,
        total: slice.total,
        truncated: slice.truncated,
      });
      return true;
    }
    if (method === "GET" && pathname === "/api/buffer/export") {
      const pane = paneById(url.searchParams.get("pane"));
      const slice = bufferWindow(pane);
      const format = url.searchParams.get("format") ?? "txt";
      if (format !== "txt" && format !== "json" && format !== "html") {
        throw new TermError("E_HTTP_BODY", "format must be txt, json or html", { status: 400 });
      }
      const metadata = {
        "x-sure-term-total": String(slice.total),
        "x-sure-term-lines": String(slice.lines.length),
        "x-sure-term-offset": String(slice.offset),
        "x-sure-term-truncated": String(slice.truncated),
      };
      if (format === "json") {
        text(
          res,
          200,
          JSON.stringify({
            pane: pane.id,
            lines: slice.lines,
            total: slice.total,
            truncated: slice.truncated,
          }),
          "application/json; charset=utf-8",
          metadata,
        );
        return true;
      }
      if (format === "html") {
        const html = renderBufferDocument(slice);
        text(res, 200, html, "text/html; charset=utf-8", {
          ...metadata,
          "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
        });
        return true;
      }
      const notice = slice.truncated
        ? `\n@truncated_notice: showing ${slice.lines.length} of ${slice.total} line(s) from offset ${slice.offset}.\n`
        : "";
      const body = `${slice.lines.length === 0 ? "" : `${slice.lines.join("\n")}\n`}${notice}`;
      text(res, 200, body, "text/plain; charset=utf-8", metadata);
      return true;
    }
    if (method === "POST" && pathname === "/api/buffer/clear") {
      const body = await readJson(req);
      let cleared = 0;
      if (body.pane !== undefined) {
        const pane = paneById(body.pane);
        pane.bridge.clearBuffer();
        pane.bufferFull = false;
        pane.pending = Buffer.alloc(0);
        cleared = 1;
      } else {
        for (const pane of panes.values()) {
          pane.bridge.clearBuffer();
          pane.bufferFull = false;
          pane.pending = Buffer.alloc(0);
          cleared += 1;
        }
      }
      json(res, 200, { ok: true, cleared });
      return true;
    }

    // The helper's static UI handler owns every other path (including `/`).
    // Only API-looking paths are 404s from this router; returning false lets
    // the loopback host serve index.html and its assets.
    if (pathname.startsWith("/api/") || pathname.startsWith("/__")) {
      throw new TermError("E_HTTP_NOT_FOUND", "route not found", { status: 404 });
    }
    return false;
  };

  let host: LoopbackHostHandle;
  try {
    host = await createLoopbackHost({
      appName: "sure-agent-term",
      uiDir: options.uiDir,
      host: bindHost,
      port: requestedUiPort,
      relayPort: options.relayPort ?? false,
      noOpen: options.noOpen ?? true,
      maxFrameBytes: options.maxFrameBytes,
      log,
      onHttp: async (req, res) => {
        try {
          return await route(req, res);
        } catch (error) {
          fail(res, error);
          return true;
        }
      },
      onWsUpgrade: async (req) => {
        let upgradePath: string;
        try {
          upgradePath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        } catch {
          return { reject: true, status: 400, reason: "invalid upgrade url" };
        }
        if (upgradePath !== "/") {
          return { reject: true, status: 404, reason: "relay path not found" };
        }
        const hostHeader = req.headers.host;
        if (typeof hostHeader !== "string" || !allowedWsHosts().has(hostHeader.toLowerCase())) {
          return { reject: true, status: 403, reason: "host not allowed" };
        }
        const origin = req.headers.origin;
        const allowed = [
          `http://127.0.0.1:${uiPort}`,
          `http://localhost:${uiPort}`,
          `http://[::1]:${uiPort}`,
          ...allowedOrigins,
        ];
        if (typeof origin !== "string" || !allowed.includes(origin)) {
          return { reject: true, status: 403, reason: "origin not allowed" };
        }
        const session = await sessionOf(req);
        if (session === null) {
          return { reject: true, status: 401, reason: "authentication required" };
        }
        const socket: SocketState = {
          id: randomSocketId(),
          sessionToken: session.token,
          send: null,
          panes: new Set(),
          greeted: false,
          revoked: false,
        };
        sockets.set(socket.id, socket);
        return { context: socket };
      },
      onWsMessage: async ({ data, isBinary, context, send }) => {
        const socket = context as SocketState;
        if (socket === undefined || !sockets.has(socket.id) || socket.revoked) return;
        socket.send = send;
        // A revoked/expired HTTP session must not keep driving panes through
        // an already-open relay socket.
        try {
          if ((await auth.session(socket.sessionToken)) === null) {
            await revokeSocket(socket);
            return;
          }
        } catch {
          await revokeSocket(socket);
          return;
        }
        if (isBinary) {
          send({ type: "error", code: "invalid", status: 400, message: "binary client frames are not supported" });
          return;
        }
        let message: unknown = data;
        if (typeof data === "string") {
          try {
            message = JSON.parse(data);
          } catch {
            send({ type: "error", code: "invalid", status: 400, message: "expected JSON" });
            return;
          }
        }
        if (!isRecord(message) || typeof message.type !== "string") {
          send({ type: "error", code: "invalid", status: 400, message: "expected a typed message" });
          return;
        }
        // The socket id is safe to expose (it is not a credential) and lets a
        // client bind a pane created over HTTP to this relay connection.
        if (!socket.greeted) {
          socket.greeted = true;
          send({ type: "status", socket: socket.id });
        }

        if (message.type === "hello") return;

        if (message.type === "write") {
          let pane: PaneRecord;
          try {
            pane = paneById(message.pane);
          } catch (error) {
            send({ type: "error", code: "invalid", status: 404, message: "unknown pane" });
            return;
          }
          let bytes: Buffer;
          try {
            bytes = decodeBase64(message.b64, "b64");
          } catch {
            send({ type: "error", code: "invalid", status: 400, message: "b64 must be base64" });
            return;
          }
          if (pane.closed) {
            send({ type: "error", code: "E_PTY_CLOSED", status: 409, message: "the pane is closed" });
            return;
          }
          try {
            fence.accept(pane.id, message.seq as number);
          } catch (error) {
            if (error instanceof TermError && error.code === "E_STALE_WRITE") {
              send({
                type: "error",
                code: "stale",
                status: 409,
                pane: pane.id,
                expected: error.expected,
                got: error.got,
              });
              return;
            }
            throw error;
          }
          bindPane(pane, socket);
          try {
            if (pane.pty) pane.pty.write(bytes);
            else if (pane.ssh) pane.ssh.write(bytes);
          } catch (error) {
            const code = error instanceof TermError ? error.code : "E_PTY_CLOSED";
            send({ type: "error", code, status: 409, message: "the pane is closed" });
          }
          return;
        }

        if (message.type === "resize") {
          let pane: PaneRecord;
          try {
            pane = paneById(message.pane);
            const cols = integer(message.cols, "cols", 1, 65535);
            const rows = integer(message.rows, "rows", 1, 65535);
            const bridge = await codecBridge();
            const decoded = bridge.decodeFrame(bridge.encodeResize(pane.id, cols, rows));
            if (decoded.kind !== "resize" || decoded.cols !== cols || decoded.rows !== rows) {
              throw new TermError("E_FRAME_INVALID", "resize did not round-trip", { status: 400 });
            }
            bindPane(pane, socket);
            if (pane.pty) pane.pty.resize(cols, rows);
            else if (pane.ssh) pane.ssh.resize(cols, rows);
            pane.cols = cols;
            pane.rows = rows;
            send({ type: "status", pane: pane.id, state: "resized", cols, rows });
          } catch (error) {
            const code = error instanceof TermError ? error.code : "E_HOST_INTERNAL";
            send({ type: "error", code, status: error instanceof TermError ? statusOf(error) : 500, message: "resize failed" });
          }
          return;
        }

        if (message.type === "close") {
          try {
            const pane = paneById(message.pane);
            bindPane(pane, socket);
            await closePane(pane);
            send({ type: "status", pane: pane.id, state: "closed" });
          } catch {
            send({ type: "error", code: "invalid", status: 404, message: "unknown pane" });
          }
          return;
        }

        if (message.type === "group") {
          try {
            const group = integer(message.group, "group", 0, 255);
            const payload = decodeBase64(message.b64, "b64");
            const bridge = await codecBridge();
            const frame = bridge.encodeGroup(group, payload);
            const decoded = bridge.decodeFrame(frame);
            if (decoded.kind !== "group" || decoded.pane !== group) {
              throw new TermError("E_FRAME_INVALID", "group did not round-trip", { status: 400 });
            }
            for (const target of sockets.values()) target.send?.(frame);
          } catch {
            send({ type: "error", code: "invalid", status: 400, message: "group failed" });
          }
          return;
        }

        send({ type: "error", code: "invalid", status: 400, message: "unknown message type" });
      },
      onWsClose: async (info) => {
        const socket = info.context as SocketState | undefined;
        if (socket === undefined) return;
        sockets.delete(socket.id);
        const owned = [...socket.panes]
          .map((id) => panes.get(id))
          .filter((pane): pane is PaneRecord => pane !== undefined);
        for (const pane of owned) {
          pane.sends.delete(socket.id);
          if (pane.sends.size === 0 || pane.createdBy === socket.id) await closePane(pane);
        }
      },
    });
  } catch (error) {
    if (ownsStore) store.close();
    if (error instanceof TermError) throw error;
    throw new TermError("E_HOST_BIND", "the loopback host could not start", {
      status: 500,
      cause: error,
    });
  }

  // `startHostServer` resolves only after both bound ports are recorded, so
  // the request handlers above never observe the pre-bind placeholder values.
  uiPort = host.uiPort;
  relayPort = host.relayPort;

  let closed = false;
  const closeAll = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    for (const pane of [...panes.values()]) await closePane(pane);
    if (codec !== null) {
      codec.close();
      codec = null;
    }
    await host.close();
    if (ownsStore) store.close();
  };
  shutdown = closeAll;
  return {
    uiPort: host.uiPort,
    relayPort: host.relayPort,
    uiUrl: host.uiUrl,
    relayUrl: host.relayUrl,
    close: closeAll,
  };
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new TermError("E_HTTP_BODY", `${field} must be a string`, { status: 400 });
  }
  return value;
}

async function sshCredentials(
  vault: VaultPort,
  hostId: number,
): Promise<{ password?: string; privateKey?: string }> {
  const credentials: { password?: string; privateKey?: string } = {};
  const read = async (name: string): Promise<string | null> => {
    try {
      const value = await vault.get(name);
      return value === null ? null : Buffer.from(value).toString("utf8");
    } catch (error) {
      // A locked vault is actionable: the UI must prompt to unlock rather than
      // silently attempting an SSH connection with no credentials.
      if (error instanceof TermError && error.code === "E_VAULT_LOCKED") throw error;
      throw error;
    }
  };
  const password = await read(`host:${hostId}:password`);
  if (password !== null) credentials.password = password;
  const privateKey = await read(`host:${hostId}:privateKey`);
  if (privateKey !== null) credentials.privateKey = privateKey;
  return credentials;
}
