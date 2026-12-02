// SPDX-License-Identifier: MIT
// M3a browser shell: login, authenticated config, one binary WebSocket relay
// connection, and 1/2/4 local xterm panes. The shell owns no PTY: the host
// spawns processes and this module only decodes relay frames and forwards
// input/resize messages. Clipboard, print/export, CRUD drawers and the updater
// UI are M3b; this file does not pretend they exist.

import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { showNotification } from "@shing.wong/sure-ui";
import "@xterm/xterm/css/xterm.css";

import { SureAgentAddon, type AgentOscEvent } from "./sure-agent-addon";
import {
  base64ToBytes,
  decodeServerFrame,
  encodeClientResize,
  encodeClientWrite,
  layoutForPaneCount,
  menuLabel,
  normalisePaneCount,
  planPaneChange,
  relayWebSocketUrl,
  WriteSequencer,
} from "./protocol";
import "./app.css";

const DEFAULT_THEME = "positronic";
const THEME_NAMES = [
  "positronic",
  "nord",
  "forest",
  "dracula",
  "dark",
  "vision-system",
  "vision-atkinson",
] as const;
const RECONNECT_DELAYS = [500, 1000, 2000, 4000, 8000];
const THEME_STORAGE_KEY = "sure-agent-term.theme";

interface AppConfig {
  readonly uiUrl: string;
  readonly relayUrl: string;
  readonly version: string;
  readonly build: string;
  readonly coreAbi: number | string;
}

interface PendingWrite {
  readonly seq: number;
  readonly b64: string;
  readonly retried: boolean;
}

interface PaneState {
  readonly terminal: Terminal;
  readonly fit: FitAddon;
  readonly addon: SureAgentAddon;
  readonly element: HTMLElement;
  readonly label: HTMLElement;
  readonly status: HTMLElement;
  id: number | null;
  exited: boolean;
  disposed: boolean;
  lastCols: number;
  lastRows: number;
  sentCols: number;
  sentRows: number;
}

interface ShellState {
  config: AppConfig | null;
  socket: WebSocket | null;
  socketId: string | null;
  panes: PaneState[];
  active: PaneState | null;
  desiredCount: 1 | 2 | 4;
  sequencer: WriteSequencer;
  pendingWrites: Map<number, PendingWrite[]>;
  reconnectAttempt: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  stopping: boolean;
  activeTheme: string;
}

interface HttpError extends Error {
  readonly status?: number;
  readonly body?: Record<string, unknown> | null;
}

const state: ShellState = {
  config: null,
  socket: null,
  socketId: null,
  panes: [],
  active: null,
  desiredCount: 1,
  sequencer: new WriteSequencer(),
  pendingWrites: new Map(),
  reconnectAttempt: 0,
  reconnectTimer: null,
  stopping: true,
  activeTheme: DEFAULT_THEME,
};

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (element === null) throw new Error(`missing element #${id}`);
  return element as T;
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== undefined) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const loginView = byId<HTMLElement>("login-view");
const loginForm = byId<HTMLFormElement>("login-form");
const loginEmail = byId<HTMLInputElement>("login-email");
const loginPassword = byId<HTMLInputElement>("login-password");
const loginError = byId<HTMLElement>("login-error");
const loginSubmit = byId<HTMLButtonElement>("login-submit");
const bootView = byId<HTMLElement>("boot-view");
const consoleView = byId<HTMLElement>("console-view");
const consoleStatus = byId<HTMLElement>("console-status");
const actionsHost = byId<HTMLElement>("console-actions");
const viewport = byId<HTMLElement>("console-viewport");
const paneGrid = byId<HTMLElement>("pane-grid");
const transcript = byId<HTMLElement>("console-transcript");
const themeLink = byId<HTMLLinkElement>("theme-link");

let recentOsc = new Map<string, number>();

function notify(level: "info" | "success" | "error", message: string): void {
  try {
    showNotification({ mode: level === "error" ? "toast" : "statusBar", level, message });
  } catch {
    // Notifications are diagnostics; a missing DOM target must not break input.
  }
}

function setStatus(text: string, kind: "info" | "error" | "success" = "info"): void {
  consoleStatus.textContent = text;
  consoleStatus.dataset.level = kind;
}

function setLinkStatus(link: "connecting" | "open" | "reconnecting" | "closed"): void {
  const label =
    link === "connecting"
      ? "Connecting to the relay…"
      : link === "open"
        ? "Relay connected"
        : link === "reconnecting"
          ? "Relay reconnecting…"
          : "Relay disconnected";
  setStatus(label, link === "open" ? "success" : link === "closed" ? "error" : "info");
  if (link === "open") notify("info", "Relay connected");
  else if (link === "closed") notify("error", "Relay disconnected; retrying with backoff");
  else if (link === "reconnecting") notify("info", "Reconnecting to the relay");
}

function showLogin(message?: string): void {
  stopConsole();
  bootView.hidden = true;
  consoleView.hidden = true;
  loginView.hidden = false;
  if (message !== undefined && message.length > 0) {
    loginError.textContent = message;
    loginError.hidden = false;
  } else {
    loginError.textContent = "";
    loginError.hidden = true;
  }
  queueMicrotask(() => loginEmail.focus());
}

function showConsole(): void {
  bootView.hidden = true;
  loginView.hidden = true;
  consoleView.hidden = false;
}

async function api(
  path: string,
  options: { method?: string; body?: unknown } = {},
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers["content-type"] = "application/json";
  let response: Response;
  try {
    response = await fetch(path, {
      method: options.method ?? "GET",
      credentials: "same-origin",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  } catch (error) {
    const failure = new Error("the host could not be reached") as HttpError;
    (failure as { cause?: unknown }).cause = error;
    throw failure;
  }
  const text = await response.text();
  let body: Record<string, unknown> | null = null;
  if (text.length > 0) {
    try {
      const parsed: unknown = JSON.parse(text);
      body = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      body = null;
    }
  }
  if (!response.ok) {
    const message =
      body !== null && typeof body.message === "string"
        ? body.message
        : `request failed with status ${response.status}`;
    const failure = new Error(message) as HttpError;
    failure.status = response.status;
    failure.body = body;
    throw failure;
  }
  return body ?? {};
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  return "unexpected error";
}

function adminConfiguredFrom(error: unknown): boolean | null {
  const body = (error as HttpError).body;
  const details = body?.details;
  if (typeof details !== "object" || details === null) return null;
  const value = (details as Record<string, unknown>).adminConfigured;
  return typeof value === "boolean" ? value : null;
}

function missingAdminMessage(): string {
  return "No local admin is configured. Set SURE_TERM_ADMIN_EMAIL and SURE_TERM_ADMIN_PASSWORD, restart the host, then sign in.";
}

function readString(message: Record<string, unknown>, key: string): string | null {
  const value = message[key];
  return typeof value === "string" ? value : null;
}

function readInteger(message: Record<string, unknown>, key: string): number | null {
  const value = message[key];
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

function storageGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // A blocked storage API must not block the shell.
  }
}

function isThemeName(value: string): value is (typeof THEME_NAMES)[number] {
  return (THEME_NAMES as readonly string[]).includes(value);
}

async function loadTheme(name: string): Promise<void> {
  if (!isThemeName(name)) return;
  state.activeTheme = name;
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      themeLink.removeEventListener("load", done);
      themeLink.removeEventListener("error", done);
      resolve();
    };
    themeLink.addEventListener("load", done);
    themeLink.addEventListener("error", done);
    themeLink.href = `./themes/${name}.css`;
    setTimeout(done, 400);
  });
  storageSet(THEME_STORAGE_KEY, name);
  refreshTerminalThemes();
}

function cssVar(name: string, fallback: string): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value.length > 0 ? value : fallback;
}

function applyTerminalTheme(pane: PaneState): void {
  const foreground = cssVar("--text", "#e8eaf0");
  const background = cssVar("--bg", "#0d0f14");
  pane.terminal.options.theme = {
    background,
    foreground,
    cursor: cssVar("--primary", "#7c9cff"),
    selectionBackground: cssVar("--highlight", "#1b1f2a"),
    black: background,
    brightBlack: cssVar("--muted", "#9aa3b5"),
    white: foreground,
    brightWhite: foreground,
    red: cssVar("--error", "#ff6b6b"),
    green: cssVar("--success", "#4bd68a"),
    yellow: cssVar("--warn", "#ffd479"),
    blue: cssVar("--primary", "#7c9cff"),
  };
  pane.terminal.options.fontFamily = cssVar(
    "--font-mono",
    'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
  );
  try {
    pane.terminal.refresh(0, Math.max(0, pane.terminal.rows - 1));
  } catch {
    // Refresh is best-effort while a pane is being laid out.
  }
}

function refreshTerminalThemes(): void {
  for (const pane of state.panes) applyTerminalTheme(pane);
}

function makeToolbar(): void {
  actionsHost.replaceChildren();
  const menu = element("div", "sure-menu");
  menu.setAttribute("role", "toolbar");
  menu.setAttribute("aria-label", "Console actions");

  const addButton = (
    action: string,
    icon: string,
    description: string,
    shortcut: string | null,
    run: () => void,
  ): HTMLButtonElement => {
    const button = element("button", "sure-menu__item");
    button.type = "button";
    button.dataset.action = action;
    const label = menuLabel(description, shortcut);
    button.title = label;
    button.setAttribute("aria-label", label);
    const glyph = element("span", "sure-menu__icon", icon);
    glyph.setAttribute("aria-hidden", "true");
    button.append(glyph);
    button.addEventListener("click", run);
    menu.append(button);
    return button;
  };

  const divider = (): void => {
    menu.append(element("div", "sure-menu__divider"));
  };

  addButton("copy", "⧉", "Copy Output", "Ctrl+Shift+C", () => {
    notify("info", "Copy Output is M3b; M3a never reads the clipboard.");
  });
  addButton("clear", "⌫", "Clear Scrollback", "Ctrl+Shift+K", () => {
    void clearActivePane();
  });
  addButton("export", "⇩", "Export Transcript", null, () => {
    notify("info", "Export Transcript is M3b.");
  });
  addButton("print", "⎙", "Print Transcript", null, () => {
    notify("info", "Print Transcript is M3b.");
  });

  divider();
  addButton("panes-1", "▢", "Single Pane", null, () => {
    void setPaneCount(1);
  });
  addButton("panes-2", "▥", "Two Panes", null, () => {
    void setPaneCount(2);
  });
  addButton("panes-4", "▦", "Four Panes", null, () => {
    void setPaneCount(4);
  });

  divider();
  const themeLabel = element("label", "sure-console__theme");
  themeLabel.htmlFor = "theme-select";
  themeLabel.append(element("span", "sure-console__theme-label", "Theme"));
  const select = element("select", "sure-console__theme-select");
  select.id = "theme-select";
  select.title = "Theme";
  select.setAttribute("aria-label", "Theme");
  for (const name of THEME_NAMES) {
    const option = element("option", undefined, name);
    option.value = name;
    select.append(option);
  }
  select.value = state.activeTheme;
  select.addEventListener("change", () => {
    void loadTheme(select.value);
  });
  themeLabel.append(select);
  menu.append(themeLabel);

  divider();
  addButton("logout", "⎋", "Logout", null, () => {
    void logout();
  });

  actionsHost.append(menu);
}

function paneStatusText(pane: PaneState): string {
  if (pane.id === null) return "waiting for relay";
  if (pane.exited) return "exited";
  return "running";
}

function createPane(): PaneState {
  const shell = element("section", "sure-pane");
  shell.setAttribute("aria-label", "Terminal pane");

  const header = element("div", "sure-pane__header");
  const label = element("span", "sure-pane__label", "Pane");
  const status = element("span", "sure-pane__status", "waiting for relay");
  header.append(label, status);

  const host = element("div", "sure-pane__terminal");
  shell.append(header, host);
  paneGrid.append(shell);

  let pane: PaneState;
  const addon = new SureAgentAddon({
    onOsc: (event) => handleAddonOsc(pane, event),
  });
  const terminal = new Terminal({
    allowTransparency: true,
    cursorBlink: true,
    fontFamily: cssVar(
      "--font-mono",
      'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
    ),
    fontSize: 13,
    scrollback: 2000,
    theme: { background: cssVar("--bg", "#0d0f14"), foreground: cssVar("--text", "#e8eaf0") },
  });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  terminal.loadAddon(addon);
  pane = {
    terminal,
    fit,
    addon,
    element: shell,
    label,
    status,
    id: null,
    exited: false,
    disposed: false,
    lastCols: 0,
    lastRows: 0,
    sentCols: 0,
    sentRows: 0,
  };

  terminal.open(host);
  applyTerminalTheme(pane);
  fitPane(pane);
  terminal.onData((data) => sendInput(pane, data));
  shell.addEventListener("mousedown", () => focusPane(pane));
  return pane;
}

function fitPane(pane: PaneState): { cols: number; rows: number } {
  try {
    pane.fit.fit();
  } catch {
    // xterm reports no dimensions while a pane is hidden; keep the last size.
  }
  const cols = Math.max(1, pane.terminal.cols || pane.lastCols || 80);
  const rows = Math.max(1, pane.terminal.rows || pane.lastRows || 24);
  pane.lastCols = cols;
  pane.lastRows = rows;
  return { cols, rows };
}

function focusPane(pane: PaneState): void {
  if (pane.disposed) return;
  state.active = pane;
  for (const candidate of state.panes) {
    candidate.element.classList.toggle("is-active", candidate === pane);
  }
  try {
    pane.terminal.focus();
  } catch {
    // Focus is best-effort; the pane still accepts clicks.
  }
}

function renderLayout(): void {
  paneGrid.dataset.layout = layoutForPaneCount(Math.max(1, state.panes.length));
  paneGrid.setAttribute(
    "aria-label",
    `${state.panes.length} terminal pane${state.panes.length === 1 ? "" : "s"}`,
  );
  for (const [index, pane] of state.panes.entries()) {
    pane.label.textContent = `Pane ${index + 1}`;
    pane.status.textContent = paneStatusText(pane);
  }
}

function fitAll(force = false): void {
  for (const pane of state.panes) {
    fitPane(pane);
    if (force) sendResize(pane, true);
  }
}

async function disposePane(pane: PaneState, closeRemote: boolean): Promise<void> {
  if (pane.disposed) return;
  pane.disposed = true;
  const id = pane.id;
  pane.id = null;
  if (closeRemote && id !== null) {
    try {
      await api(`/api/panes/${id}`, { method: "DELETE" });
    } catch {
      // The relay will reap it on socket close; never block the UI.
    }
  }
  if (id !== null) state.pendingWrites.delete(id);
  pane.addon.dispose();
  try {
    pane.terminal.dispose();
  } catch {
    // Double-dispose is harmless.
  }
  pane.element.remove();
}

function closeAllPanes(): void {
  for (const pane of state.panes) {
    pane.disposed = true;
    pane.addon.dispose();
    try {
      pane.terminal.dispose();
    } catch {
      // ignore
    }
    pane.element.remove();
  }
  state.panes = [];
  state.active = null;
  paneGrid.replaceChildren();
}

async function syncPanes(targetCount: number, allocate: boolean): Promise<void> {
  const target = normalisePaneCount(targetCount);
  state.desiredCount = target;
  while (state.panes.length > target) {
    const pane = state.panes.pop();
    if (pane === undefined) break;
    if (state.active === pane) state.active = null;
    await disposePane(pane, true);
  }
  while (state.panes.length < target) {
    state.panes.push(createPane());
  }
  if (state.active === null || !state.panes.includes(state.active)) {
    state.active = state.panes[0] ?? null;
  }
  renderLayout();
  fitAll();
  if (state.active !== null) focusPane(state.active);
  if (!allocate || state.socketId === null) return;
  for (const pane of state.panes) {
    if (pane.id === null) await allocatePane(pane);
    else sendResize(pane, true);
  }
}

async function allocatePane(pane: PaneState): Promise<void> {
  if (state.stopping || pane.disposed || state.socketId === null || pane.id !== null) return;
  const socketId = state.socketId;
  const { cols, rows } = fitPane(pane);
  pane.status.textContent = "allocating";
  try {
    const created = await api("/api/panes", {
      method: "POST",
      body: { kind: "local", cols, rows, socketId },
    });
    const record = created.pane;
    const id =
      typeof record === "object" && record !== null
        ? (record as Record<string, unknown>).id
        : undefined;
    if (typeof id !== "number" || !Number.isInteger(id)) {
      throw new Error("the host did not return a pane id");
    }
    if (pane.disposed || state.socketId !== socketId) {
      try {
        await api(`/api/panes/${id}`, { method: "DELETE" });
      } catch {
        // The socket close path will clean it up.
      }
      return;
    }
    pane.id = id;
    pane.exited = false;
    state.sequencer.reset(id);
    pane.status.textContent = "running";
    sendResize(pane, true);
  } catch (error) {
    pane.status.textContent = "error";
    notify("error", `Pane could not start: ${errorMessage(error)}`);
  }
}

function sendResize(pane: PaneState, force: boolean): void {
  if (pane.id === null || state.socket === null || state.socket.readyState !== WebSocket.OPEN) {
    return;
  }
  const { cols, rows } = fitPane(pane);
  if (!force && cols === pane.sentCols && rows === pane.sentRows) return;
  try {
    state.socket.send(JSON.stringify(encodeClientResize(pane.id, cols, rows)));
    pane.sentCols = cols;
    pane.sentRows = rows;
  } catch {
    notify("error", "Resize could not be sent; the relay is not connected.");
  }
}

function queueWrite(paneId: number, seq: number, b64: string, retried = false): void {
  const queue = state.pendingWrites.get(paneId) ?? [];
  queue.push({ seq, b64, retried });
  if (queue.length > 32) queue.splice(0, queue.length - 32);
  state.pendingWrites.set(paneId, queue);
}

function sendInput(pane: PaneState, data: string): void {
  if (pane.id === null || pane.disposed) {
    notify("error", "Input was not sent: the pane has no relay binding yet.");
    return;
  }
  if (state.socket === null || state.socket.readyState !== WebSocket.OPEN) {
    notify("error", "Input was not sent: the relay is disconnected.");
    return;
  }
  if (pane.exited) {
    notify("error", "Input was not sent: the pane has exited.");
    return;
  }
  const bytes = new TextEncoder().encode(data);
  const seq = state.sequencer.next(pane.id);
  const message = encodeClientWrite(pane.id, seq, bytes);
  queueWrite(pane.id, seq, message.b64);
  try {
    state.socket.send(JSON.stringify(message));
  } catch {
    notify("error", "Input was not sent: the WebSocket write failed.");
  }
}

function handleStale(message: Record<string, unknown>): void {
  const paneId = readInteger(message, "pane");
  const expected = readInteger(message, "expected");
  const got = readInteger(message, "got");
  const pane =
    paneId === null ? undefined : state.panes.find((candidate) => candidate.id === paneId);
  if (pane === undefined || expected === null) {
    notify("error", "The host rejected input with a stale sequence and no pane context.");
    return;
  }
  state.sequencer.resync(pane.id as number, expected);
  const queue = state.pendingWrites.get(pane.id as number) ?? [];
  let failed: PendingWrite | undefined;
  if (got !== null) {
    const at = queue.findIndex((entry) => entry.seq === got);
    if (at >= 0) failed = queue.splice(at, 1)[0];
  }
  if (failed === undefined) failed = queue.shift();
  if (failed === undefined || failed.retried) {
    notify("error", "Input was rejected by the host (stale sequence) and was not delivered.");
    return;
  }
  if (state.socket === null || state.socket.readyState !== WebSocket.OPEN || pane.id === null) {
    notify("error", "Input was rejected by the host and the relay is not connected.");
    return;
  }
  const seq = state.sequencer.next(pane.id);
  queueWrite(pane.id, seq, failed.b64, true);
  state.socket.send(JSON.stringify({ type: "write", pane: pane.id, seq, b64: failed.b64 }));
  notify("info", "Input resynchronised after a stale sequence.");
}

function handleError(message: Record<string, unknown>): void {
  const code = readString(message, "code") ?? "unknown";
  if (code === "stale") {
    handleStale(message);
    return;
  }
  if (code === "buffer_limit") {
    const paneId = readInteger(message, "pane");
    const pane =
      paneId === null ? undefined : state.panes.find((candidate) => candidate.id === paneId);
    if (pane !== undefined) pane.status.textContent = "scrollback full";
    setStatus("Scrollback buffer is full (507); clear it to resume appends.", "error");
    notify("error", "Scrollback buffer is full (507). Clear the buffer to resume.");
    return;
  }
  const detail = readString(message, "message") ?? "relay error";
  setStatus(`${code}: ${detail}`, "error");
  notify("error", `${code}: ${detail}`);
}

function handleAddonOsc(pane: PaneState, event: AgentOscEvent): void {
  handleOscEvent(pane, event.kind, event.payload, event.exitCode);
}

function handleOscEvent(
  pane: PaneState,
  kind: string,
  payload: string,
  exitCode: number | undefined,
): void {
  const key = `${pane.id ?? "local"}:${kind}:${exitCode ?? ""}:${payload.slice(0, 32)}`;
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
    } else {
      setStatus(`Command finished with exit ${exitCode}`, "error");
      notify("info", `Command finished with exit ${exitCode}`);
    }
    return;
  }
  if (kind === "52:c" || kind === "52:p") {
    setStatus("OSC 52 clipboard event received; clipboard mirroring is M3b.", "info");
    return;
  }
  if (kind === "133:A" || kind === "133:B" || kind === "133:C") {
    setStatus("Command running…", "info");
  }
}

function paneForMessage(message: Record<string, unknown>): PaneState | undefined {
  const paneId = readInteger(message, "pane");
  if (paneId === null) return undefined;
  return state.panes.find((pane) => pane.id === paneId);
}

function handleServerMessage(message: Record<string, unknown>): void {
  const type = readString(message, "type");
  if (type === "status") {
    const socketId = readString(message, "socket");
    if (socketId !== null) {
      void onSocketReady(socketId);
      return;
    }
    const pane = paneForMessage(message);
    const paneState = readString(message, "state");
    if (paneState === "exited") {
      const exitCode = readInteger(message, "exitCode");
      if (pane !== undefined) {
        pane.exited = true;
        pane.status.textContent = exitCode === null ? "exited" : `exited ${exitCode}`;
      }
      setStatus(
        exitCode === null ? "A pane exited." : `A pane exited with status ${exitCode}.`,
        exitCode === 0 ? "info" : "error",
      );
      notify("info", "A terminal pane exited. Its scrollback is still visible.");
      return;
    }
    if (paneState === "closed" && pane !== undefined) {
      pane.status.textContent = "closed";
      return;
    }
    if (paneState === "resized" && pane !== undefined) {
      const cols = readInteger(message, "cols");
      const rows = readInteger(message, "rows");
      if (cols !== null && rows !== null) pane.status.textContent = `running ${cols}×${rows}`;
      return;
    }
    return;
  }
  if (type === "error") {
    handleError(message);
    return;
  }
  if (type === "osc") {
    const pane = paneForMessage(message);
    if (pane === undefined) return;
    const kind = readString(message, "kind");
    if (kind === null) return;
    const exitCode = readInteger(message, "exitCode") ?? undefined;
    const b64 = readString(message, "b64");
    let payload = "";
    if (b64 !== null) {
      try {
        payload = new TextDecoder().decode(base64ToBytes(b64));
      } catch {
        payload = "";
      }
    }
    handleOscEvent(pane, kind, payload, exitCode);
  }
}

async function onSocketReady(socketId: string): Promise<void> {
  state.socketId = socketId;
  state.reconnectAttempt = 0;
  state.sequencer.resetAll();
  state.pendingWrites.clear();
  setLinkStatus("open");
  await syncPanes(state.desiredCount, true);
}

function handleBinary(bytes: Uint8Array): void {
  const frame = decodeServerFrame(bytes);
  if (frame === null) {
    notify("error", "The relay sent an invalid binary frame; it was ignored.");
    return;
  }
  if (frame.kind === "data") {
    const pane = state.panes.find((candidate) => candidate.id === frame.pane);
    if (pane !== undefined) pane.terminal.write(frame.payload);
    return;
  }
  if (frame.kind === "resize") {
    setStatus(`Relay resize frame: ${frame.cols}×${frame.rows}`, "info");
    return;
  }
  setStatus(`Group frame received (${frame.payload.length} bytes)`, "info");
}

function handleText(text: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    notify("error", "The relay sent malformed JSON; it was ignored.");
    return;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    notify("error", "The relay sent an unexpected message; it was ignored.");
    return;
  }
  handleServerMessage(parsed as Record<string, unknown>);
}

function clearReconnectTimer(): void {
  if (state.reconnectTimer !== null) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
}

function preparePanesForReconnect(): void {
  state.sequencer.resetAll();
  state.pendingWrites.clear();
  for (const pane of state.panes) {
    pane.id = null;
    pane.exited = true;
    pane.lastCols = 0;
    pane.lastRows = 0;
    pane.sentCols = 0;
    pane.sentRows = 0;
    pane.terminal.reset();
    pane.terminal.write("\r\n[relay disconnected]\r\n");
    pane.status.textContent = "reconnecting";
  }
}

function scheduleReconnect(): void {
  clearReconnectTimer();
  const delay = RECONNECT_DELAYS[Math.min(state.reconnectAttempt, RECONNECT_DELAYS.length - 1)] ??
    RECONNECT_DELAYS[RECONNECT_DELAYS.length - 1] ??
    8000;
  state.reconnectAttempt += 1;
  setLinkStatus("reconnecting");
  setStatus(`Relay disconnected; retrying in ${Math.round(delay / 1000)}s…`, "info");
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    void (async () => {
      if (state.stopping) return;
      try {
        await api("/api/auth/session");
      } catch (error) {
        if ((error as HttpError).status === 401) {
          showLogin(
            adminConfiguredFrom(error) === false
              ? missingAdminMessage()
              : "Your session expired. Sign in again.",
          );
          return;
        }
      }
      connect();
    })();
  }, delay);
}

function connect(): void {
  if (state.stopping || state.config === null) return;
  clearReconnectTimer();
  setLinkStatus("connecting");
  let url: string;
  try {
    url = relayWebSocketUrl(state.config.relayUrl, window.location);
  } catch {
    setStatus("The configured relay URL is invalid.", "error");
    notify("error", "The configured relay URL is invalid.");
    return;
  }
  let socket: WebSocket;
  try {
    socket = new WebSocket(url);
  } catch {
    setStatus("The WebSocket could not be created.", "error");
    notify("error", "The WebSocket could not be created.");
    scheduleReconnect();
    return;
  }
  state.socket = socket;
  socket.binaryType = "arraybuffer";
  socket.addEventListener("open", () => {
    if (state.socket !== socket) return;
    try {
      socket.send(JSON.stringify({ type: "hello" }));
    } catch {
      notify("error", "The relay greeting could not be sent.");
    }
  });
  socket.addEventListener("message", (event: MessageEvent) => {
    if (state.socket !== socket) return;
    if (typeof event.data === "string") {
      handleText(event.data);
      return;
    }
    if (event.data instanceof ArrayBuffer) {
      handleBinary(new Uint8Array(event.data));
      return;
    }
    if (event.data instanceof Blob) {
      void event.data.arrayBuffer().then((buffer) => {
        if (state.socket === socket) handleBinary(new Uint8Array(buffer));
      });
    }
  });
  socket.addEventListener("close", () => {
    if (state.socket !== socket) return;
    state.socket = null;
    state.socketId = null;
    preparePanesForReconnect();
    if (state.stopping) return;
    setLinkStatus("closed");
    scheduleReconnect();
  });
  socket.addEventListener("error", () => {
    // The close event owns reconnect policy; this only avoids a console error.
  });
}

function stopConsole(): void {
  state.stopping = true;
  clearReconnectTimer();
  if (state.socket !== null) {
    const socket = state.socket;
    state.socket = null;
    try {
      socket.close();
    } catch {
      // ignore
    }
  }
  state.socketId = null;
  closeAllPanes();
  state.sequencer.resetAll();
  state.pendingWrites.clear();
  state.reconnectAttempt = 0;
  renderLayout();
}

async function loadConsole(): Promise<void> {
  let config: AppConfig;
  try {
    const raw = await api("/api/config");
    if (
      typeof raw.uiUrl !== "string" ||
      typeof raw.relayUrl !== "string" ||
      typeof raw.version !== "string" ||
      typeof raw.build !== "string"
    ) {
      throw new Error("the host returned an incomplete configuration");
    }
    config = {
      uiUrl: raw.uiUrl,
      relayUrl: raw.relayUrl,
      version: raw.version,
      build: raw.build,
      coreAbi: typeof raw.coreAbi === "number" || typeof raw.coreAbi === "string" ? raw.coreAbi : "",
    };
  } catch (error) {
    if ((error as HttpError).status === 401) {
      showLogin(adminConfiguredFrom(error) === false ? missingAdminMessage() : "Sign in to continue.");
      return;
    }
    showLogin(`The host configuration could not be loaded: ${errorMessage(error)}`);
    return;
  }
  state.config = config;
  state.stopping = false;
  const stored = storageGet(THEME_STORAGE_KEY);
  await loadTheme(stored !== null && isThemeName(stored) ? stored : DEFAULT_THEME);
  makeToolbar();
  transcript.hidden = true;
  showConsole();
  await syncPanes(1, false);
  setStatus(`sure-agent-term ${config.version} · core ABI ${config.coreAbi}`, "info");
  connect();
}

async function login(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  loginSubmit.disabled = true;
  loginError.hidden = true;
  try {
    await api("/api/auth/login", {
      method: "POST",
      body: { email: loginEmail.value, password: loginPassword.value },
    });
    loginPassword.value = "";
    await loadConsole();
  } catch (error) {
    const failure = error as HttpError;
    if (adminConfiguredFrom(error) === false) {
      loginError.textContent = missingAdminMessage();
    } else if (failure.status === 401) {
      loginError.textContent = "Email or password was not accepted.";
    } else {
      loginError.textContent = errorMessage(error);
    }
    loginError.hidden = false;
    notify("error", loginError.textContent);
  } finally {
    loginSubmit.disabled = false;
    loginPassword.focus();
  }
}

async function logout(): Promise<void> {
  state.stopping = true;
  try {
    await api("/api/auth/logout", { method: "POST" });
  } catch {
    // A dead host still signs the browser out locally.
  }
  showLogin("Signed out.");
}

async function clearActivePane(): Promise<void> {
  const pane = state.active;
  if (pane === null) return;
  pane.terminal.clear();
  if (pane.id !== null) {
    try {
      await api("/api/buffer/clear", { method: "POST", body: { pane: pane.id } });
    } catch (error) {
      notify("error", `The server buffer could not be cleared: ${errorMessage(error)}`);
      return;
    }
  }
  setStatus("Scrollback cleared.", "success");
}

async function setPaneCount(count: number): Promise<void> {
  const target = normalisePaneCount(count);
  const change = planPaneChange(state.panes.length, target);
  if (change.from === change.to && state.panes.length === target) return;
  await syncPanes(target, state.socketId !== null);
  setStatus(`${target} pane${target === 1 ? "" : "s"} (${layoutForPaneCount(target)}).`, "info");
}

function boot(): void {
  loginForm.addEventListener("submit", (event) => {
    void login(event);
  });
  const resizeObserver = new ResizeObserver(() => {
    if (consoleView.hidden) return;
    fitAll();
    for (const pane of state.panes) sendResize(pane, false);
  });
  resizeObserver.observe(viewport);
  window.addEventListener("beforeunload", () => {
    state.stopping = true;
    clearReconnectTimer();
    if (state.socket !== null) {
      try {
        state.socket.close();
      } catch {
        // ignore
      }
    }
  });
  void (async () => {
    try {
      await api("/api/auth/session");
    } catch (error) {
      if ((error as HttpError).status === 401) {
        showLogin(
          adminConfiguredFrom(error) === false ? missingAdminMessage() : undefined,
        );
        return;
      }
      showLogin(`The host could not be reached: ${errorMessage(error)}`);
      return;
    }
    await loadConsole();
  })();
}

boot();
