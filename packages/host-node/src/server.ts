// SPDX-License-Identifier: MIT
// Host server: the loopback HTTP API and binary WebSocket relay for
// sure-agent-term. M2b-1 implements the server and relay only; the CLI verbs,
// /__update, SEA packaging and the real cold gate are M2b-2.
//
// Every HTTP route except login and health needs a live session cookie. The
// token is never returned in JSON or written to a log. WebSocket upgrades also
// require a session cookie and an allow-listed Origin.

import { randomUUID, timingSafeEqual } from "node:crypto";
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
import { acquireHostLock, clearRuntimeFile, controlToken as createControlToken, runtimeForCli, writeRuntimeFile, type HostLock } from "./control.js";
import { CoreBridge, type CoreWasmSource } from "./core-bridge.js";
import { TermError } from "./errors.js";
import { WriteFence } from "./fencing.js";
import type { BrainPort, PtyPort, SshPort, VaultPort } from "./ports.js";
import { createPtyPort } from "./pty.js";
import { SessionManager, type SessionRecord } from "./sessions.js";
import { getHostSettings, updateHostSettings, describeSettings, validateSetting, SETTING_KEYS } from "./settings-policy.js";
import { StoreHostKeyStore, createSshPort } from "./ssh.js";
import { TermStore, type HostGeometry } from "./store.js";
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

interface SocketState {
  readonly id: string;
  readonly sessionToken: string;
  send: Send | null;
  readonly panes: Map<number, { sessionId: string; generation: number }>;
  readonly fence: WriteFence;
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
  ["E_SESSION_NOT_FOUND", 404],
  ["E_SESSION_LIMIT", 429],
  ["E_SESSION_EXITED", 409],
  ["E_SESSION_TIMEOUT", 408],
  ["E_SESSION_PATTERN", 400],
  ["E_BUFFER_ALT_SCREEN", 409],
  ["E_PTY_NOT_RESIZABLE", 409],
  ["E_SETTING_INVALID", 400],
  ["E_HOST_ALREADY_RUNNING", 409],
  ["E_HOST_UNRESPONSIVE", 503],
]);

function statusOf(error: TermError): number {
  return error.status ?? STATUS_BY_CODE.get(error.code) ?? 500;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseBearer(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match === null ? null : match[1];
}

function tokenMatches(candidate: string, expected: string): boolean {
  const left = Buffer.from(candidate, "utf8");
  const right = Buffer.from(expected, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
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

/**
 * Validate an optional saved-host geometry profile with the same policy the
 * host settings use. Missing fields inherit the adaptive factory defaults so a
 * client may send a partial profile; explicit invalid values are rejected.
 */
function hostGeometryInput(value: unknown): HostGeometry | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    throw new TermError("E_HTTP_BODY", "geometry must be an object", { status: 400 });
  }
  const mode = validateSetting(SETTING_KEYS.geometryMode, value.mode ?? "adaptive");
  const cols = Number(validateSetting(SETTING_KEYS.geometryCols, value.cols ?? 80));
  const rows = Number(validateSetting(SETTING_KEYS.geometryRows, value.rows ?? 24));
  const fontScale = validateSetting(SETTING_KEYS.geometryFontScale, value.fontScale ?? "none");
  const minFontPx = Number(validateSetting(SETTING_KEYS.geometryMinFontPx, value.minFontPx ?? 10));
  return {
    mode: mode as HostGeometry["mode"],
    cols,
    rows,
    fontScale: fontScale as HostGeometry["fontScale"],
    minFontPx,
  };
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
  const approvals = options.approvals ?? new ApprovalStore();
  const sockets = new Map<string, SocketState>();
  const controlToken = createControlToken();
  let hostLock: HostLock | null = null;
  try {
    hostLock = acquireHostLock(store.home, controlToken);
  } catch (error) {
    if (ownsStore) store.close();
    throw error;
  }
  const manager = new SessionManager({
    store,
    vault,
    pty,
    ssh,
    approvals,
    coreWasm: options.coreWasm,
    home: options.home,
    log,
    hooks: {
      send(socketId, payload) {
        sockets.get(socketId)?.send?.(payload);
      },
      sendBinary(socketId, data) {
        sockets.get(socketId)?.send?.(data);
      },
      bind(socketId, paneId, sessionId, generation) {
        const socket = sockets.get(socketId);
        if (socket === undefined) return;
        socket.panes.set(paneId, { sessionId, generation });
        socket.fence.reset(paneId);
      },
      unbind(socketId, paneId) {
        const socket = sockets.get(socketId);
        socket?.panes.delete(paneId);
        socket?.fence.reset(paneId);
      },
      hostWrite(socketId, paneId) {
        const socket = sockets.get(socketId);
        if (socket === undefined) return undefined;
        socket.fence.hostWrite(paneId);
        return socket.fence.last(paneId) + 1;
      },
    },
  });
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

  const sessionRecord = (value: unknown): SessionRecord => {
    try {
      return manager.resolve(value);
    } catch (error) {
      if (error instanceof TermError) throw error;
      throw new TermError("E_SESSION_NOT_FOUND", "session not found", { status: 404 });
    }
  };

  const legacySessionRecord = (value: unknown): SessionRecord => {
    try {
      return sessionRecord(value);
    } catch (error) {
      if (error instanceof TermError && error.code === "E_SESSION_NOT_FOUND") {
        throw new TermError("E_PANE_NOT_FOUND", `pane ${String(value)} does not exist`, {
          status: 404,
        });
      }
      throw error;
    }
  };

  const writeSessionBody = (session: SessionRecord, body: string): void => {
    manager.write(session.id, Buffer.from(body, "utf8"));
  };

  const revokeSocket = async (socket: SocketState): Promise<void> => {
    if (socket.revoked) return;
    socket.revoked = true;
    sockets.delete(socket.id);
    socket.panes.clear();
    await manager.detachSocket(socket.id);
    socket.send?.({
      type: "error",
      code: "E_AUTH_DENIED",
      status: 401,
      message: "session revoked",
    });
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
      const result = await checkTermUpdate(optionsUpdate);
      json(res, 200, { ...result, liveSessions: manager.liveSessions() });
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

    // Local control channel: a valid bearer token is checked before the body
    // and before cookie/CSRF checks. It is never accepted from query/cookie.
    const bearer = parseBearer(req);
    let controlAuth = false;
    if (bearer !== null) {
      if (!tokenMatches(bearer, controlToken)) {
        json(res, 401, {
          error: "E_AUTH_DENIED",
          code: "E_AUTH_DENIED",
          status: 401,
          message: "invalid control token",
        });
        return true;
      }
      controlAuth = true;
    }

    /**
     * Same-site cookies are port-agnostic, so a page on any other loopback
     * port could otherwise POST here with the session cookie. Mutations must
     * carry the header an HTML form cannot set, an allowed (or absent) Origin,
     * and a JSON content type when a body is present. This covers login and
     * logout as well as every pane/scriptlet/key/host mutation.
     */
    const mutating = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
    if (mutating && !controlAuth) {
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
    if (mutating && controlAuth) {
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
      json(
        res,
        200,
        controlAuth
          ? { status: "ok", name: "sure-agent-term", ok: true, pid: process.pid }
          : { status: "ok", name: "sure-agent-term" },
      );
      return true;
    }

    let session: AuthSession | null = null;
    if (!controlAuth) {
      session = await requireSession(req, res);
      if (session === null) return true;
    }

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
      if (controlAuth) {
        json(res, 200, { control: true });
        return true;
      }
      json(res, 200, { identity: session!.identity, expiresAt: session!.expiresAt });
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
        geometry: hostGeometryInput(body.geometry),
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
      const session = request.sessionId === undefined ? legacySessionRecord(request.pane) : sessionRecord(request.sessionId);
      if (scriptlet.mode === "auto") {
        writeSessionBody(session, scriptlet.body);
        json(res, 200, { ran: true, sessionId: session.id, pane: session.paneId });
        return true;
      }
      const approval = approvals.create({
        scriptletId: scriptlet.id,
        sessionId: session.id,
        ...(session.paneId === null ? {} : { pane: session.paneId }),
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
      const session = sessionRecord(approval.sessionId);
      writeSessionBody(session, approval.body);
      json(res, 200, {
        ok: true,
        ran: true,
        approvalId: approval.id,
        scriptletId: approval.scriptletId,
        sessionId: approval.sessionId,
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

    if (method === "GET" && pathname === "/api/sessions") {
      json(res, 200, { sessions: manager.list() });
      return true;
    }
    if (method === "POST" && pathname === "/api/sessions") {
      const body = await readJson(req);
      const kind = body.kind;
      if (kind !== "local" && kind !== "ssh") {
        throw new TermError("E_HTTP_BODY", "kind must be 'local' or 'ssh'", { status: 400 });
      }
      const session = await manager.create({
        kind,
        ...(body.hostId === undefined ? {} : { hostId: integer(body.hostId, "hostId", 1, Number.MAX_SAFE_INTEGER) }),
        ...(typeof body.title === "string" ? { title: body.title } : {}),
        ...(body.cols === undefined ? {} : { cols: integer(body.cols, "cols", 1, 65535) }),
        ...(body.rows === undefined ? {} : { rows: integer(body.rows, "rows", 1, 65535) }),
        ...(isRecord(body.geometry) ? { geometry: body.geometry } : {}),
        ...(typeof body.socketId === "string" ? { socketId: body.socketId } : {}),
      });
      json(res, 201, { session });
      return true;
    }
    const sessionPath = /^\/api\/sessions\/([^/]+)(?:\/(attach|detach|send|wait|screen|geometry))?$/.exec(pathname);
    if (sessionPath) {
      const id = decodeURIComponent(sessionPath[1]);
      const action = sessionPath[2];
      if (action === "attach" && method === "POST") {
        const body = await readJson(req);
        if (typeof body.socketId !== "string") {
          throw new TermError("E_HTTP_BODY", "socketId is required", { status: 400 });
        }
        const attached = await manager.attach(id, body.socketId);
        json(res, 200, { session: attached.session, paneId: attached.paneId });
        return true;
      }
      if (action === "detach" && method === "POST") {
        await manager.detach(id);
        json(res, 200, { ok: true, session: manager.get(id) });
        return true;
      }
      if (action === "send" && method === "POST") {
        const body = await readJson(req);
        manager.send(id, {
          ...(typeof body.text === "string" ? { text: body.text } : {}),
          ...(typeof body.b64 === "string" ? { b64: body.b64 } : {}),
          ...(body.enter === true ? { enter: true } : {}),
          ...(body.bracketedPaste === true ? { bracketedPaste: true } : {}),
        });
        json(res, 200, { ok: true });
        return true;
      }
      if (action === "wait" && method === "POST") {
        const body = await readJson(req);
        const match = requireString(body.match, "match");
        const controller = new AbortController();
        req.on("close", () => controller.abort());
        res.on("close", () => controller.abort());
        const result = await manager.wait(id, {
          match,
          ...(body.regex === true ? { regex: true } : {}),
          ...(body.timeoutMs === undefined ? {} : { timeoutMs: integer(body.timeoutMs, "timeoutMs", 100, 60000) }),
          ...(body.view === "screen" || body.view === "scrollback" ? { view: body.view } : {}),
          signal: controller.signal,
        });
        if (result === null) {
          json(res, 200, { aborted: true });
          return true;
        }
        json(res, 200, result);
        return true;
      }
      if (action === "screen" && method === "GET") {
        const view = url.searchParams.get("view");
        const lines = url.searchParams.get("lines");
        json(
          res,
          200,
          manager.screen(id, {
            ...(view === "screen" || view === "scrollback" ? { view } : {}),
            ...(lines === null ? {} : { lines: integer(Number(lines), "lines", 1, 2000) }),
            ...(url.searchParams.get("historyOnly") === "1" ? { historyOnly: true } : {}),
            ...(url.searchParams.get("ansi") === "1" ? { ansi: true } : {}),
          }),
        );
        return true;
      }
      if (action === "geometry" && method === "PUT") {
        const body = await readJson(req);
        json(res, 200, { session: manager.setGeometry(id, body) });
        return true;
      }
      if (action === undefined && method === "DELETE") {
        await manager.kill(id);
        json(res, 200, { ok: true });
        return true;
      }
    }

    if (method === "GET" && pathname === "/api/settings") {
      json(res, 200, {
        settings: getHostSettings(store),
        entries: describeSettings(store),
      });
      return true;
    }
    if (method === "PUT" && pathname === "/api/settings") {
      const body = await readJson(req);
      json(res, 200, { settings: updateHostSettings(store, body) });
      return true;
    }

    const legacyPane = (session: ReturnType<SessionManager["list"]>[number]) => ({
      id: session.paneId,
      kind: session.kind,
      hostId: session.hostId,
      hostName: session.hostName,
      cols: session.geometry.cols,
      rows: session.geometry.rows,
      alive: session.state !== "exited",
    });

    if (method === "GET" && pathname === "/api/panes") {
      json(res, 200, { panes: manager.attached().map(legacyPane) });
      return true;
    }
    if (method === "POST" && pathname === "/api/panes") {
      const body = await readJson(req);
      const kind = body.kind;
      if (kind !== "local" && kind !== "ssh") {
        throw new TermError("E_PANE_KIND", "kind must be 'local' or 'ssh'", { status: 400 });
      }
      const session = await manager.create({
        kind,
        ...(body.hostId === undefined ? {} : { hostId: integer(body.hostId, "hostId", 1, Number.MAX_SAFE_INTEGER) }),
        ...(body.cols === undefined ? {} : { cols: integer(body.cols, "cols", 1, 65535) }),
        ...(body.rows === undefined ? {} : { rows: integer(body.rows, "rows", 1, 65535) }),
        ...(typeof body.socketId === "string"
          ? { socketId: body.socketId }
          : sockets.size > 0
            ? { socketId: sockets.keys().next().value as string }
            : { legacyPane: true }),
      });
      json(res, 201, { pane: legacyPane(session) });
      return true;
    }
    const paneDelete = /^\/api\/panes\/(\d+)$/.exec(pathname);
    if (method === "DELETE" && paneDelete) {
      const session = legacySessionRecord(Number(paneDelete[1]));
      await manager.kill(session.id);
      json(res, 200, { ok: true });
      return true;
    }
    const paneResize = /^\/api\/panes\/(\d+)\/resize$/.exec(pathname);
    if (method === "POST" && paneResize) {
      const session = legacySessionRecord(Number(paneResize[1]));
      const body = await readJson(req);
      const updated = manager.resize(session.id, body.cols, body.rows);
      json(res, 200, { ok: true, cols: updated.geometry.cols, rows: updated.geometry.rows });
      return true;
    }

    const bufferSession = (): SessionRecord => {
      const sessionId = url.searchParams.get("session");
      if (sessionId !== null) return sessionRecord(sessionId);
      return legacySessionRecord(url.searchParams.get("pane"));
    };
    const bufferWindow = (session: SessionRecord): ReturnType<typeof sliceBuffer> => {
      const all = manager.bufferLines(session.id);
      const offset = queryInteger(url, "offset", 0, 0, Number.MAX_SAFE_INTEGER);
      const limit = queryInteger(url, "limit", BUFFER_DEFAULT_LIMIT, 1, BUFFER_MAX_LIMIT);
      if (offset > all.length) {
        throw new TermError(
          "E_BUFFER_RANGE",
          `offset ${offset} is past the end of ${all.length} buffered line(s)`,
          { status: 416, details: { total: all.length, offset } },
        );
      }
      return sliceBuffer(session.paneId ?? 0, all, offset, clampBufferLimit(limit));
    };

    if (method === "GET" && pathname === "/api/buffer") {
      const session = bufferSession();
      const slice = bufferWindow(session);
      json(res, 200, {
        pane: session.paneId,
        sessionId: session.id,
        lines: slice.lines,
        total: slice.total,
        truncated: slice.truncated,
      });
      return true;
    }
    if (method === "GET" && pathname === "/api/buffer/export") {
      const session = bufferSession();
      const slice = bufferWindow(session);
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
            pane: session.paneId,
            sessionId: session.id,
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
      if (body.sessionId !== undefined || body.pane !== undefined) {
        const session =
          body.sessionId === undefined
            ? legacySessionRecord(body.pane)
            : sessionRecord(body.sessionId);
        manager.clearBuffer(session.id);
        json(res, 200, { ok: true, cleared: 1 });
        return true;
      }
      let cleared = 0;
      for (const session of manager.list()) {
        manager.clearBuffer(session.id);
        cleared += 1;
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
          panes: new Map(),
          fence: new WriteFence(),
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

        const bindingFor = (paneValue: unknown) => {
          const paneId = integer(paneValue, "pane", 0, 255);
          const binding = socket.panes.get(paneId);
          if (binding === undefined) {
            send({
              type: "error",
              code: "forbidden",
              status: 403,
              pane: paneId,
              message: "pane is not owned by this socket",
            });
            return null;
          }
          const session = manager.resolve(binding.sessionId);
          if (
            session.ownerSocketId !== socket.id ||
            session.paneId !== paneId ||
            session.attachGeneration !== binding.generation
          ) {
            send({
              type: "error",
              code: "forbidden",
              status: 403,
              pane: paneId,
              message: "pane is not owned by this socket",
            });
            return null;
          }
          return { paneId, session };
        };

        if (message.type === "write") {
          const bound = bindingFor(message.pane);
          if (bound === null) return;
          let bytes: Buffer;
          try {
            bytes = decodeBase64(message.b64, "b64");
          } catch {
            send({ type: "error", code: "invalid", status: 400, message: "b64 must be base64" });
            return;
          }
          try {
            socket.fence.accept(bound.paneId, message.seq as number);
          } catch (error) {
            if (error instanceof TermError && error.code === "E_STALE_WRITE") {
              send({
                type: "error",
                code: "stale",
                status: 409,
                pane: bound.paneId,
                expected: error.expected,
                got: error.got,
              });
              return;
            }
            throw error;
          }
          try {
            manager.write(bound.session.id, bytes, { host: false });
          } catch (error) {
            const code = error instanceof TermError ? error.code : "E_PTY_CLOSED";
            send({ type: "error", code, status: 409, message: "the session is closed" });
          }
          return;
        }

        if (message.type === "resize") {
          const bound = bindingFor(message.pane);
          if (bound === null) return;
          try {
            manager.resize(
              bound.session.id,
              integer(message.cols, "cols", 1, 65535),
              integer(message.rows, "rows", 1, 65535),
            );
          } catch (error) {
            const code = error instanceof TermError ? error.code : "E_HOST_INTERNAL";
            send({
              type: "error",
              code,
              status: error instanceof TermError ? statusOf(error) : 500,
              message: "resize failed",
            });
          }
          return;
        }

        if (message.type === "close") {
          const bound = bindingFor(message.pane);
          if (bound === null) return;
          try {
            await manager.kill(bound.session.id);
            send({ type: "status", pane: bound.paneId, state: "closed" });
          } catch {
            send({ type: "error", code: "invalid", status: 404, message: "unknown pane" });
          }
          return;
        }

        if (message.type === "group") {
          try {
            if (socket.panes.size === 0) {
              send({ type: "error", code: "forbidden", status: 403, message: "no owned sessions in group" });
              return;
            }
            const group = integer(message.group, "group", 0, 255);
            const payload = decodeBase64(message.b64, "b64");
            const bridge = await codecBridge();
            const frame = bridge.encodeGroup(group, payload);
            const decoded = bridge.decodeFrame(frame);
            if (decoded.kind !== "group" || decoded.pane !== group) {
              throw new TermError("E_FRAME_INVALID", "group did not round-trip", { status: 400 });
            }
            send(frame);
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
        await manager.detachSocket(socket.id);
      },
    });
  } catch (error) {
    hostLock?.release();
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
  try {
    writeRuntimeFile(store.home, {
      pid: process.pid,
      uiUrl: host.uiUrl,
      token: controlToken,
      startedAt: new Date().toISOString(),
    });
  } catch (error) {
    await host.close();
    hostLock?.release();
    if (ownsStore) store.close();
    throw error;
  }

  let closed = false;
  const closeAll = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      await manager.closeAll();
    } finally {
      clearRuntimeFile(store.home, process.pid, controlToken);
      hostLock?.release();
      if (codec !== null) {
        codec.close();
        codec = null;
      }
      await host.close();
      if (ownsStore) store.close();
    }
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
