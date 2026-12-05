// SPDX-License-Identifier: MIT
// Session client: one xterm per pane, the persistent-session HTTP lifecycle and
// the snapshot/relay parsing that feeds the terminals. It owns no tab topology;
// main.ts decides which tab a pane belongs to and the host owns every PTY.

import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";

import { SureAgentAddon, type AgentOscEvent } from "./sure-agent-addon";
import { byId, cssVar, element, readInteger, readString } from "./dom";
import { api, errorMessage, type HttpError } from "./http";
import { notify, setStatus } from "./status";
import {
  ClipboardState,
  consoleKeyAction,
  decodeOsc52Payload,
  middlePasteText,
  type ConsoleKeyAction,
} from "./clipboard";
import type { ClipboardUi } from "./clipboard-ui";
import {
  SnapshotAssembler,
  WriteSequencer,
  base64ToBytes,
  decodeServerFrame,
  encodeClientResize,
  encodeClientWrite,
} from "./protocol";
import {
  connectionErrorMessage,
  terminalErrorMessage,
  type ConnectionTarget,
  type SessionGeometry,
} from "./settings";
import { computeFixedFontScale, geometryLabel } from "./geometry";
import type { PaneState } from "./pane";

const BASE_FONT_PX = 13;
const SCROLLBACK_LINES = 2000;

interface PendingWrite {
  readonly seq: number;
  readonly b64: string;
  readonly retried: boolean;
}

/** The subset of the shell state the session client reads. */
export interface SessionShellState {
  socket: WebSocket | null;
  socketId: string | null;
  sequencer: WriteSequencer;
  pendingWrites: Map<number, PendingWrite[]>;
  stopping: boolean;
}

export interface SessionClientDeps {
  readonly state: SessionShellState;
  readonly clipboard: ClipboardState;
  readonly clipboardUi: ClipboardUi;
  readonly onActivity: (pane: PaneState) => void;
  readonly onStatus: (pane: PaneState) => void;
  readonly onExit: (pane: PaneState, exitCode: number | null) => void;
  readonly onCommandExit: (pane: PaneState, exitCode: number | undefined) => void;
  readonly onFocus: (pane: PaneState) => void;
  readonly onClose: (pane: PaneState) => void;
  readonly onReattach: (pane: PaneState) => void;
  readonly onGeometryRequest: (pane: PaneState) => void;
  readonly onConsoleKey: (pane: PaneState, action: ConsoleKeyAction) => void;
}

export interface StartSessionOptions {
  readonly geometry?: Partial<SessionGeometry>;
}

export interface SessionClient {
  createPane(paneKey: string, target: ConnectionTarget): PaneState;
  pane(paneKey: string): PaneState | undefined;
  panes(): readonly PaneState[];
  elementFor(paneKey: string): HTMLElement | null;
  disposePane(pane: PaneState): void;
  disposeAll(): void;
  openPane(pane: PaneState): void;
  focusPane(pane: PaneState): void;
  fitPane(pane: PaneState): { cols: number; rows: number };
  applyTheme(pane: PaneState): void;
  refreshThemes(): void;
  setChrome(pane: PaneState, options: { closeVisible: boolean }): void;
  startSession(pane: PaneState, options?: StartSessionOptions): Promise<boolean>;
  attachSession(pane: PaneState, sessionId: string): Promise<boolean>;
  detachSession(sessionId: string): Promise<void>;
  killSession(sessionId: string): Promise<void>;
  releaseSession(pane: PaneState): void;
  handleServerMessage(message: Record<string, unknown>): boolean;
  handleBinary(bytes: Uint8Array): void;
  findByRelayId(paneId: number): PaneState | undefined;
  findBySessionId(sessionId: string): PaneState | undefined;
  applyGeometry(pane: PaneState): void;
  setGeometry(pane: PaneState, geometry: SessionGeometry | null): void;
  sendResize(pane: PaneState, force: boolean): void;
  resetForReconnect(): void;
  reset(): void;
}

export function createSessionClient(deps: SessionClientDeps): SessionClient {
  const panes = new Map<string, PaneState>();
  const panesByRelay = new Map<number, PaneState>();
  const panesBySession = new Map<string, PaneState>();
  const pendingCreates: PaneState[] = [];
  const snapshotPaneIds = new Set<number>();
  const ignoredSnapshots = new Set<string>();
  const assembler = new SnapshotAssembler();
  const consoleView = byId<HTMLElement>("console-view");
  let recentOsc = new Map<string, number>();

  function statusText(pane: PaneState, text: string): void {
    pane.status.textContent = text;
    deps.onStatus(pane);
  }

  /** A fresh bind resets the host fence; the client sequence must match it. */
  function resetPaneFence(paneId: number): void {
    deps.state.sequencer.reset(paneId);
    deps.state.pendingWrites.delete(paneId);
  }

  function applySessionIdentity(pane: PaneState, record: Record<string, unknown> | null): void {
    if (record === null) return;
    const kind = record.kind === "ssh" ? "ssh" : "local";
    const hostId = typeof record.hostId === "number" ? record.hostId : undefined;
    const name =
      typeof record.hostName === "string" && record.hostName.length > 0
        ? record.hostName
        : typeof record.title === "string" && record.title.length > 0
          ? record.title
          : pane.target.name;
    pane.target = { kind, name, ...(hostId === undefined ? {} : { hostId }) };
    pane.label.textContent = name;
    pane.label.title = kind === "ssh" ? `SSH connection "${name}"` : "Local shell";
    deps.onStatus(pane);
  }

  function applyTheme(pane: PaneState): void {
    const consoleStyle = getComputedStyle(consoleView);
    const consoleVar = (name: string, fallback: string): string => {
      const value = consoleStyle.getPropertyValue(name).trim();
      return value.length > 0 ? value : fallback;
    };
    const foreground = consoleVar("--console-fg", cssVar("--text", "#e8eaf0"));
    const background = consoleVar("--console-bg", cssVar("--bg", "#0d0f14"));
    const accent = consoleVar("--console-accent", cssVar("--primary", "#7c9cff"));
    pane.terminal.options.theme = {
      background,
      foreground,
      cursor: accent,
      selectionBackground: cssVar("--highlight", "#1b1f2a"),
      black: background,
      brightBlack: cssVar("--muted", "#9aa3b5"),
      white: foreground,
      brightWhite: foreground,
      red: cssVar("--error", "#ff6b6b"),
      green: cssVar("--success", "#4bd68a"),
      yellow: cssVar("--warn", "#ffd479"),
      blue: accent,
    };
    pane.terminal.options.fontFamily = consoleVar(
      "--console-font",
      cssVar(
        "--font-mono",
        'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
      ),
    );
    try {
      pane.terminal.refresh(0, Math.max(0, pane.terminal.rows - 1));
    } catch {
      // Best-effort while a hidden pane has no layout yet.
    }
  }

  function createPane(paneKey: string, target: ConnectionTarget): PaneState {
    const shell = element("section", "sure-pane");
    shell.dataset.paneKey = paneKey;
    shell.setAttribute("aria-label", "Terminal pane");

    const header = element("div", "sure-pane__header");
    header.tabIndex = 0;
    header.setAttribute("aria-label", "Pane header; use Alt+Arrow to move split focus");
    const label = element("span", "sure-pane__label", "Pane");
    const geometryBadge = element("button", "sure-pane__geometry", "") as HTMLButtonElement;
    geometryBadge.type = "button";
    geometryBadge.hidden = true;
    const mouse = element("span", "sure-pane__mouse", "mouse");
    mouse.hidden = true;
    mouse.title = "The application is capturing mouse events; hold Shift and drag to select text.";
    const status = element("span", "sure-pane__status", "waiting for relay");
    const reattach = element("button", "sure-pane__reattach", "Reattach") as HTMLButtonElement;
    reattach.type = "button";
    reattach.hidden = true;
    const close = element("button", "sure-pane__close", "×") as HTMLButtonElement;
    close.type = "button";
    close.setAttribute("aria-label", "Close this pane");
    close.hidden = true;
    header.append(label, geometryBadge, mouse, status, reattach, close);

    const scroll = element("div", "sure-pane__scroll");
    const terminalHost = element("div", "sure-pane__terminal");
    scroll.append(terminalHost);
    shell.append(header, scroll);

    let pane: PaneState;
    const addon = new SureAgentAddon({
      onOsc: (event) => handleAddonOsc(pane, event),
      onMouseMode: (active) => {
        pane.mouseReporting = active;
        pane.mouse.hidden = !active;
        if (active && !pane.mouseHintShown) {
          pane.mouseHintShown = true;
          notify(
            "info",
            "Mouse reporting is on in this pane. Hold Shift and drag to select text for copy.",
            "toast",
          );
        }
      },
    });
    const terminal = new Terminal({
      allowTransparency: true,
      cursorBlink: true,
      fontFamily: cssVar(
        "--font-mono",
        'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
      ),
      fontSize: BASE_FONT_PX,
      scrollback: SCROLLBACK_LINES,
      theme: { background: cssVar("--bg", "#0d0f14"), foreground: cssVar("--text", "#e8eaf0") },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.loadAddon(addon);

    pane = {
      paneKey,
      sessionId: null,
      relayPaneId: null,
      terminal,
      fit,
      addon,
      element: shell,
      header,
      scroll,
      terminalHost,
      label,
      status,
      mouse,
      geometryBadge,
      reattach,
      target: { ...target },
      exited: false,
      disposed: false,
      allocating: false,
      opened: false,
      awaitingStart: true,
      mouseReporting: false,
      mouseHintShown: false,
      geometry: null,
      lastCols: 0,
      lastRows: 0,
      sentCols: 0,
      sentRows: 0,
    };
    panes.set(paneKey, pane);

    terminal.onData((data) => sendInput(pane, data));
    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") return true;
      const action = consoleKeyAction(event);
      if (action === null) return true;
      event.preventDefault();
      event.stopPropagation();
      deps.onConsoleKey(pane, action);
      return false;
    });
    terminal.onSelectionChange(() => {
      const text = terminal.getSelection();
      if (text.length === 0) return;
      deps.clipboard.select(text);
      if (deps.clipboard.syncPrimaryToClipboard) {
        void deps.clipboardUi.writeClipboard(text, true);
      }
    });
    bindMiddlePaste(pane, terminalHost);
    shell.addEventListener("mousedown", () => deps.onFocus(pane));
    header.addEventListener("mousedown", (event) => {
      event.stopPropagation();
      deps.onFocus(pane);
      queueMicrotask(() => header.focus());
    });
    geometryBadge.addEventListener("click", (event) => {
      event.stopPropagation();
      deps.onGeometryRequest(pane);
    });
    reattach.addEventListener("click", (event) => {
      event.stopPropagation();
      deps.onReattach(pane);
    });
    close.addEventListener("click", (event) => {
      event.stopPropagation();
      deps.onClose(pane);
    });
    label.textContent = target.kind === "ssh" ? target.name : "Local shell";
    label.title = target.kind === "ssh" ? `SSH connection "${target.name}"` : "Local shell";
    return pane;
  }

  function bindMiddlePaste(pane: PaneState, host: HTMLElement): void {
    let middlePastePending = false;
    let middlePasteTimer: ReturnType<typeof setTimeout> | null = null;
    const clearMiddlePasteTimer = (): void => {
      if (middlePasteTimer !== null) {
        clearTimeout(middlePasteTimer);
        middlePasteTimer = null;
      }
    };
    const fallbackMiddlePaste = (): void => {
      if (!middlePastePending || pane.disposed) return;
      middlePastePending = false;
      clearMiddlePasteTimer();
      void deps.clipboardUi.pasteText(pane, deps.clipboard.primary, "PRIMARY");
    };
    const startMiddlePasteTimer = (): void => {
      if (!middlePastePending) return;
      clearMiddlePasteTimer();
      middlePasteTimer = setTimeout(fallbackMiddlePaste, 250);
    };
    host.addEventListener(
      "mousedown",
      (event) => {
        if (event.button !== 1) return;
        if (pane.mouseReporting && !event.shiftKey) return;
        event.preventDefault();
        event.stopPropagation();
        middlePastePending = true;
        clearMiddlePasteTimer();
        deps.onFocus(pane);
      },
      true,
    );
    host.addEventListener(
      "mouseup",
      (event) => {
        if (event.button === 1 && middlePastePending) startMiddlePasteTimer();
      },
      true,
    );
    host.addEventListener(
      "paste",
      (event) => {
        if (!middlePastePending) return;
        middlePastePending = false;
        clearMiddlePasteTimer();
        event.preventDefault();
        event.stopImmediatePropagation();
        const native = event.clipboardData?.getData("text/plain") ?? "";
        void deps.clipboardUi.pasteText(
          pane,
          middlePasteText(native, deps.clipboard.primary),
          "PRIMARY",
        );
      },
      true,
    );
    host.addEventListener("auxclick", (event) => {
      if (event.button === 1) {
        event.preventDefault();
        startMiddlePasteTimer();
      }
    });
  }

  function openPane(pane: PaneState): void {
    if (pane.disposed) return;
    if (!pane.opened) {
      pane.opened = true;
      pane.terminal.open(pane.terminalHost);
      applyTheme(pane);
    }
    if (pane.geometry !== null) {
      applyGeometry(pane);
    } else {
      fitPane(pane);
    }
  }

  function visible(elementNode: HTMLElement): boolean {
    return elementNode.clientWidth > 0 && elementNode.clientHeight > 0;
  }

  function fitPane(pane: PaneState): { cols: number; rows: number } {
    if (pane.geometry !== null && (pane.geometry.mode === "fixed" || !pane.geometry.resizable)) {
      applyGeometry(pane);
      return { cols: pane.geometry.cols, rows: pane.geometry.rows };
    }
    if (pane.opened && visible(pane.terminalHost)) {
      try {
        pane.fit.fit();
      } catch {
        // xterm reports no dimensions while a pane is hidden; keep the last size.
      }
    }
    const cols = Math.max(1, pane.terminal.cols || pane.lastCols || 80);
    const rows = Math.max(1, pane.terminal.rows || pane.lastRows || 24);
    pane.lastCols = cols;
    pane.lastRows = rows;
    return { cols, rows };
  }

  function applyGeometry(pane: PaneState): void {
    const geometry = pane.geometry;
    if (geometry === null) {
      pane.geometryBadge.hidden = true;
      return;
    }
    if (geometry.mode !== "fixed" && geometry.resizable) {
      pane.terminal.options.fontSize = BASE_FONT_PX;
      pane.terminalHost.style.width = "100%";
      pane.terminalHost.style.height = "100%";
      pane.geometryBadge.hidden = true;
      return;
    }
    const width = pane.scroll.clientWidth;
    const height = pane.scroll.clientHeight;
    const result = computeFixedFontScale({
      mode: geometry.mode,
      fontScale: geometry.fontScale,
      cols: geometry.cols,
      rows: geometry.rows,
      containerWidth: width > 0 ? width : geometry.cols * BASE_FONT_PX * 0.6,
      containerHeight: height > 0 ? height : geometry.rows * BASE_FONT_PX * 1.2,
      baseFontPx: BASE_FONT_PX,
      minFontPx: geometry.minFontPx,
    });
    pane.terminal.options.fontSize = result.fontSize;
    try {
      pane.terminal.resize(geometry.cols, geometry.rows);
    } catch {
      // A hidden terminal can reject resize; the activation path retries.
    }
    pane.terminalHost.style.width = `${Math.ceil(result.contentWidth)}px`;
    pane.terminalHost.style.height = `${Math.ceil(result.contentHeight)}px`;
    pane.geometryBadge.hidden = false;
    pane.geometryBadge.textContent = geometryLabel(geometry.cols, geometry.rows, true);
    pane.geometryBadge.title = "Geometry is locked by the host; click to change.";
  }

  function focusPane(pane: PaneState): void {
    if (pane.disposed) return;
    try {
      pane.terminal.focus();
    } catch {
      // Focus is best-effort; the pane still accepts clicks.
    }
  }

  function setChrome(pane: PaneState, options: { closeVisible: boolean }): void {
    pane.element.classList.toggle("is-split", options.closeVisible);
    const close = pane.header.querySelector<HTMLButtonElement>(".sure-pane__close");
    if (close !== null) close.hidden = !options.closeVisible;
  }

  function setGeometry(pane: PaneState, geometry: SessionGeometry | null): void {
    pane.geometry = geometry;
    if (geometry !== null) {
      pane.lastCols = geometry.cols;
      pane.lastRows = geometry.rows;
    }
    applyGeometry(pane);
  }

  async function startSession(
    pane: PaneState,
    options: StartSessionOptions = {},
  ): Promise<boolean> {
    if (pane.disposed || pane.sessionId !== null || pane.allocating) return false;
    if (deps.state.stopping || deps.state.socketId === null) {
      pane.awaitingStart = true;
      statusText(pane, "waiting for relay");
      return false;
    }
    pane.allocating = true;
    pane.awaitingStart = false;
    statusText(pane, "allocating");
    const { cols, rows } = fitPane(pane);
    pendingCreates.push(pane);
    try {
      const created = await api("/api/sessions", {
        method: "POST",
        body: {
          kind: pane.target.kind,
          ...(pane.target.hostId === undefined ? {} : { hostId: pane.target.hostId }),
          cols,
          rows,
          socketId: deps.state.socketId,
          ...(options.geometry === undefined ? {} : { geometry: options.geometry }),
        },
      });
      const session = created.session;
      const record =
        typeof session === "object" && session !== null
          ? (session as Record<string, unknown>)
          : null;
      const id = record !== null && typeof record.id === "string" ? record.id : null;
      if (id === null) throw new Error("the host did not return a session id");
      applySessionIdentity(pane, record);
      if (pane.disposed) {
        await api(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => {});
        return false;
      }
      if (pane.sessionId === null) {
        pane.sessionId = id;
        panesBySession.set(id, pane);
      }
      const paneId = record !== null && typeof record.paneId === "number" ? record.paneId : null;
      if (paneId !== null) {
        pane.relayPaneId = paneId;
        panesByRelay.set(paneId, pane);
        resetPaneFence(paneId);
      }
      const geometry = parseGeometry(record?.geometry);
      if (geometry !== null) setGeometry(pane, geometry);
      pane.exited = false;
      // `running` is published by snapshot-end, not by the HTTP response:
      // input must not race the snapshot reset on a freshly created pane.
      return true;
    } catch (error) {
      pane.awaitingStart = false;
      statusText(pane, "error");
      const code = (error as HttpError).body?.code;
      notify(
        "error",
        connectionErrorMessage(
          typeof code === "string" ? code : null,
          `${pane.target.name}: ${errorMessage(error)}`,
        ),
      );
      return false;
    } finally {
      pane.allocating = false;
      const index = pendingCreates.indexOf(pane);
      if (index >= 0) pendingCreates.splice(index, 1);
    }
  }

  async function attachSession(pane: PaneState, sessionId: string): Promise<boolean> {
    if (pane.disposed) return false;
    pane.sessionId = sessionId;
    pane.exited = false;
    panesBySession.set(sessionId, pane);
    if (deps.state.stopping || deps.state.socketId === null) {
      statusText(pane, "reconnecting");
      return false;
    }
    statusText(pane, "attaching");
    try {
      const attached = await api(`/api/sessions/${encodeURIComponent(sessionId)}/attach`, {
        method: "POST",
        body: { socketId: deps.state.socketId },
      });
      const paneId = typeof attached.paneId === "number" ? attached.paneId : null;
      if (paneId !== null) {
        pane.relayPaneId = paneId;
        panesByRelay.set(paneId, pane);
        resetPaneFence(paneId);
      }
      const session =
        typeof attached.session === "object" && attached.session !== null
          ? (attached.session as Record<string, unknown>)
          : null;
      applySessionIdentity(pane, session);
      const geometry = parseGeometry(session?.geometry);
      if (geometry !== null) setGeometry(pane, geometry);
      pane.reattach.hidden = true;
      // `running` is published by snapshot-end once the restored screen is in.
      return true;
    } catch (error) {
      const status = (error as HttpError).status;
      const code = (error as HttpError).body?.code;
      if (status === 404 || code === "E_SESSION_NOT_FOUND" || code === "E_SESSION_EXITED") {
        pane.exited = true;
        statusText(pane, "session ended");
        pane.reattach.hidden = true;
        return false;
      }
      statusText(pane, "error");
      notify("error", terminalErrorMessage(typeof code === "string" ? code : null, errorMessage(error)));
      return false;
    }
  }

  async function detachSession(sessionId: string): Promise<void> {
    await api(`/api/sessions/${encodeURIComponent(sessionId)}/detach`, { method: "POST" });
  }

  async function killSession(sessionId: string): Promise<void> {
    await api(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
  }

  function releaseSession(pane: PaneState): void {
    if (pane.sessionId !== null) {
      panesBySession.delete(pane.sessionId);
      pane.sessionId = null;
    }
    if (pane.relayPaneId !== null) {
      panesByRelay.delete(pane.relayPaneId);
      deps.state.pendingWrites.delete(pane.relayPaneId);
      deps.state.sequencer.reset(pane.relayPaneId);
      pane.relayPaneId = null;
    }
    pane.sentCols = 0;
    pane.sentRows = 0;
  }

  function parseGeometry(value: unknown): SessionGeometry | null {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const mode = record.mode === "adaptive" ? "adaptive" : record.mode === "fixed" ? "fixed" : null;
    const fontScale =
      record.fontScale === "none" ? "none" : record.fontScale === "fit-floor" ? "fit-floor" : null;
    if (
      mode === null ||
      fontScale === null ||
      typeof record.cols !== "number" ||
      typeof record.rows !== "number" ||
      typeof record.minFontPx !== "number"
    ) {
      return null;
    }
    return {
      mode,
      cols: record.cols,
      rows: record.rows,
      fontScale,
      minFontPx: record.minFontPx,
      resizable: record.resizable !== false,
    };
  }

  function handleSnapshotStart(message: Record<string, unknown>): void {
    const paneId = readInteger(message, "pane");
    const sessionId = readString(message, "sessionId");
    const snapshotId = readString(message, "snapshotId");
    if (paneId === null || sessionId === null || snapshotId === null) return;
    let pane = panesBySession.get(sessionId);
    if (pane === undefined) {
      pane = pendingCreates.find((candidate) => candidate.sessionId === null);
    }
    if (pane === undefined) {
      ignoredSnapshots.add(snapshotId);
      return;
    }
    pane.sessionId = sessionId;
    pane.relayPaneId = paneId;
    panesBySession.set(sessionId, pane);
    panesByRelay.set(paneId, pane);
    resetPaneFence(paneId);
    snapshotPaneIds.add(paneId);
    const geometry = parseGeometry(message.geometry);
    if (geometry !== null) setGeometry(pane, geometry);
    const started = assembler.start({
      pane: paneId,
      sessionId,
      snapshotId,
      seq: readInteger(message, "seq") ?? 0,
      totalChunks: readInteger(message, "totalChunks") ?? 0,
      totalBytes: readInteger(message, "totalBytes") ?? 0,
      truncated: message.truncated === true,
      geometry,
      activeBuffer: message.activeBuffer === "alternate" ? "alternate" : "normal",
    });
    if (!started) {
      ignoredSnapshots.add(snapshotId);
      return;
    }
    statusText(pane, "restoring");
  }

  function handleSnapshotChunk(message: Record<string, unknown>): void {
    const snapshotId = readString(message, "snapshotId");
    const index = readInteger(message, "index");
    const b64 = readString(message, "b64");
    if (snapshotId === null || index === null || b64 === null) return;
    if (ignoredSnapshots.has(snapshotId)) return;
    assembler.pushChunk({ snapshotId, index, b64 });
  }

  function handleSnapshotEnd(message: Record<string, unknown>): void {
    const snapshotId = readString(message, "snapshotId");
    const paneId = readInteger(message, "pane");
    if (snapshotId === null) return;
    if (paneId !== null) snapshotPaneIds.delete(paneId);
    if (ignoredSnapshots.delete(snapshotId)) return;
    const result = assembler.finish({ snapshotId });
    if (result === null) {
      notify("error", "A terminal snapshot was incomplete; the pane may need a reattach.");
      return;
    }
    const pane = panesByRelay.get(result.meta.pane) ?? panesBySession.get(result.meta.sessionId);
    if (pane === undefined || pane.disposed) return;
    pane.terminal.reset();
    applyGeometry(pane);
    pane.terminal.write(result.snapshotBytes);
    for (const frame of result.pendingBinary) pane.terminal.write(frame);
    if (!pane.exited) statusText(pane, "running");
    if (result.meta.truncated) {
      notify(
        "info",
        "Snapshot scrollback was truncated to fit the host's 4 MiB cap.",
        "toast",
      );
    }
  }

  function handleStatus(message: Record<string, unknown>): boolean {
    const paneId = readInteger(message, "pane");
    if (paneId === null) return false;
    const pane = panesByRelay.get(paneId);
    if (pane === undefined) return false;
    const state = readString(message, "state");
    if (state === "exited") {
      pane.exited = true;
      const exitCode = readInteger(message, "exitCode");
      statusText(pane, exitCode === null ? "exited" : `exited ${exitCode}`);
      deps.onExit(pane, exitCode);
      setStatus(
        exitCode === null ? "A pane exited." : `A pane exited with status ${exitCode}.`,
        exitCode === 0 ? "info" : "error",
      );
      notify("info", "A terminal session exited. Its scrollback is still visible.");
      return true;
    }
    if (state === "closed") {
      statusText(pane, "closed");
      return true;
    }
    if (state === "resized") {
      const cols = readInteger(message, "cols");
      const rows = readInteger(message, "rows");
      if (cols !== null && rows !== null && pane.geometry !== null) {
        setGeometry(pane, { ...pane.geometry, cols, rows });
      }
      statusText(pane, cols !== null && rows !== null ? `running ${cols}×${rows}` : "running");
      return true;
    }
    if (state === "geometry-locked") {
      const cols = readInteger(message, "cols");
      const rows = readInteger(message, "rows");
      if (cols !== null && rows !== null && pane.geometry !== null) {
        setGeometry(pane, {
          ...pane.geometry,
          cols,
          rows,
          resizable: readString(message, "reason") === "pty_not_resizable" ? false : pane.geometry.resizable,
        });
      }
      statusText(pane, cols !== null && rows !== null ? `locked ${cols}×${rows}` : "locked");
      notify("info", "The host locked this pane's geometry; the pane scrolls instead.", "toast");
      return true;
    }
    if (state === "fence") {
      const expected = readInteger(message, "expected");
      if (expected !== null && pane.relayPaneId !== null) {
        deps.state.sequencer.resync(pane.relayPaneId, expected);
        deps.state.pendingWrites.delete(pane.relayPaneId);
      }
      return true;
    }
    if (state === "detached") {
      pane.reattach.hidden = false;
      statusText(pane, "detached — reattach");
      notify(
        "info",
        "This session was detached (another client attached or the socket dropped). Reattach keeps it running.",
        "toast",
      );
      return true;
    }
    if (state === "output-truncated") {
      const dropped = readInteger(message, "droppedBytes");
      notify(
        "info",
        dropped === null
          ? "The relay dropped output while the client was slow; the screen may have gaps."
          : `The relay dropped ${dropped} byte(s) while the client was slow; the screen may have gaps.`,
        "toast",
      );
      return true;
    }
    return true;
  }

  function handleAddonOsc(pane: PaneState, event: AgentOscEvent): void {
    handleOsc(pane, event.kind, event.payload, event.exitCode);
  }

  function handleOsc(
    pane: PaneState,
    kind: string,
    payload: string,
    exitCode: number | undefined,
  ): void {
    const key = `${pane.relayPaneId ?? pane.sessionId ?? "local"}:${kind}:${exitCode ?? ""}:${payload.slice(0, 32)}`;
    const now = Date.now();
    const previous = recentOsc.get(key);
    if (previous !== undefined && now - previous < 500) return;
    recentOsc.set(key, now);
    if (recentOsc.size > 64) {
      for (const [entry, at] of recentOsc) {
        if (now - at > 5000) recentOsc.delete(entry);
      }
    }
    if (kind === "133:D") {
      if (exitCode === undefined) {
        setStatus("Command finished (exit status not reported)", "info");
      } else if (exitCode === 0) {
        setStatus("Command finished (0)", "success");
        notify("success", "Command finished successfully (exit 0).", "toast", 4000);
      } else {
        setStatus(`Command finished with exit ${exitCode}`, "error");
        notify("error", `Pane ${pane.relayPaneId ?? "local"} exited command with status ${exitCode}.`, "sidePanel");
      }
      deps.onCommandExit(pane, exitCode);
      return;
    }
    if (kind === "52:c" || kind === "52:p") {
      const text = decodeOsc52Payload(payload);
      if (text === null) {
        setStatus("E_OSC_INVALID: OSC 52 payload was not valid base64; clipboard unchanged.", "error");
        notify(
          "error",
          "E_OSC_INVALID: the OSC 52 payload was malformed; the previous clipboard value was kept.",
          "toast",
        );
        return;
      }
      const target = deps.clipboard.writeOsc(kind, text);
      if (kind === "52:c") void deps.clipboardUi.writeClipboard(text, true);
      setStatus(`OSC 52 updated ${target.toUpperCase()} (${text.length} characters).`, "info");
      return;
    }
    if (kind === "133:A" || kind === "133:B" || kind === "133:C") {
      setStatus("Command running…", "info");
    }
  }

  function handleServerMessage(message: Record<string, unknown>): boolean {
    const type = readString(message, "type");
    if (type === "snapshot-start") {
      handleSnapshotStart(message);
      return true;
    }
    if (type === "snapshot-chunk") {
      handleSnapshotChunk(message);
      return true;
    }
    if (type === "snapshot-end") {
      handleSnapshotEnd(message);
      return true;
    }
    if (type === "status") {
      return handleStatus(message);
    }
    if (type === "osc") {
      const paneId = readInteger(message, "pane");
      const pane = paneId === null ? undefined : panesByRelay.get(paneId);
      if (pane === undefined) return true;
      const kind = readString(message, "kind");
      if (kind === null) return true;
      const exitCode = readInteger(message, "exitCode") ?? undefined;
      const b64 = readString(message, "b64");
      let payload = "";
      if (b64 !== null) {
        if (kind === "52:c" || kind === "52:p") {
          payload = b64;
        } else {
          try {
            payload = new TextDecoder().decode(base64ToBytes(b64));
          } catch {
            payload = "";
          }
        }
      }
      handleOsc(pane, kind, payload, exitCode);
      return true;
    }
    return false;
  }

  function handleBinary(bytes: Uint8Array): void {
    const frame = decodeServerFrame(bytes);
    if (frame === null) {
      notify("error", "The relay sent an invalid binary frame; it was ignored.");
      return;
    }
    if (frame.kind === "data") {
      if (snapshotPaneIds.has(frame.pane)) {
        assembler.bufferBinary(frame.pane, frame.payload);
        return;
      }
      const pane = panesByRelay.get(frame.pane);
      if (pane === undefined) return;
      try {
        pane.terminal.write(frame.payload);
      } catch {
        // A disposed terminal can race a final frame.
      }
      deps.onActivity(pane);
      return;
    }
    if (frame.kind === "resize") {
      const pane = panesByRelay.get(frame.pane);
      if (pane !== undefined && pane.geometry !== null) {
        setGeometry(pane, { ...pane.geometry, cols: frame.cols, rows: frame.rows });
        statusText(pane, `running ${frame.cols}×${frame.rows}`);
      }
      return;
    }
    setStatus(`Group frame received (${frame.payload.length} bytes)`, "info");
  }

  function sendInput(pane: PaneState, data: string): void {
    if (pane.relayPaneId === null || pane.disposed) {
      notify("error", "Input was not sent: the pane has no relay binding yet.");
      return;
    }
    if (deps.state.socket === null || deps.state.socket.readyState !== WebSocket.OPEN) {
      notify("error", "Input was not sent: the relay is disconnected.");
      return;
    }
    if (pane.exited) {
      notify("error", "Input was not sent: the session has exited.");
      return;
    }
    const bytes = new TextEncoder().encode(data);
    const seq = deps.state.sequencer.next(pane.relayPaneId);
    const message = encodeClientWrite(pane.relayPaneId, seq, bytes);
    const queue = deps.state.pendingWrites.get(pane.relayPaneId) ?? [];
    queue.push({ seq, b64: message.b64, retried: false });
    if (queue.length > 32) queue.splice(0, queue.length - 32);
    deps.state.pendingWrites.set(pane.relayPaneId, queue);
    try {
      deps.state.socket.send(JSON.stringify(message));
    } catch {
      notify("error", "Input was not sent: the WebSocket write failed.");
    }
  }

  function sendResize(pane: PaneState, force: boolean): void {
    if (pane.relayPaneId === null || deps.state.socket === null) return;
    if (deps.state.socket.readyState !== WebSocket.OPEN) return;
    if (pane.geometry !== null && (pane.geometry.mode === "fixed" || !pane.geometry.resizable)) {
      // The host owns a locked geometry; a client resize would only be rejected.
      return;
    }
    const { cols, rows } = fitPane(pane);
    if (!force && cols === pane.sentCols && rows === pane.sentRows) return;
    try {
      deps.state.socket.send(JSON.stringify(encodeClientResize(pane.relayPaneId, cols, rows)));
      pane.sentCols = cols;
      pane.sentRows = rows;
    } catch {
      notify("error", "Resize could not be sent; the relay is not connected.");
    }
  }

  function disposePane(pane: PaneState): void {
    if (pane.disposed) return;
    pane.disposed = true;
    if (pane.relayPaneId !== null) {
      panesByRelay.delete(pane.relayPaneId);
      deps.state.pendingWrites.delete(pane.relayPaneId);
      deps.state.sequencer.reset(pane.relayPaneId);
    }
    if (pane.sessionId !== null) panesBySession.delete(pane.sessionId);
    panes.delete(pane.paneKey);
    const index = pendingCreates.indexOf(pane);
    if (index >= 0) pendingCreates.splice(index, 1);
    pane.addon.dispose();
    try {
      pane.terminal.dispose();
    } catch {
      // Double-dispose is harmless.
    }
    pane.element.remove();
  }

  function disposeAll(): void {
    for (const pane of [...panes.values()]) disposePane(pane);
  }

  function resetForReconnect(): void {
    assembler.reset();
    snapshotPaneIds.clear();
    ignoredSnapshots.clear();
    pendingCreates.length = 0;
    for (const pane of panes.values()) {
      pane.relayPaneId = null;
      pane.sentCols = 0;
      pane.sentRows = 0;
      pane.reattach.hidden = true;
      statusText(pane, "reconnecting");
    }
    panesByRelay.clear();
  }

  function reset(): void {
    assembler.reset();
    snapshotPaneIds.clear();
    ignoredSnapshots.clear();
    pendingCreates.length = 0;
    panesByRelay.clear();
    panesBySession.clear();
    recentOsc = new Map();
  }

  return {
    createPane,
    pane: (paneKey) => panes.get(paneKey),
    panes: () => [...panes.values()],
    elementFor: (paneKey) => panes.get(paneKey)?.element ?? null,
    disposePane,
    disposeAll,
    openPane,
    focusPane,
    fitPane,
    applyTheme,
    refreshThemes: () => {
      for (const pane of panes.values()) applyTheme(pane);
    },
    setChrome,
    startSession,
    attachSession,
    detachSession,
    killSession,
    releaseSession,
    handleServerMessage,
    handleBinary,
    findByRelayId: (paneId) => panesByRelay.get(paneId),
    findBySessionId: (sessionId) => panesBySession.get(sessionId),
    applyGeometry,
    setGeometry,
    sendResize,
    resetForReconnect,
    reset,
  };
}
