// SPDX-License-Identifier: MIT
// Tier-1 persistent sessions. The PTY/SSH child, the headless screen model and
// the bounded CoreBridge live in this process; a socket drop only detaches. A
// host restart ends every session. The manager is transport-neutral: the server
// supplies socket send/bind hooks and owns the per-socket write fences.
import { randomUUID } from "node:crypto";
import { runInNewContext } from "node:vm";

import type { ApprovalStore } from "./approvals.js";
import { CoreBridge, type CoreWasmSource } from "./core-bridge.js";
import { TermError } from "./errors.js";
import { createHeadlessEmulator, type HeadlessEmulator, type SerializeOptions } from "./headless.js";
import type { PtyHandle, PtyPort, SshPort, SshSession, VaultPort } from "./ports.js";
import {
  getHostSettings,
  type FontScaleMode,
  type GeometryMode,
  type HostSettings,
} from "./settings-policy.js";
import type { TermStore } from "./store.js";

export const MAX_SESSIONS = 255;
export const SNAPSHOT_CHUNK_RAW_BYTES = 192 * 1024;
export const MAX_SNAPSHOT_RAW_BYTES = 4 * 1024 * 1024;
export const ANSI_CAP_BYTES = 256 * 1024;
export const HIGH_WATER_BYTES = 256 * 1024;
export const LOW_WATER_BYTES = 64 * 1024;
export const PENDING_CAP_BYTES = 2 * 1024 * 1024;
export const RELAY_CHUNK_BYTES = (1 << 20) - 2;
const SNAPSHOT_SCROLLBACK = 2000;

export type SessionState = "attached" | "detached" | "exited";
export type ScreenView = "screen" | "scrollback";

export interface SessionGeometry {
  readonly mode: GeometryMode;
  readonly cols: number;
  readonly rows: number;
  readonly fontScale: FontScaleMode;
  readonly minFontPx: number;
  readonly resizable: boolean;
}

export interface SessionSummary {
  readonly id: string;
  readonly kind: "local" | "ssh";
  readonly hostId: number | null;
  readonly hostName: string;
  readonly title: string;
  readonly state: SessionState;
  readonly exitCode: number | null;
  readonly attachedSocketId: string | null;
  readonly paneId: number | null;
  readonly geometry: SessionGeometry;
  readonly activeBuffer: "normal" | "alternate";
  readonly createdAt: string;
  readonly lastActivityAt: string;
  readonly detachedAt: string | null;
}

export interface SessionHooks {
  send(socketId: string, payload: unknown): void;
  sendBinary(socketId: string, data: Buffer): void;
  bind(socketId: string, paneId: number, sessionId: string, generation: number): void;
  unbind(socketId: string, paneId: number): void;
  /** A host-side write consumed a client sequence; returns the next expected. */
  hostWrite?(socketId: string, paneId: number): number | undefined;
}

export interface SessionManagerOptions {
  readonly store: TermStore;
  readonly vault: VaultPort;
  readonly pty: PtyPort;
  readonly ssh: SshPort;
  readonly approvals: ApprovalStore;
  readonly hooks: SessionHooks;
  readonly coreWasm?: CoreWasmSource;
  readonly home?: string;
  readonly log?: (message: string) => void;
  readonly now?: () => number;
  /** Disable the interval for deterministic tests. */
  readonly reaper?: boolean;
  /** Test seam for the snapshot ladder; production uses 4 MiB. */
  readonly maxSnapshotBytes?: number;
  /** Test seam for the non-pausable queue cap; production uses 2 MiB. */
  readonly pendingCapBytes?: number;
}

export interface CreateSessionInput {
  readonly kind: "local" | "ssh";
  readonly hostId?: number;
  readonly title?: string;
  readonly cols?: number;
  readonly rows?: number;
  readonly geometry?: Partial<Omit<SessionGeometry, "resizable">>;
  readonly socketId?: string;
  /** Legacy /api/panes compatibility: reserve a pane id without an owner. */
  readonly legacyPane?: boolean;
}

export interface ScreenQuery {
  readonly view?: ScreenView;
  readonly lines?: number;
  readonly historyOnly?: boolean;
  readonly ansi?: boolean;
}

export interface ScreenResult {
  readonly sessionId: string;
  readonly activeBuffer: "normal" | "alternate";
  readonly cols: number;
  readonly rows: number;
  readonly cursor: { readonly x: number; readonly y: number };
  readonly lines?: readonly string[];
  readonly ansi?: string;
  readonly truncated?: boolean;
}

export interface WaitOptions {
  readonly match: string;
  readonly regex?: boolean;
  readonly timeoutMs?: number;
  readonly view?: ScreenView;
  readonly signal?: AbortSignal;
}

export interface WaitResult {
  readonly matched: true;
  readonly line: string;
  readonly screen: ScreenResult;
}

export interface SessionRecord {
  readonly id: string;
  readonly kind: "local" | "ssh";
  hostId: number | null;
  hostName: string;
  title: string;
  state: SessionState;
  exitCode: number | null;
  exitReason: string | null;
  ownerSocketId: string | null;
  paneId: number | null;
  attachGeneration: number;
  geometry: SessionGeometry;
  readonly createdAt: string;
  lastActivityAt: string;
  detachedAt: string | null;
  readonly bridge: CoreBridge;
  readonly emulator: HeadlessEmulator;
  readonly pty?: PtyHandle;
  readonly ssh?: SshSession;
  readonly detach: Array<() => void>;
  outputSeq: number;
  inFlightBytes: number;
  paused: boolean;
  pausedForBarrier: boolean;
  pausable: boolean;
  barrierActive: boolean;
  pendingPostBarrier: Buffer[];
  pendingPostBarrierBytes: number;
  pendingBackpressure: Buffer[];
  pendingBackpressureBytes: number;
  droppedBytes: number;
  closed: boolean;
}

function nowIso(clock: () => number): string {
  return new Date(clock()).toISOString();
}

function defaultShell(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return env.SURE_TERM_SHELL || env.COMSPEC || "powershell.exe";
  }
  return env.SURE_TERM_SHELL || env.SHELL || "/bin/sh";
}

function integer(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new TermError("E_HTTP_BODY", `${field} must be an integer in ${min}..${max}`, {
      status: 400,
    });
  }
  return value;
}

function normalLines(emulator: HeadlessEmulator): string[] {
  const buffer = emulator.terminal.buffer.normal;
  const lines: string[] = [];
  for (let index = 0; index < buffer.length; index += 1) {
    const line = buffer.getLine(index);
    lines.push(line === undefined ? "" : line.translateToString(true));
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.slice(-2000);
}

function activeLines(emulator: HeadlessEmulator): string[] {
  const buffer = emulator.terminal.buffer.active;
  const lines: string[] = [];
  for (let row = 0; row < emulator.terminal.rows; row += 1) {
    const line = buffer.getLine(buffer.viewportY + row);
    lines.push(line === undefined ? "" : line.translateToString(true));
  }
  return lines;
}

export class SessionManager {
  readonly #store: TermStore;
  readonly #vault: VaultPort;
  readonly #pty: PtyPort;
  readonly #ssh: SshPort;
  readonly #approvals: ApprovalStore;
  readonly #hooks: SessionHooks;
  readonly #coreWasm?: CoreWasmSource;
  readonly #home?: string;
  readonly #log: (message: string) => void;
  readonly #now: () => number;
  readonly #maxSnapshotBytes: number;
  readonly #pendingCapBytes: number;
  readonly #sessions = new Map<string, SessionRecord>();
  readonly #panes = new Map<number, SessionRecord>();
  #reaper: ReturnType<typeof setInterval> | null = null;
  #closed = false;

  constructor(options: SessionManagerOptions) {
    this.#store = options.store;
    this.#vault = options.vault;
    this.#pty = options.pty;
    this.#ssh = options.ssh;
    this.#approvals = options.approvals;
    this.#hooks = options.hooks;
    this.#coreWasm = options.coreWasm;
    this.#home = options.home;
    this.#log = options.log ?? (() => {});
    this.#now = options.now ?? Date.now;
    this.#maxSnapshotBytes = options.maxSnapshotBytes ?? MAX_SNAPSHOT_RAW_BYTES;
    this.#pendingCapBytes = options.pendingCapBytes ?? PENDING_CAP_BYTES;
    if (options.reaper !== false) {
      this.#reaper = setInterval(() => this.sweep(), 60_000);
      this.#reaper.unref?.();
    }
  }

  settings(): HostSettings {
    return getHostSettings(this.#store);
  }

  list(): SessionSummary[] {
    this.sweep();
    return [...this.#sessions.values()].map((session) => this.summary(session));
  }

  attached(): SessionSummary[] {
    return [...this.#panes.values()].map((session) => this.summary(session));
  }

  get(sessionId: string): SessionSummary | null {
    const session = this.#sessions.get(sessionId);
    return session === undefined ? null : this.summary(session);
  }

  resolve(value: unknown): SessionRecord {
    if (typeof value === "string" && this.#sessions.has(value)) {
      return this.#sessions.get(value)!;
    }
    const numeric = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
    if (typeof numeric === "number" && this.#panes.has(numeric)) {
      return this.#panes.get(numeric)!;
    }
    throw new TermError("E_SESSION_NOT_FOUND", "session not found", { status: 404 });
  }

  byPane(paneId: number): SessionRecord | null {
    return this.#panes.get(paneId) ?? null;
  }

  async create(input: CreateSessionInput): Promise<SessionSummary> {
    this.sweep();
    const settings = this.settings();
    const cols = integer(input.cols ?? settings.geometryCols, "cols", 1, 65535);
    const rows = integer(input.rows ?? settings.geometryRows, "rows", 1, 65535);
    const host = input.hostId === undefined ? null : this.#store.hosts.get(integer(input.hostId, "hostId", 1, Number.MAX_SAFE_INTEGER));
    if (input.kind === "ssh" && host === null) {
      throw new TermError("E_HOST_NOT_FOUND", "the SSH host is not in the store", { status: 404 });
    }
    if (this.#sessions.size >= MAX_SESSIONS) {
      throw new TermError("E_SESSION_LIMIT", "the session table is full", { status: 429 });
    }
    if (input.socketId === undefined && input.legacyPane !== true) {
      const detached = [...this.#sessions.values()].filter(
        (candidate) => candidate.state === "detached",
      ).length;
      if (detached >= settings.maxDetachedSessions) {
        throw new TermError(
          "E_SESSION_LIMIT",
          `detached session limit (${settings.maxDetachedSessions}) reached`,
          { status: 429 },
        );
      }
    }
    const bridge = await CoreBridge.open({ wasm: this.#coreWasm });
    let emulator: HeadlessEmulator;
    try {
      emulator = await createHeadlessEmulator(cols, rows);
    } catch (error) {
      bridge.close();
      throw error;
    }
    const requested = input.geometry ?? {};
    if (
      requested.mode !== undefined &&
      requested.mode !== "adaptive" &&
      requested.mode !== "fixed"
    ) {
      throw new TermError("E_SETTING_INVALID", "geometry.mode is invalid", { status: 400 });
    }
    if (
      requested.fontScale !== undefined &&
      requested.fontScale !== "none" &&
      requested.fontScale !== "fit-floor"
    ) {
      throw new TermError("E_SETTING_INVALID", "geometry.fontScale is invalid", { status: 400 });
    }
    if (
      requested.cols !== undefined &&
      (!Number.isInteger(requested.cols) || requested.cols < 20 || requested.cols > 500)
    ) {
      throw new TermError("E_SETTING_INVALID", "geometry.cols must be 20..500", { status: 400 });
    }
    if (
      requested.rows !== undefined &&
      (!Number.isInteger(requested.rows) || requested.rows < 5 || requested.rows > 200)
    ) {
      throw new TermError("E_SETTING_INVALID", "geometry.rows must be 5..200", { status: 400 });
    }
    if (
      requested.minFontPx !== undefined &&
      (!Number.isInteger(requested.minFontPx) ||
        requested.minFontPx < 6 ||
        requested.minFontPx > 18)
    ) {
      throw new TermError("E_SETTING_INVALID", "geometry.minFontPx must be 6..18", {
        status: 400,
      });
    }
    const geometryBase = host?.geometry ?? null;
    const geometry: SessionGeometry = {
      mode: requested.mode ?? geometryBase?.mode ?? settings.geometryMode,
      cols: requested.cols ?? geometryBase?.cols ?? cols,
      rows: requested.rows ?? geometryBase?.rows ?? rows,
      fontScale: requested.fontScale ?? geometryBase?.fontScale ?? settings.geometryFontScale,
      minFontPx: requested.minFontPx ?? geometryBase?.minFontPx ?? settings.geometryMinFontPx,
      resizable: true,
    };
    const session: SessionRecord = {
      id: `ses_${randomUUID().slice(0, 8)}`,
      kind: input.kind,
      hostId: host?.id ?? null,
      hostName: host?.name ?? "Local shell",
      title: input.title ?? (host?.name ?? "Local shell"),
      state: "detached",
      exitCode: null,
      exitReason: null,
      ownerSocketId: null,
      paneId: null,
      attachGeneration: 0,
      geometry,
      createdAt: nowIso(this.#now),
      lastActivityAt: nowIso(this.#now),
      detachedAt: nowIso(this.#now),
      bridge,
      emulator,
      detach: [],
      outputSeq: 0,
      inFlightBytes: 0,
      paused: false,
      pausedForBarrier: false,
      pausable: true,
      barrierActive: false,
      pendingPostBarrier: [],
      pendingPostBarrierBytes: 0,
      pendingBackpressure: [],
      pendingBackpressureBytes: 0,
      droppedBytes: 0,
      closed: false,
    };
    try {
      if (input.kind === "local") {
        const handle = await this.#pty.spawn({
          command: defaultShell(process.env, process.platform),
          args: [],
          cwd: this.#home,
          cols: geometry.cols,
          rows: geometry.rows,
        });
        (session as { pty?: PtyHandle }).pty = handle;
        session.geometry = { ...session.geometry, resizable: handle.resizable ?? true };
        session.pausable = handle.pausable ?? typeof handle.pause === "function";
        session.detach.push(
          handle.onData((data) => this.#onData(session, Buffer.from(data))),
        );
        session.detach.push(
          handle.onExit((exitCode) => this.#onExit(session, exitCode, null)),
        );
      } else {
        const record = host!;
        const credentials = await this.#credentials(record.id);
        const ssh = await this.#ssh.connect({
          host: record.address,
          port: record.port,
          username: record.username,
          hostKey: "accept-new",
          cols: geometry.cols,
          rows: geometry.rows,
          ...credentials,
        });
        (session as { ssh?: SshSession }).ssh = ssh;
        session.pausable = ssh.pausable ?? typeof ssh.pause === "function";
        session.detach.push(ssh.onData((data) => this.#onData(session, Buffer.from(data))));
        session.detach.push(ssh.onExit((reason) => this.#onExit(session, null, reason)));
      }
      this.#sessions.set(session.id, session);
      if (typeof input.socketId === "string") {
        await this.attach(session.id, input.socketId);
      } else if (input.legacyPane === true) {
        const paneId = this.#allocatePaneId();
        session.paneId = paneId;
        this.#panes.set(paneId, session);
      }
      return this.summary(session);
    } catch (error) {
      session.closed = true;
      for (const detach of session.detach) {
        try {
          detach();
        } catch {
          // Ignore cleanup failures.
        }
      }
      try {
        if (session.pty) session.pty.kill("SIGTERM");
        else if (session.ssh) await session.ssh.close();
      } catch {
        // Ignore cleanup failures.
      }
      session.emulator.dispose();
      session.bridge.close();
      throw error;
    }
  }

  async #credentials(hostId: number): Promise<{ password?: string; privateKey?: string }> {
    const read = async (name: string): Promise<string | null> => {
      const value = await this.#vault.get(name);
      return value === null ? null : Buffer.from(value).toString("utf8");
    };
    const credentials: { password?: string; privateKey?: string } = {};
    const password = await read(`host:${hostId}:password`);
    if (password !== null) credentials.password = password;
    const privateKey = await read(`host:${hostId}:privateKey`);
    if (privateKey !== null) credentials.privateKey = privateKey;
    return credentials;
  }

  #summary(session: SessionRecord): SessionSummary {
    return this.summary(session);
  }

  summary(session: SessionRecord): SessionSummary {
    return {
      id: session.id,
      kind: session.kind,
      hostId: session.hostId,
      hostName: session.hostName,
      title: session.title,
      state: session.state,
      exitCode: session.exitCode,
      attachedSocketId: session.ownerSocketId,
      paneId: session.paneId,
      geometry: session.geometry,
      activeBuffer: session.emulator.terminal.buffer.active.type,
      createdAt: session.createdAt,
      lastActivityAt: session.lastActivityAt,
      detachedAt: session.detachedAt,
    };
  }

  #onData(session: SessionRecord, bytes: Buffer): void {
    if (session.closed || bytes.length === 0) return;
    if (session.barrierActive) {
      session.pendingPostBarrier.push(Buffer.from(bytes));
      session.pendingPostBarrierBytes += bytes.length;
      if (session.pendingPostBarrierBytes > this.#pendingCapBytes) {
        let excess = session.pendingPostBarrierBytes - this.#pendingCapBytes;
        while (excess > 0 && session.pendingPostBarrier.length > 0) {
          const dropped = session.pendingPostBarrier.shift()!;
          session.pendingPostBarrierBytes -= dropped.length;
          session.droppedBytes += dropped.length;
          excess -= dropped.length;
        }
        this.#log(`session ${session.id}: barrier queue truncated (${session.droppedBytes} bytes)`);
      }
      return;
    }
    if (session.paused && !session.pausable) {
      this.#queueBackpressure(session, bytes);
      return;
    }
    this.#submitOutput(session, bytes, true);
  }

  #queueBackpressure(session: SessionRecord, bytes: Buffer): void {
    session.pendingBackpressure.push(Buffer.from(bytes));
    session.pendingBackpressureBytes += bytes.length;
    if (session.pendingBackpressureBytes > this.#pendingCapBytes) {
      let excess = session.pendingBackpressureBytes - this.#pendingCapBytes;
      while (excess > 0 && session.pendingBackpressure.length > 0) {
        const dropped = session.pendingBackpressure.shift()!;
        session.pendingBackpressureBytes -= dropped.length;
        session.droppedBytes += dropped.length;
        excess -= dropped.length;
      }
      this.#log(`session ${session.id}: pending queue truncated (${session.droppedBytes} bytes)`);
      if (session.ownerSocketId !== null && session.paneId !== null) {
        this.#hooks.send(session.ownerSocketId, {
          type: "status",
          pane: session.paneId,
          sessionId: session.id,
          state: "output-truncated",
          droppedBytes: session.droppedBytes,
        });
      }
    }
  }

  #pumpBackpressure(session: SessionRecord): void {
    if (session.closed || session.barrierActive) return;
    while (
      !session.paused &&
      session.inFlightBytes < HIGH_WATER_BYTES &&
      session.pendingBackpressure.length > 0
    ) {
      const chunk = session.pendingBackpressure.shift()!;
      session.pendingBackpressureBytes -= chunk.length;
      this.#submitOutput(session, chunk, true);
    }
    if (session.pendingBackpressure.length > 0 && !session.paused) {
      setImmediate(() => this.#pumpBackpressure(session));
    }
  }

  #submitOutput(session: SessionRecord, bytes: Buffer, forward: boolean): void {
    if (session.closed || bytes.length === 0) return;
    session.outputSeq += 1;
    session.inFlightBytes += bytes.length;
    session.lastActivityAt = nowIso(this.#now);
    session.emulator.terminal.write(bytes, () => {
      session.inFlightBytes -= bytes.length;
      if (
        session.inFlightBytes <= LOW_WATER_BYTES &&
        session.paused &&
        !session.pausedForBarrier &&
        !session.barrierActive
      ) {
        if (session.pausable) this.#resumeSource(session);
        else {
          session.paused = false;
          this.#pumpBackpressure(session);
        }
      }
    });
    if (forward && session.ownerSocketId !== null && session.paneId !== null) {
      const paneId = session.paneId;
      for (let offset = 0; offset < bytes.length; offset += RELAY_CHUNK_BYTES) {
        const end = Math.min(offset + RELAY_CHUNK_BYTES, bytes.length);
        this.#hooks.sendBinary(
          session.ownerSocketId,
          session.bridge.encodeData(paneId, bytes.subarray(offset, end)),
        );
      }
      this.#forwardOsc(session, bytes);
    }
    if (
      session.inFlightBytes >= HIGH_WATER_BYTES &&
      !session.paused &&
      !session.pausedForBarrier
    ) {
      this.#pauseSource(session, false);
    }
  }

  #forwardOsc(session: SessionRecord, bytes: Buffer): void {
    if (session.ownerSocketId === null || bytes[0] !== 0x1b) return;
    let event;
    try {
      event = session.bridge.parseOsc(bytes);
    } catch {
      return;
    }
    if (event === null) return;
    const payload: Record<string, unknown> = {
      type: "osc",
      pane: session.paneId,
      kind: event.kind,
    };
    if (event.exitCode !== undefined) payload.exitCode = event.exitCode;
    if (event.payload !== undefined) payload.b64 = event.payload.toString("base64");
    this.#hooks.send(session.ownerSocketId, payload);
  }

  #pauseSource(session: SessionRecord, barrier: boolean): void {
    if (barrier) session.pausedForBarrier = true;
    if (session.pausable) {
      session.pty?.pause?.();
      session.ssh?.pause?.();
    }
    session.paused = true;
  }

  #resumeSource(session: SessionRecord): void {
    if (session.pausable) {
      session.pty?.resume?.();
      session.ssh?.resume?.();
    }
    session.paused = false;
    session.pausedForBarrier = false;
    if (!session.pausable) this.#pumpBackpressure(session);
  }

  #onExit(session: SessionRecord, exitCode: number | null, reason: string | null): void {
    session.state = "exited";
    session.exitCode = exitCode;
    session.exitReason = reason;
    session.lastActivityAt = nowIso(this.#now);
    if (session.ownerSocketId !== null && session.paneId !== null) {
      this.#hooks.send(session.ownerSocketId, {
        type: "status",
        pane: session.paneId,
        sessionId: session.id,
        state: "exited",
        ...(exitCode === null ? {} : { exitCode }),
        ...(reason === null ? {} : { reason }),
      });
    }
    this.#approvals.cancelSession(session.id);
  }

  async attach(sessionId: string, socketId: string): Promise<{ session: SessionSummary; paneId: number }> {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) {
      throw new TermError("E_SESSION_NOT_FOUND", "session not found", { status: 404 });
    }
    if (session.closed) {
      throw new TermError("E_SESSION_EXITED", "session is closed", { status: 409 });
    }
    if (session.ownerSocketId !== null && session.paneId !== null) {
      const oldSocket = session.ownerSocketId;
      const oldPane = session.paneId;
      session.attachGeneration += 1;
      this.#hooks.unbind(oldSocket, oldPane);
      this.#hooks.send(oldSocket, {
        type: "status",
        pane: oldPane,
        sessionId: session.id,
        state: "detached",
      });
    }
    const paneId = this.#allocatePaneId();
    session.ownerSocketId = socketId;
    session.paneId = paneId;
    session.attachGeneration += 1;
    session.state = session.exitCode === null && session.state !== "exited" ? "attached" : "exited";
    session.detachedAt = null;
    this.#panes.set(paneId, session);
    this.#hooks.bind(socketId, paneId, session.id, session.attachGeneration);
    await this.#snapshot(session, socketId, paneId);
    return { session: this.summary(session), paneId };
  }

  async #snapshot(session: SessionRecord, socketId: string, paneId: number): Promise<void> {
    session.barrierActive = true;
    this.#pauseSource(session, true);
    try {
      await new Promise<void>((resolve) => session.emulator.terminal.write("", resolve));
      const barrierSeq = session.outputSeq;
      const built = this.#snapshotBytes(session);
      const snapshotId = `snap_${randomUUID()}`;
      const chunks: Buffer[] = [];
      for (let offset = 0; offset < built.bytes.length; offset += SNAPSHOT_CHUNK_RAW_BYTES) {
        chunks.push(built.bytes.subarray(offset, offset + SNAPSHOT_CHUNK_RAW_BYTES));
      }
      this.#hooks.send(socketId, {
        type: "snapshot-start",
        pane: paneId,
        sessionId: session.id,
        snapshotId,
        seq: barrierSeq,
        totalChunks: chunks.length,
        totalBytes: built.bytes.length,
        truncated: built.truncated,
        geometry: session.geometry,
        activeBuffer: session.emulator.terminal.buffer.active.type,
      });
      chunks.forEach((chunk, index) => {
        this.#hooks.send(socketId, {
          type: "snapshot-chunk",
          pane: paneId,
          snapshotId,
          index,
          b64: chunk.toString("base64"),
        });
      });
      this.#hooks.send(socketId, {
        type: "snapshot-end",
        pane: paneId,
        snapshotId,
        seq: barrierSeq,
      });
      const pending = session.pendingPostBarrier.splice(0);
      session.pendingPostBarrierBytes = 0;
      for (const chunk of pending) this.#submitOutput(session, chunk, true);
      if (session.droppedBytes > 0) {
        this.#hooks.send(socketId, {
          type: "status",
          pane: paneId,
          sessionId: session.id,
          state: "output-truncated",
          droppedBytes: session.droppedBytes,
        });
        session.droppedBytes = 0;
      }
    } finally {
      session.barrierActive = false;
      session.pausedForBarrier = false;
      if (session.inFlightBytes <= LOW_WATER_BYTES) this.#resumeSource(session);
    }
  }

  #snapshotBytes(session: SessionRecord): { bytes: Buffer; truncated: boolean } {
    const options: SerializeOptions = {
      scrollback: SNAPSHOT_SCROLLBACK,
      excludeModes: false,
      excludeAltBuffer: false,
    };
    let truncated = false;
    let text = session.emulator.serialize(options);
    if (Buffer.byteLength(text, "utf8") > this.#maxSnapshotBytes) {
      truncated = true;
      text = session.emulator.serialize({ ...options, scrollback: 500 });
    }
    if (Buffer.byteLength(text, "utf8") > this.#maxSnapshotBytes) {
      text = session.emulator.serialize({ ...options, scrollback: 0 });
    }
    if (session.emulator.cursorHidden) text += "\x1b[?25l";
    return { bytes: Buffer.from(text, "utf8"), truncated };
  }

  #allocatePaneId(): number {
    for (let candidate = 1; candidate <= MAX_SESSIONS; candidate += 1) {
      if (!this.#panes.has(candidate)) return candidate;
    }
    throw new TermError("E_SESSION_LIMIT", "the pane table is full", { status: 429 });
  }

  async detach(
    sessionId: string,
    options: { socketId?: string; paneId?: number; involuntary?: boolean } = {},
  ): Promise<void> {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) {
      throw new TermError("E_SESSION_NOT_FOUND", "session not found", { status: 404 });
    }
    if (session.ownerSocketId === null || session.paneId === null) return;
    if (options.socketId !== undefined && options.socketId !== session.ownerSocketId) return;
    if (options.paneId !== undefined && options.paneId !== session.paneId) return;
    const settings = this.settings();
    const detached = [...this.#sessions.values()].filter(
      (candidate) => candidate.state === "detached",
    ).length;
    if (!options.involuntary && detached >= settings.maxDetachedSessions) {
      throw new TermError(
        "E_SESSION_LIMIT",
        `detached session limit (${settings.maxDetachedSessions}) reached`,
        { status: 429 },
      );
    }
    const oldSocket = session.ownerSocketId;
    const oldPane = session.paneId;
    session.attachGeneration += 1;
    session.ownerSocketId = null;
    session.paneId = null;
    this.#panes.delete(oldPane);
    this.#hooks.unbind(oldSocket, oldPane);
    session.state = session.exitCode === null ? "detached" : "exited";
    session.detachedAt = nowIso(this.#now);
    if (settings.approvalOnDetach === "cancel") {
      this.#approvals.cancelSession(session.id);
    }
    this.#hooks.send(oldSocket, {
      type: "status",
      pane: oldPane,
      sessionId: session.id,
      state: "detached",
    });
    if (detached > settings.maxDetachedSessions) {
      this.#log(
        `session ${session.id}: detached count exceeds maxDetachedSessions (${settings.maxDetachedSessions})`,
      );
    }
  }

  async detachSocket(socketId: string): Promise<void> {
    const owned = [...this.#panes.entries()].filter(
      ([, session]) => session.ownerSocketId === socketId,
    );
    for (const [paneId, session] of owned) {
      await this.detach(session.id, { socketId, paneId, involuntary: true }).catch(() => {});
    }
  }

  async kill(sessionId: string): Promise<void> {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) {
      throw new TermError("E_SESSION_NOT_FOUND", "session not found", { status: 404 });
    }
    await this.#destroy(session);
  }

  async #destroy(session: SessionRecord): Promise<void> {
    if (session.closed) return;
    session.closed = true;
    if (session.ownerSocketId !== null && session.paneId !== null) {
      this.#hooks.unbind(session.ownerSocketId, session.paneId);
    }
    if (session.paneId !== null) this.#panes.delete(session.paneId);
    this.#sessions.delete(session.id);
    this.#approvals.cancelSession(session.id);
    for (const detach of session.detach) {
      try {
        detach();
      } catch {
        // Ignore cleanup failures.
      }
    }
    session.detach.length = 0;
    try {
      if (session.pty) session.pty.kill("SIGTERM");
      else if (session.ssh) await session.ssh.close();
    } catch {
      // The child may already be gone.
    }
    session.emulator.dispose();
    session.bridge.close();
  }

  resize(sessionId: string, cols: unknown, rows: unknown): SessionSummary {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) {
      throw new TermError("E_SESSION_NOT_FOUND", "session not found", { status: 404 });
    }
    const nextCols = integer(cols, "cols", 1, 65535);
    const nextRows = integer(rows, "rows", 1, 65535);
    if (session.geometry.mode === "fixed") {
      this.#status(session, "geometry-locked", {
        cols: session.geometry.cols,
        rows: session.geometry.rows,
      });
      this.#sendResizeFrame(session);
      return this.summary(session);
    }
    if (!session.geometry.resizable) {
      this.#status(session, "geometry-locked", {
        cols: session.geometry.cols,
        rows: session.geometry.rows,
        reason: "pty_not_resizable",
      });
      return this.summary(session);
    }
    session.pty?.resize(nextCols, nextRows);
    session.ssh?.resize(nextCols, nextRows);
    session.emulator.terminal.resize(nextCols, nextRows);
    session.geometry = { ...session.geometry, cols: nextCols, rows: nextRows };
    this.#status(session, "resized", { cols: nextCols, rows: nextRows });
    this.#sendResizeFrame(session);
    return this.summary(session);
  }

  setGeometry(sessionId: string, patch: Record<string, unknown>): SessionSummary {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) {
      throw new TermError("E_SESSION_NOT_FOUND", "session not found", { status: 404 });
    }
    const mode =
      patch.mode === undefined
        ? session.geometry.mode
        : patch.mode === "adaptive" || patch.mode === "fixed"
          ? patch.mode
          : (() => {
              throw new TermError("E_SETTING_INVALID", "mode must be adaptive or fixed", {
                status: 400,
              });
            })();
    const fontScale =
      patch.fontScale === undefined
        ? session.geometry.fontScale
        : patch.fontScale === "none" || patch.fontScale === "fit-floor"
          ? patch.fontScale
          : (() => {
              throw new TermError("E_SETTING_INVALID", "fontScale must be none or fit-floor", {
                status: 400,
              });
            })();
    const minFontPx =
      patch.minFontPx === undefined
        ? session.geometry.minFontPx
        : integer(patch.minFontPx, "minFontPx", 6, 18);
    const wantsSize = patch.cols !== undefined || patch.rows !== undefined;
    if (wantsSize && !session.geometry.resizable) {
      throw new TermError("E_PTY_NOT_RESIZABLE", "the PTY cannot be resized", { status: 409 });
    }
    const cols = patch.cols === undefined ? session.geometry.cols : integer(patch.cols, "cols", 20, 500);
    const rows = patch.rows === undefined ? session.geometry.rows : integer(patch.rows, "rows", 5, 200);
    if (wantsSize) {
      session.pty?.resize(cols, rows);
      session.ssh?.resize(cols, rows);
      session.emulator.terminal.resize(cols, rows);
      this.#status(session, "resized", { cols, rows });
      this.#sendResizeFrame(session);
    }
    session.geometry = { mode, cols, rows, fontScale, minFontPx, resizable: session.geometry.resizable };
    return this.summary(session);
  }

  #status(session: SessionRecord, state: string, extra: Record<string, unknown> = {}): void {
    if (session.ownerSocketId === null || session.paneId === null) return;
    this.#hooks.send(session.ownerSocketId, {
      type: "status",
      pane: session.paneId,
      sessionId: session.id,
      state,
      ...extra,
    });
  }

  #sendResizeFrame(session: SessionRecord): void {
    if (session.ownerSocketId === null || session.paneId === null) return;
    this.#hooks.sendBinary(
      session.ownerSocketId,
      session.bridge.encodeResize(session.paneId, session.geometry.cols, session.geometry.rows),
    );
  }

  write(sessionId: string, bytes: Uint8Array, options: { host?: boolean } = {}): void {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) {
      throw new TermError("E_SESSION_NOT_FOUND", "session not found", { status: 404 });
    }
    if (session.closed) {
      throw new TermError("E_SESSION_EXITED", "session is closed", { status: 409 });
    }
    if (session.pty) session.pty.write(bytes);
    else if (session.ssh) session.ssh.write(bytes);
    else throw new TermError("E_PTY_UNAVAILABLE", "session has no PTY or SSH", { status: 501 });
    if (
      options.host !== false &&
      session.ownerSocketId !== null &&
      session.paneId !== null
    ) {
      const expected = this.#hooks.hostWrite?.(session.ownerSocketId, session.paneId);
      if (expected !== undefined) {
        this.#hooks.send(session.ownerSocketId, {
          type: "status",
          pane: session.paneId,
          sessionId: session.id,
          state: "fence",
          expected,
        });
      }
    }
  }

  send(
    sessionId: string,
    input: { text?: string; b64?: string; enter?: boolean; bracketedPaste?: boolean },
  ): void {
    const hasText = typeof input.text === "string";
    const hasB64 = typeof input.b64 === "string";
    if (hasText === hasB64) {
      throw new TermError("E_HTTP_BODY", "send needs exactly one of text or b64", { status: 400 });
    }
    if (hasB64 && !/^[A-Za-z0-9+/]*={0,2}$/.test(input.b64!)) {
      throw new TermError("E_HTTP_BODY", "b64 must be base64", { status: 400 });
    }
    const session = this.#sessions.get(sessionId);
    if (session === undefined) {
      throw new TermError("E_SESSION_NOT_FOUND", "session not found", { status: 404 });
    }
    if (session.closed || session.state === "exited") {
      throw new TermError("E_SESSION_EXITED", "session has exited", { status: 409 });
    }
    let bytes = hasText
      ? Buffer.from(input.text!, "utf8")
      : Buffer.from(input.b64!, "base64");
    if (input.bracketedPaste === true && session.emulator.terminal.modes.bracketedPasteMode) {
      bytes = Buffer.concat([Buffer.from("\x1b[200~", "utf8"), bytes, Buffer.from("\x1b[201~", "utf8")]);
    }
    if (input.enter === true) bytes = Buffer.concat([bytes, Buffer.from("\r", "utf8")]);
    this.write(sessionId, bytes);
  }

  bufferLines(sessionId: string): string[] {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) {
      throw new TermError("E_SESSION_NOT_FOUND", "session not found", { status: 404 });
    }
    return normalLines(session.emulator);
  }

  clearBuffer(sessionId: string): void {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) {
      throw new TermError("E_SESSION_NOT_FOUND", "session not found", { status: 404 });
    }
    if (session.emulator.terminal.buffer.active.type === "alternate") {
      throw new TermError(
        "E_BUFFER_ALT_SCREEN",
        "cannot clear normal scrollback while an alternate-screen app is active",
        { status: 409 },
      );
    }
    session.emulator.terminal.clear();
    // Keep the visible screen coherent with the cleared scrollback: the
    // prompt line survives clear(), so erase the viewport and home the cursor.
    session.emulator.terminal.write("\x1b[2J\x1b[H");
  }

  screen(sessionId: string, query: ScreenQuery = {}): ScreenResult {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) {
      throw new TermError("E_SESSION_NOT_FOUND", "session not found", { status: 404 });
    }
    const view = query.view ?? "screen";
    const buffer = session.emulator.terminal.buffer;
    const activeBuffer = buffer.active.type;
    const cursor = { x: buffer.active.cursorX, y: buffer.active.cursorY };
    if (query.ansi === true) {
      if (view === "screen") {
        if (activeBuffer === "alternate") {
          throw new TermError(
            "E_BUFFER_ALT_SCREEN",
            "ansi=1 is not available while an alternate-screen app is active",
            { status: 409 },
          );
        }
        const start = buffer.active.viewportY;
        let end = Math.min(
          buffer.normal.length - 1,
          start + session.emulator.terminal.rows - 1,
        );
        let ansi = session.emulator.serialize({
          range: { start, end },
          excludeAltBuffer: true,
        });
        let truncated = false;
        while (Buffer.byteLength(ansi, "utf8") > ANSI_CAP_BYTES && end > start) {
          end -= 1;
          truncated = true;
          ansi = session.emulator.serialize({
            range: { start, end },
            excludeAltBuffer: true,
          });
        }
        return {
          sessionId,
          activeBuffer,
          cols: session.emulator.terminal.cols,
          rows: session.emulator.terminal.rows,
          cursor,
          ansi,
          truncated,
        };
      }
      const requested = Math.max(1, Math.min(2000, query.lines ?? 2000));
      let ansi = "";
      let truncated = false;
      for (const candidate of [requested, 500, 100, 0]) {
        ansi = session.emulator.serialize({
          scrollback: Math.min(candidate, requested),
          excludeAltBuffer: true,
        });
        if (Buffer.byteLength(ansi, "utf8") <= ANSI_CAP_BYTES) break;
        truncated = true;
      }
      if (Buffer.byteLength(ansi, "utf8") > ANSI_CAP_BYTES) {
        // Last complete viewport rows that fit the cap, never a mid-escape cut.
        let start = Math.max(0, buffer.normal.length - 1);
        const end = start;
        ansi = session.emulator.serialize({
          range: { start, end },
          excludeAltBuffer: true,
        });
        while (start > 0 && Buffer.byteLength(ansi, "utf8") > ANSI_CAP_BYTES) {
          start -= 1;
          ansi = session.emulator.serialize({
            range: { start, end },
            excludeAltBuffer: true,
          });
        }
        truncated = true;
      }
      return {
        sessionId,
        activeBuffer,
        cols: session.emulator.terminal.cols,
        rows: session.emulator.terminal.rows,
        cursor,
        ansi,
        truncated,
      };
    }
    if (view === "screen") {
      return {
        sessionId,
        activeBuffer,
        cols: session.emulator.terminal.cols,
        rows: session.emulator.terminal.rows,
        cursor,
        lines: activeLines(session.emulator),
      };
    }
    let lines = normalLines(session.emulator);
    if (query.historyOnly === true) {
      const base = buffer.normal.baseY;
      lines = lines.slice(0, Math.max(0, base));
    }
    const limit = Math.max(1, Math.min(2000, query.lines ?? 2000));
    const truncated = lines.length > limit;
    if (truncated) lines = lines.slice(lines.length - limit);
    return {
      sessionId,
      activeBuffer,
      cols: session.emulator.terminal.cols,
      rows: session.emulator.terminal.rows,
      cursor,
      lines,
      truncated,
    };
  }

  async wait(sessionId: string, options: WaitOptions): Promise<WaitResult | null> {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) {
      throw new TermError("E_SESSION_NOT_FOUND", "session not found", { status: 404 });
    }
    const timeout = Math.max(100, Math.min(60_000, options.timeoutMs ?? 10_000));
    let regex: RegExp | null = null;
    if (options.regex === true) {
      if (options.match.length > 256) {
        throw new TermError("E_SESSION_PATTERN", "regex pattern is too long", { status: 400 });
      }
      try {
        regex = new RegExp(options.match);
      } catch {
        throw new TermError("E_SESSION_PATTERN", "invalid regex pattern", { status: 400 });
      }
    }
    const matcher = (line: string): boolean => {
      if (regex === null) return line.includes(options.match);
      try {
        return runInNewContext("pattern.test(line)", { pattern: regex, line }, { timeout: 50 }) as boolean;
      } catch {
        throw new TermError("E_SESSION_PATTERN", "regex pattern timed out", { status: 400 });
      }
    };
    const scan = (): WaitResult | null => {
      const result =
        options.view === "scrollback"
          ? this.screen(sessionId, { view: "scrollback", lines: 200 })
          : this.screen(sessionId, { view: "screen" });
      for (const line of result.lines ?? []) {
        if (matcher(line)) {
          return { matched: true, line, screen: result };
        }
      }
      return null;
    };
    return await new Promise<WaitResult | null>((resolve, reject) => {
      let settled = false;
      const finish = (value: WaitResult | null): void => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        options.signal?.removeEventListener("abort", abort);
        resolve(value);
      };
      const abort = (): void => finish(null);
      const timer = setInterval(() => {
        try {
          const hit = scan();
          if (hit !== null) finish(hit);
        } catch (error) {
          if (settled) return;
          settled = true;
          clearInterval(timer);
          options.signal?.removeEventListener("abort", abort);
          reject(error);
        }
      }, 25);
      timer.unref?.();
      options.signal?.addEventListener("abort", abort, { once: true });
      const initial = scan();
      if (initial !== null) return finish(initial);
      setTimeout(() => {
        if (settled) return;
        const screen = this.screen(sessionId, { view: options.view ?? "screen" });
        settled = true;
        clearInterval(timer);
        options.signal?.removeEventListener("abort", abort);
        reject(
          new TermError("E_SESSION_TIMEOUT", "session wait timed out", {
            status: 408,
            details: { screen },
          }),
        );
      }, timeout);
    });
  }

  liveSessions(): { total: number; attached: number; detached: number } {
    let attached = 0;
    let detached = 0;
    for (const session of this.#sessions.values()) {
      if (session.state === "attached") attached += 1;
      else if (session.state === "detached" || session.state === "exited") detached += 1;
    }
    return { total: this.#sessions.size, attached, detached };
  }

  sweep(): void {
    if (this.#closed) return;
    const settings = this.settings();
    if (settings.detachedIdleTtlSeconds === 0) return;
    const cutoff = this.#now() - settings.detachedIdleTtlSeconds * 1000;
    for (const session of [...this.#sessions.values()]) {
      if (session.state !== "detached" && session.state !== "exited") continue;
      if (session.ownerSocketId !== null) continue;
      if (session.detachedAt === null) continue;
      const detachedAt = Date.parse(session.detachedAt);
      if (Number.isFinite(detachedAt) && detachedAt <= cutoff) {
        void this.#destroy(session).catch(() => {});
      }
    }
  }

  async closeAll(): Promise<void> {
    this.#closed = true;
    if (this.#reaper !== null) {
      clearInterval(this.#reaper);
      this.#reaper = null;
    }
    for (const session of [...this.#sessions.values()]) await this.#destroy(session);
  }
}
