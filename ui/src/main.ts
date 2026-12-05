// SPDX-License-Identifier: MIT
// M4 browser shell: login, authenticated config, one binary WebSocket relay,
// multi-tab persistent sessions, per-tab splits, geometry/font scaling, the
// settings/CRUD drawer, scriptlet approvals and the updater panel. The host
// owns every PTY; this module decodes relay frames and forwards input/resize.

import { byId, element, readInteger, readString, storageGet, storageSet } from "./dom";
import { api, adminConfiguredFrom, errorMessage, missingAdminMessage, type HttpError } from "./http";
import { notify, setLinkStatus, setStatus } from "./status";
import {
  CONSOLE_ACTIONS,
  EXPORT_FORMATS,
  exportFilename,
  exportMime,
  type ExportFormat,
} from "./actions";
import {
  ClipboardState,
  type ConsoleKeyAction,
} from "./clipboard";
import {
  PRINT_DEFAULT_LIMIT,
  PRINT_MAX_LIMIT,
  clampPrintLimit,
  renderBufferDocument,
  visibleBufferLines,
} from "./print";
import {
  encodeClientWrite,
  menuLabel,
  relayWebSocketUrl,
  WriteSequencer,
} from "./protocol";
import {
  createPayload,
  emptyValues,
  RESOURCE_FIELDS,
  serverErrors,
  validateResource,
  type ResourceKind,
} from "./forms";
import {
  EMPTY_UPDATE_VIEW,
  SETTINGS_SECTIONS,
  parseHostSettings,
  parseSessions,
  terminalErrorMessage,
  type ApprovalSummary,
  type ConnectionTarget,
  type GroupSummary,
  type HostSummary,
  type KeySummary,
  type ScriptletSummary,
  type SessionSummary,
  type SettingsSection,
  type UpdateView,
} from "./settings";
import {
  MAX_PANES_PER_TAB,
  countLeaves,
  createLeaf,
  deserializeSplitTree,
  findLeaf,
  listLeaves,
  moveFocus,
  removeLeaf,
  setSplitRatio,
  splitLeaf,
  updateLeafSession,
  type SplitDirection,
  type SplitNode,
} from "./splits";
import { renderSplitTree, renderTabStrip, type TabStripView } from "./workspace-ui";
import { createSessionClient } from "./session-client";
import { createCloseDialog } from "./close-dialog";
import { createSessionsPanel } from "./sessions-panel";
import { createClipboardUi } from "./clipboard-ui";
import { createAuthUi } from "./auth-ui";
import { createSettingsUi } from "./settings-ui";
import { createConnectionManager, type WorkspaceConnectionHost } from "./connection-manager";
import { createUpdatePanel } from "./update-panel";
import {
  createTabStore,
  tablistKeyAction,
  type SerializedTabState,
  type TabRecord,
} from "@shing.wong/sure-ui/tabs";
import {
  GENERATED_FIELDS as HOST_FIELDS,
  renderForm as renderHostForm,
  type FieldSpec,
  type FormSpec,
} from "./generated/form-host";
import { renderForm as renderGroupForm, GENERATED_FIELDS as GROUP_FIELDS } from "./generated/form-group";
import { renderForm as renderKeyForm, GENERATED_FIELDS as KEY_FIELDS } from "./generated/form-key";
import {
  renderForm as renderScriptletForm,
  GENERATED_FIELDS as SCRIPTLET_FIELDS,
} from "./generated/form-scriptlet";
import {
  renderForm as renderTerminalForm,
  GENERATED_FIELDS as TERMINAL_FIELDS,
} from "./generated/form-terminal";
import type { PaneState } from "./pane";
import "./app.css";

export type { PaneState } from "./pane";

type PhosphorMode = "theme" | "amber" | "green" | "white";

interface ThemeChoice {
  readonly id: string;
  readonly label: string;
  readonly base: string;
  readonly phosphor: PhosphorMode;
  readonly scanlines: boolean;
}

const TERMINAL_THEMES: readonly ThemeChoice[] = [
  { id: "crt", label: "CRT", base: "positronic", phosphor: "theme", scanlines: true },
  { id: "amber", label: "Amber", base: "positronic", phosphor: "amber", scanlines: true },
  { id: "green", label: "Green", base: "positronic", phosphor: "green", scanlines: true },
  { id: "white", label: "White", base: "positronic", phosphor: "white", scanlines: true },
];

const BASE_THEMES = [
  "positronic",
  "nord",
  "forest",
  "dracula",
  "dark",
  "vision-system",
  "vision-atkinson",
] as const;

const THEME_CHOICES: readonly ThemeChoice[] = [
  ...TERMINAL_THEMES,
  ...BASE_THEMES.map((id) => ({
    id,
    label: id,
    base: id,
    phosphor: "theme" as const,
    scanlines: false,
  })),
];

const DEFAULT_THEME = "crt";
const RECONNECT_DELAYS = [500, 1000, 2000, 4000, 8000];
const THEME_STORAGE_KEY = "sure-agent-term.theme";
const TERMINAL_PHOSPHOR_KEY = "sure-agent-term.phosphor";
const TERMINAL_SCANLINES_KEY = "sure-agent-term.scanlines";
const CLIPBOARD_MODE_STORAGE_KEY = "sure-agent-term.clipboard-mode";
const TABS_STORAGE_KEY = "sure-agent-term.tabs.v1";
const BUFFER_EXPORT_LIMIT = clampPrintLimit(PRINT_MAX_LIMIT);
const LOCAL_TARGET: ConnectionTarget = { kind: "local", name: "Local shell" };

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

export interface ShellState {
  config: AppConfig | null;
  socket: WebSocket | null;
  socketId: string | null;
  sequencer: WriteSequencer;
  pendingWrites: Map<number, PendingWrite[]>;
  reconnectAttempt: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  stopping: boolean;
  activeTheme: string;
}

export interface TermTabMeta {
  tree: SplitNode;
  activePaneKey: string;
}

interface ResourceFormState {
  readonly kind: ResourceKind;
  readonly title: string;
  values: Record<string, string>;
  errors: Record<string, string>;
  formError: string | null;
  busy: boolean;
}

export interface SettingsState {
  open: boolean;
  section: SettingsSection;
  approvals: ApprovalSummary[];
  scriptlets: ScriptletSummary[];
  hosts: HostSummary[];
  groups: GroupSummary[];
  connections: SessionSummary[];
  keys: KeySummary[];
  selectedGroupId: number | null;
  vaultUnlocked: boolean;
  update: UpdateView;
  updateBusy: boolean;
}

const state: ShellState = {
  config: null,
  socket: null,
  socketId: null,
  sequencer: new WriteSequencer(),
  pendingWrites: new Map(),
  reconnectAttempt: 0,
  reconnectTimer: null,
  stopping: true,
  activeTheme: DEFAULT_THEME,
};

const clipboard = new ClipboardState();

interface TerminalSettings {
  phosphor: PhosphorMode;
  scanlines: boolean;
}

let terminalSettings: TerminalSettings = { phosphor: "theme", scanlines: true };

let exportMenuOpen = false;
let approvalRefreshTimer: ReturnType<typeof setInterval> | null = null;
let formState: ResourceFormState | null = null;
let settingsFocusBeforeOpen: HTMLElement | null = null;
let paneCounter = 0;

const settingsState: SettingsState = {
  open: false,
  section: "theme",
  approvals: [],
  scriptlets: [],
  hosts: [],
  groups: [],
  connections: [],
  keys: [],
  selectedGroupId: null,
  vaultUnlocked: false,
  update: EMPTY_UPDATE_VIEW,
  updateBusy: false,
};

const consoleView = byId<HTMLElement>("console-view");
const actionsHost = byId<HTMLElement>("console-actions");
const viewport = byId<HTMLElement>("console-viewport");
const tabStrip = byId<HTMLElement>("tab-strip");
const tabPanels = byId<HTMLElement>("tab-panels");
const tabOverflow = byId<HTMLButtonElement>("tab-overflow");
const tabAdd = byId<HTMLButtonElement>("tab-add");
const tabSheet = byId<HTMLDialogElement>("tab-sheet");
const tabSheetBody = byId<HTMLElement>("tab-sheet-body");
const tabSheetClose = byId<HTMLButtonElement>("tab-sheet-close");
const themeLink = byId<HTMLLinkElement>("theme-link");
const settingsOverlay = byId<HTMLElement>("settings-overlay");
const settingsNav = byId<HTMLElement>("settings-nav");
const settingsClose = byId<HTMLButtonElement>("settings-close");
const settingsTheme = byId<HTMLSelectElement>("settings-theme");
const hostAdd = byId<HTMLButtonElement>("host-add");
const connectionsRefresh = byId<HTMLButtonElement>("connections-refresh");
const connectionNewLocal = byId<HTMLButtonElement>("connection-new-local");
const groupAdd = byId<HTMLButtonElement>("group-add");
const keyAdd = byId<HTMLButtonElement>("key-add");
const formModal = byId<HTMLDialogElement>("form-modal");
const formModalBody = byId<HTMLElement>("form-modal-body");

const panelByTab = new Map<string, HTMLElement>();
const renderedTree = new Map<string, string>();
let recentOsc = new Map<string, number>();

/* Tab store -------------------------------------------------------------- */

function tabIdGenerator(): string {
  return `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function paneKeyGenerator(): string {
  paneCounter += 1;
  return `pane_${Date.now().toString(36)}_${paneCounter.toString(36)}`;
}

function tabPersistence() {
  return {
    load(): SerializedTabState<TermTabMeta> | null {
      const raw = storageGet(TABS_STORAGE_KEY);
      if (raw === null) return null;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== "object" || parsed === null) return null;
        const record = parsed as Record<string, unknown>;
        if (record.version !== 1 || !Array.isArray(record.tabs)) return null;
        return parsed as SerializedTabState<TermTabMeta>;
      } catch {
        return null;
      }
    },
    save(stateValue: SerializedTabState<TermTabMeta>): void {
      storageSet(TABS_STORAGE_KEY, JSON.stringify(stateValue));
    },
  };
}

const tabStore = createTabStore<TermTabMeta>({
  maxTabs: 16,
  idGenerator: tabIdGenerator,
  canClose: (tab) => canCloseTab(tab),
  persistence: tabPersistence(),
  onPersistenceError: () => {
    notify("info", "Tabs could not be saved in this browser; the workspace still works.", "toast");
  },
});

/* Components ------------------------------------------------------------- */

const updatePanel = createUpdatePanel(settingsState);
const clipboardUi = createClipboardUi({ state, clipboard, activePane });
const sessionClient = createSessionClient({
  state,
  clipboard,
  clipboardUi,
  onActivity: handlePaneActivity,
  onStatus: handlePaneStatus,
  onExit: handlePaneExit,
  onCommandExit: handleCommandExit,
  onFocus: focusPane,
  onClose: requestClosePane,
  onReattach: reattachPane,
  onGeometryRequest: requestPaneGeometry,
  onConsoleKey: (pane, action) => runConsoleKey(pane, action),
});
const closeDialog = createCloseDialog();
const sessionsPanel = createSessionsPanel({
  activePane,
  attachSession: openDetachedSession,
  applyGeometry: (pane, geometry) => {
    sessionClient.setGeometry(pane, geometry);
    sessionClient.sendResize(pane, true);
  },
});
const workspaceHost: WorkspaceConnectionHost = {
  openSessionTab,
  splitSessionInActiveTab,
  focusSession,
};
const connectionManager = createConnectionManager({
  settings: settingsState,
  closeSettings,
  selectSettingsSection,
  openResourceForm: (kind, initial, title) => openResourceForm(kind, initial, title),
  refreshKeys: () => settingsUi.refreshKeys(),
  workspace: workspaceHost,
  openDetachedSession,
  killSession: (sessionId) => sessionClient.killSession(sessionId),
  refreshSessions,
});
const settingsUi = createSettingsUi({
  state,
  settings: settingsState,
  activeSessionId: () => activePane()?.sessionId ?? null,
  openScriptletForm: () => openResourceForm("scriptlet"),
  openKeyForm: () => openResourceForm("key"),
});
const authUi = createAuthUi({
  loadConsole,
  stopConsole,
  onLogout: () => {
    state.stopping = true;
    settingsState.vaultUnlocked = false;
    settingsState.keys = [];
    settingsState.approvals = [];
    keyAdd.disabled = true;
    settingsUi.updateApprovalBadge();
  },
});

/* Theme and toolbar ------------------------------------------------------ */

function themeChoice(value: string): ThemeChoice | null {
  return THEME_CHOICES.find((choice) => choice.id === value) ?? null;
}

function isThemeName(value: string): boolean {
  return themeChoice(value) !== null;
}

function isPhosphor(value: string | null): value is PhosphorMode {
  return value === "theme" || value === "amber" || value === "green" || value === "white";
}

function applyTerminalAppearance(): void {
  consoleView.dataset.phosphor = terminalSettings.phosphor;
  consoleView.dataset.scanlines = terminalSettings.scanlines ? "true" : "false";
}

function persistTerminalSettings(): void {
  storageSet(TERMINAL_PHOSPHOR_KEY, terminalSettings.phosphor);
  storageSet(TERMINAL_SCANLINES_KEY, terminalSettings.scanlines ? "true" : "false");
}

function setTerminalSettings(next: TerminalSettings): void {
  terminalSettings = next;
  applyTerminalAppearance();
  persistTerminalSettings();
  sessionClient.refreshThemes();
}

function renderTerminalSettings(): void {
  const host = byId<HTMLElement>("terminal-form-host");
  host.replaceChildren();
  const form = renderTerminalForm(
    {
      id: "terminal-form",
      title: "Terminal appearance",
      fields: TERMINAL_FIELDS,
    },
    {
      values: {
        phosphor: terminalSettings.phosphor,
        scanlines: terminalSettings.scanlines ? "on" : "off",
      },
      busy: false,
      submitLabel: "Apply",
      validate: false,
      onChange: (name, value) => {
        if (name === "phosphor" && isPhosphor(value)) {
          setTerminalSettings({ ...terminalSettings, phosphor: value });
        } else if (name === "scanlines") {
          setTerminalSettings({ ...terminalSettings, scanlines: value === "on" });
        }
      },
      onSubmit: () => {
        applyTerminalAppearance();
        persistTerminalSettings();
        setStatus("Terminal appearance saved.", "success");
      },
    },
  );
  host.append(form);
}

async function loadTheme(name: string, applyPreset = true): Promise<void> {
  const choice = themeChoice(name);
  if (choice === null) return;
  state.activeTheme = choice.id;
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
    themeLink.href = `./themes/${choice.base}.css`;
    setTimeout(done, 400);
  });
  if (applyPreset) {
    setTerminalSettings({ phosphor: choice.phosphor, scanlines: choice.scanlines });
  } else {
    applyTerminalAppearance();
  }
  storageSet(THEME_STORAGE_KEY, choice.id);
  settingsTheme.value = choice.id;
  const toolbarTheme = document.getElementById("theme-select");
  if (toolbarTheme instanceof HTMLSelectElement) toolbarTheme.value = choice.id;
  sessionClient.refreshThemes();
  if (settingsState.open && settingsState.section === "terminal") renderTerminalSettings();
}

function setClipboardMode(putty: boolean, announce: boolean): void {
  clipboard.setSyncPrimaryToClipboard(putty);
  storageSet(CLIPBOARD_MODE_STORAGE_KEY, putty ? "putty" : "standard");
  const toolbarMode = document.getElementById("sync-primary");
  if (toolbarMode instanceof HTMLInputElement) toolbarMode.checked = putty;
  for (const radio of document.querySelectorAll<HTMLInputElement>(
    'input[name="settings-clipboard"]',
  )) {
    radio.checked = radio.value === (putty ? "putty" : "standard");
  }
  if (announce) {
    setStatus(
      putty
        ? "PuTTY mode: selections also copy to the clipboard."
        : "Standard mode: selections stay in PRIMARY; Ctrl+Shift+C copies.",
      "info",
    );
  }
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

  const runs: Record<string, () => void> = {
    "copy-whole": () => {
      void clipboardUi.copyWholeActivePane(activePane());
    },
    clear: () => {
      void clearActivePane(activePane());
    },
    export: () => {
      setExportMenu(!exportMenuOpen);
    },
    "print-screen": () => {
      void printScreen(activePane());
    },
    "print-buffer": () => {
      void printBuffer(activePane());
    },
  };
  for (const action of CONSOLE_ACTIONS) {
    const button = addButton(
      action.action,
      action.icon,
      action.description,
      action.shortcut,
      runs[action.action] ?? (() => {}),
    );
    if (action.action === "export") {
      button.setAttribute("aria-haspopup", "menu");
      button.setAttribute("aria-expanded", "false");
      button.setAttribute("aria-controls", "export-menu");
      menu.append(buildExportMenu());
    }
  }

  divider();
  addButton("new-tab", "＋", "New Terminal Tab", "Alt+Shift+T", () => {
    void openSessionTab(LOCAL_TARGET);
  });
  addButton("split-right", "⇥", "Split Right", "Alt+Shift+D", () => {
    void splitSessionInActiveTab(LOCAL_TARGET, "horizontal");
  });
  addButton("split-down", "⇩", "Split Down", "Alt+Shift+E", () => {
    void splitSessionInActiveTab(LOCAL_TARGET, "vertical");
  });

  divider();
  addButton("connections", "⇄", "Connections", null, () => {
    openSettings("hosts");
  });
  const approvalsButton = addButton("approvals", "◆", "Approvals", "Ctrl+Shift+R", () => {
    openSettings("scriptlets");
  });
  approvalsButton.dataset.label = "Approvals";
  approvalsButton.dataset.shortcut = "Ctrl+Shift+R";

  divider();
  const themeLabel = element("label", "sure-console__theme");
  themeLabel.htmlFor = "theme-select";
  themeLabel.append(element("span", "sure-console__theme-label", "Theme"));
  const select = element("select", "sure-console__theme-select");
  select.id = "theme-select";
  select.title = "Theme";
  select.setAttribute("aria-label", "Theme");
  for (const choice of THEME_CHOICES) {
    const option = element("option", undefined, choice.label);
    option.value = choice.id;
    select.append(option);
  }
  select.value = state.activeTheme;
  select.addEventListener("change", () => {
    void loadTheme(select.value);
  });
  themeLabel.append(select);
  menu.append(themeLabel);

  const modeLabel = element("label", "sure-console__mode");
  modeLabel.title = "Standard / PuTTY clipboard mode";
  const mode = element("input", "sure-console__mode-input");
  mode.type = "checkbox";
  mode.id = "sync-primary";
  mode.checked = clipboard.syncPrimaryToClipboard;
  mode.setAttribute("aria-label", "PuTTY mode: sync primary selection to clipboard");
  mode.addEventListener("change", () => {
    setClipboardMode(mode.checked, true);
  });
  modeLabel.append(mode, element("span", "sure-console__mode-label", "PuTTY"));
  menu.append(modeLabel);

  divider();
  addButton("settings", "⚙", "Settings", null, () => {
    openSettings();
  });
  addButton("logout", "⎋", "Logout", null, () => {
    void authUi.logout();
  });

  actionsHost.append(menu);
}

function buildExportMenu(): HTMLElement {
  const menu = element("div", "sure-menu__popover");
  menu.id = "export-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "Export format");
  menu.hidden = true;
  for (const format of EXPORT_FORMATS) {
    const item = element("button", "sure-menu__choice", `Export .${format}`);
    item.type = "button";
    item.setAttribute("role", "menuitem");
    item.dataset.format = format;
    item.addEventListener("click", () => {
      setExportMenu(false);
      void exportBuffer(format);
    });
    menu.append(item);
  }
  return menu;
}

function setExportMenu(open: boolean): void {
  exportMenuOpen = open;
  const menu = document.getElementById("export-menu");
  if (menu !== null) menu.hidden = !open;
  const button = actionsHost.querySelector<HTMLButtonElement>('[data-action="export"]');
  if (button !== null) button.setAttribute("aria-expanded", String(open));
}

/* Tab and split helpers -------------------------------------------------- */

function normalizeMeta(raw: unknown): TermTabMeta | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const tree = deserializeSplitTree(record.tree);
  if (tree === null) return null;
  const leaves = listLeaves(tree);
  if (leaves.length === 0) return null;
  const requested = record.activePaneKey;
  const active =
    typeof requested === "string" &&
    leaves.some((leaf) => leaf.type === "leaf" && leaf.paneKey === requested)
      ? requested
      : firstPaneKey(tree);
  return { tree, activePaneKey: active };
}

function firstPaneKey(tree: SplitNode): string {
  const leaf = listLeaves(tree)[0];
  return leaf !== undefined && leaf.type === "leaf" ? leaf.paneKey : "";
}

function activeTabRecord(): TabRecord<TermTabMeta> | undefined {
  const snapshot = tabStore.snapshot();
  return snapshot.tabs.find((tab) => tab.id === snapshot.activeId);
}

function activePane(): PaneState | null {
  const tab = activeTabRecord();
  if (tab === undefined) return null;
  const meta = normalizeMeta(tab.meta);
  if (meta === null) return null;
  return sessionClient.pane(meta.activePaneKey) ?? null;
}

function findTabForPane(paneKey: string): string | null {
  for (const tab of tabStore.snapshot().tabs) {
    const meta = normalizeMeta(tab.meta);
    if (meta !== null && findLeaf(meta.tree, paneKey) !== null) return tab.id;
  }
  return null;
}

/** Persist the host session id on the split-tree leaf that owns the pane. */
function syncLeafSession(pane: PaneState): void {
  const tabId = findTabForPane(pane.paneKey);
  if (tabId === null) return;
  const tab = tabStore.get(tabId);
  if (tab === undefined) return;
  const meta = normalizeMeta(tab.meta);
  if (meta === null) return;
  const leaf = findLeaf(meta.tree, pane.paneKey);
  if (leaf === null || leaf.type !== "leaf" || leaf.sessionId === pane.sessionId) return;
  tabStore.update(tabId, {
    meta: { ...meta, tree: updateLeafSession(meta.tree, pane.paneKey, pane.sessionId) },
  });
}

function tabTitle(tab: TabRecord<TermTabMeta>): string {
  const meta = normalizeMeta(tab.meta);
  if (meta === null) return "Terminal";
  const pane = sessionClient.pane(meta.activePaneKey);
  const leafCount = countLeaves(meta.tree);
  const base = pane?.label.textContent?.trim() || pane?.target.name || "Terminal";
  return leafCount > 1 ? `${base} (${leafCount})` : base;
}

function ensurePaneForLeaf(leaf: SplitNode): PaneState {
  if (leaf.type !== "leaf") throw new Error("expected a leaf");
  const existing = sessionClient.pane(leaf.paneKey);
  if (existing !== undefined) return existing;
  return sessionClient.createPane(leaf.paneKey, {
    kind: "local",
    name: leaf.sessionId === null ? "Local shell" : "Restoring session…",
  });
}

function renderWorkspace(): void {
  if (state.stopping) return;
  const snapshot = tabStore.snapshot();
  const views: TabStripView[] = snapshot.tabs.map((tab) => ({
    id: tab.id,
    title: tab.title,
    badge: tab.badge,
    status: tab.status,
    dirty: tab.dirty,
    closable: tab.closable,
    pinned: tab.pinned,
  }));
  renderTabStrip(tabStrip, views, snapshot.activeId, {
    onActivate: activateTab,
    onClose: (id) => void requestCloseTab(id),
    onKeyDown: handleTabKeyDown,
  });
  tabOverflow.textContent = `▾ ${snapshot.tabs.length}`;
  tabOverflow.setAttribute("aria-label", `Show all ${snapshot.tabs.length} tabs`);
  renderPanels(snapshot);
}

function renderPanels(snapshot: ReturnType<typeof tabStore.snapshot>): void {
  const seen = new Set<string>();
  for (const tab of snapshot.tabs) {
    seen.add(tab.id);
    let panel = panelByTab.get(tab.id);
    if (panel === undefined) {
      panel = element("div", "sure-tabs__panel");
      panel.id = `tab-panel-${tab.id}`;
      panel.setAttribute("role", "tabpanel");
      panel.setAttribute("aria-labelledby", `tab-${tab.id}`);
      tabPanels.append(panel);
      panelByTab.set(tab.id, panel);
    }
    panel.hidden = tab.id !== snapshot.activeId;
    const meta = normalizeMeta(tab.meta);
    if (meta === null) {
      panel.replaceChildren();
      renderedTree.delete(tab.id);
      continue;
    }
    for (const leaf of listLeaves(meta.tree)) ensurePaneForLeaf(leaf);
    const key = JSON.stringify(meta.tree);
    if (renderedTree.get(tab.id) !== key) {
      renderSplitTree(panel, meta.tree, {
        paneElement: (paneKey) => sessionClient.elementFor(paneKey),
        onRatio: (path, ratio) => {
          const current = tabStore.get(tab.id);
          if (current === undefined) return;
          const currentMeta = normalizeMeta(current.meta);
          if (currentMeta === null) return;
          tabStore.update(tab.id, {
            meta: {
              ...currentMeta,
              tree: setSplitRatio(currentMeta.tree, path, ratio),
            },
          });
        },
      });
      renderedTree.set(tab.id, key);
    }
    const leafCount = countLeaves(meta.tree);
    for (const leaf of listLeaves(meta.tree)) {
      if (leaf.type !== "leaf") continue;
      const pane = sessionClient.pane(leaf.paneKey);
      if (pane === undefined) continue;
      pane.element.classList.toggle(
        "is-active",
        tab.id === snapshot.activeId && leaf.paneKey === meta.activePaneKey,
      );
      sessionClient.setChrome(pane, { closeVisible: leafCount > 1 });
    }
  }
  for (const [id, panel] of [...panelByTab]) {
    if (seen.has(id)) continue;
    panel.remove();
    panelByTab.delete(id);
    renderedTree.delete(id);
  }
}

function activateTab(tabId: string): void {
  if (!tabStore.activate(tabId)) return;
  const tab = tabStore.get(tabId);
  if (tab !== undefined && (tab.badge !== null || tab.status === "active")) {
    tabStore.update(tabId, { badge: null, status: tab.status === "error" ? "error" : "idle" });
  }
  requestAnimationFrame(() => activateTabPanes(tabId));
}

function activateTabPanes(tabId: string): void {
  const tab = tabStore.get(tabId);
  if (tab === undefined || state.stopping) return;
  const meta = normalizeMeta(tab.meta);
  if (meta === null) return;
  for (const leaf of listLeaves(meta.tree)) {
    if (leaf.type !== "leaf") continue;
    const pane = sessionClient.pane(leaf.paneKey);
    if (pane === undefined) continue;
    sessionClient.openPane(pane);
    if (pane.geometry === null || (pane.geometry.mode !== "fixed" && pane.geometry.resizable)) {
      sessionClient.fitPane(pane);
      sessionClient.sendResize(pane, false);
    } else {
      sessionClient.applyGeometry(pane);
    }
  }
  const pane = sessionClient.pane(meta.activePaneKey);
  if (pane !== undefined) sessionClient.focusPane(pane);
}

function handleTabKeyDown(event: KeyboardEvent, index: number, id: string): void {
  const count = tabStore.snapshot().tabs.length;
  const action = tablistKeyAction(event.key, index, count);
  if (action === null) return;
  event.preventDefault();
  if (action.type === "close") {
    void requestCloseTab(id);
    return;
  }
  tabStore.activateByIndex(action.index + 1);
  requestAnimationFrame(() => {
    const active = tabStore.snapshot().activeId;
    if (active !== null) {
      tabStrip.querySelector<HTMLElement>(`[data-tab-id="${active}"]`)?.focus();
    }
  });
}

async function openSessionTab(target: ConnectionTarget): Promise<void> {
  if (state.stopping) return;
  const paneKey = paneKeyGenerator();
  const pane = sessionClient.createPane(paneKey, target);
  const opened = tabStore.open({
    kind: "terminal",
    title: target.name,
    meta: { tree: createLeaf(paneKey, null), activePaneKey: paneKey },
  });
  if (!opened.ok) {
    sessionClient.disposePane(pane);
    notify("error", `The tab limit (${opened.maxTabs}) was reached; close a tab first.`);
    return;
  }
  renderWorkspace();
  activateTabPanes(opened.tab.id);
  await sessionClient.startSession(pane);
  syncLeafSession(pane);
}

async function splitSessionInActiveTab(
  target: ConnectionTarget,
  direction: SplitDirection = "horizontal",
): Promise<void> {
  const tab = activeTabRecord();
  if (tab === undefined) {
    await openSessionTab(target);
    return;
  }
  const meta = normalizeMeta(tab.meta);
  if (meta === null) {
    await openSessionTab(target);
    return;
  }
  if (countLeaves(meta.tree) >= MAX_PANES_PER_TAB) {
    notify("info", `A tab supports at most ${MAX_PANES_PER_TAB} panes.`, "toast");
    return;
  }
  const paneKey = paneKeyGenerator();
  const pane = sessionClient.createPane(paneKey, target);
  const result = splitLeaf(meta.tree, meta.activePaneKey, direction, paneKey, null);
  if (!result.ok) {
    sessionClient.disposePane(pane);
    notify("info", "Select a pane before splitting.", "toast");
    return;
  }
  tabStore.update(tab.id, { meta: { tree: result.root, activePaneKey: paneKey } });
  renderWorkspace();
  activateTabPanes(tab.id);
  await sessionClient.startSession(pane);
  syncLeafSession(pane);
}

/* Workspace callbacks ---------------------------------------------------- */

function focusPane(pane: PaneState): void {
  const tabId = findTabForPane(pane.paneKey);
  if (tabId === null) return;
  const tab = tabStore.get(tabId);
  if (tab === undefined) return;
  const meta = normalizeMeta(tab.meta);
  if (meta === null) return;
  if (tabStore.snapshot().activeId !== tabId) {
    tabStore.activate(tabId);
  }
  if (meta.activePaneKey !== pane.paneKey) {
    tabStore.update(tabId, { meta: { ...meta, activePaneKey: pane.paneKey } });
  }
  for (const leaf of listLeaves(meta.tree)) {
    if (leaf.type !== "leaf") continue;
    sessionClient.pane(leaf.paneKey)?.element.classList.toggle(
      "is-active",
      leaf.paneKey === pane.paneKey,
    );
  }
  sessionClient.focusPane(pane);
}

function handlePaneActivity(pane: PaneState): void {
  const tabId = findTabForPane(pane.paneKey);
  if (tabId === null) return;
  const snapshot = tabStore.snapshot();
  if (snapshot.activeId === tabId) return;
  const tab = tabStore.get(tabId);
  if (tab === undefined || tab.badge === "•") return;
  tabStore.update(tabId, { badge: "•", status: "active" });
}

function handlePaneStatus(pane: PaneState): void {
  const tabId = findTabForPane(pane.paneKey);
  if (tabId === null) return;
  const tab = tabStore.get(tabId);
  if (tab === undefined) return;
  const title = tabTitle(tab);
  if (tab.title !== title) tabStore.update(tabId, { title });
}

function handlePaneExit(pane: PaneState, exitCode: number | null): void {
  const tabId = findTabForPane(pane.paneKey);
  if (tabId === null) return;
  const tab = tabStore.get(tabId);
  if (tab === undefined) return;
  const snapshot = tabStore.snapshot();
  const status = exitCode === null || exitCode === 0 ? "idle" : "error";
  tabStore.update(tabId, {
    status,
    badge: snapshot.activeId === tabId || status === "idle" ? null : "!",
    title: tabTitle(tab),
  });
}

function handleCommandExit(pane: PaneState, exitCode: number | undefined): void {
  const tabId = findTabForPane(pane.paneKey);
  if (tabId === null) return;
  if (exitCode === undefined || exitCode !== 0) {
    tabStore.update(tabId, { status: "error" });
  } else {
    const tab = tabStore.get(tabId);
    if (tab?.status === "error") tabStore.update(tabId, { status: "idle" });
  }
}

function requestPaneGeometry(pane: PaneState): void {
  focusPane(pane);
  openSettings("terminal");
  void sessionsPanel.renderTerminal();
}

function reattachPane(pane: PaneState): void {
  if (pane.exited || pane.sessionId === null) {
    void restartPane(pane);
    return;
  }
  void sessionClient.attachSession(pane, pane.sessionId).then(() => syncLeafSession(pane));
}

async function restartPane(pane: PaneState): Promise<void> {
  sessionClient.releaseSession(pane);
  pane.exited = false;
  pane.awaitingStart = true;
  pane.reattach.hidden = true;
  pane.reattach.textContent = "Reattach";
  pane.terminal.reset();
  const tabId = findTabForPane(pane.paneKey);
  if (tabId !== null) {
    const tab = tabStore.get(tabId);
    const meta = tab === undefined ? null : normalizeMeta(tab.meta);
    if (meta !== null) {
      tabStore.update(tabId, {
        meta: {
          tree: updateLeafSession(meta.tree, pane.paneKey, null),
          activePaneKey: meta.activePaneKey,
        },
      });
    }
  }
  await sessionClient.startSession(pane);
  syncLeafSession(pane);
}

/* Session reconciliation ------------------------------------------------ */

let reconcileToken = 0;

async function refreshSessions(): Promise<void> {
  try {
    settingsState.connections = parseSessions(await api("/api/sessions"));
  } catch (error) {
    if ((error as { status?: number }).status !== 401) {
      notify("error", `Sessions could not be loaded: ${errorMessage(error)}`);
    }
  }
}

async function openDetachedSession(sessionId: string): Promise<void> {
  const existing = sessionClient.findBySessionId(sessionId);
  if (existing !== undefined) {
    if (findTabForPane(existing.paneKey) !== null) {
      focusPane(existing);
      closeSettings();
      return;
    }
    // A zombie pane from a tab that was already closed cannot be focused;
    // drop it and attach the session into a fresh tab instead.
    sessionClient.disposePane(existing);
  }
  const paneKey = paneKeyGenerator();
  const pane = sessionClient.createPane(paneKey, {
    kind: "local",
    name: "Restoring session…",
  });
  pane.sessionId = sessionId;
  const opened = tabStore.open({
    kind: "terminal",
    title: "Session",
    meta: { tree: createLeaf(paneKey, sessionId), activePaneKey: paneKey },
  });
  if (!opened.ok) {
    sessionClient.disposePane(pane);
    notify("error", `The tab limit (${opened.maxTabs}) was reached; close a tab first.`);
    return;
  }
  renderWorkspace();
  activateTabPanes(opened.tab.id);
  await sessionClient.attachSession(pane, sessionId);
  syncLeafSession(pane);
  const tab = tabStore.get(opened.tab.id);
  if (tab !== undefined) tabStore.update(opened.tab.id, { title: tabTitle(tab) });
  closeSettings();
}

function focusSession(sessionId: string): boolean {
  const pane = sessionClient.findBySessionId(sessionId);
  if (pane === undefined) return false;
  focusPane(pane);
  return true;
}

async function ensureTabs(): Promise<void> {
  if (tabStore.snapshot().tabs.length === 0) {
    await openSessionTab(LOCAL_TARGET);
  } else {
    renderWorkspace();
  }
}

async function reconcileSessions(): Promise<void> {
  const token = ++reconcileToken;
  let sessions: SessionSummary[] = [];
  try {
    sessions = parseSessions(await api("/api/sessions"));
  } catch (error) {
    if ((error as { status?: number }).status !== 401) {
      notify("error", `Sessions could not be reconciled: ${errorMessage(error)}`);
    }
    return;
  }
  if (token !== reconcileToken || state.stopping) return;
  const live = new Set(sessions.map((session) => session.id));
  for (const tab of tabStore.snapshot().tabs) {
    const meta = normalizeMeta(tab.meta);
    if (meta === null) continue;
    let tree = meta.tree;
    for (const leaf of listLeaves(meta.tree)) {
      if (leaf.type !== "leaf") continue;
      const pane = ensurePaneForLeaf(leaf);
      if (leaf.sessionId !== null) {
        if (live.has(leaf.sessionId)) {
          await sessionClient.attachSession(pane, leaf.sessionId);
        } else {
          sessionClient.releaseSession(pane);
          tree = updateLeafSession(tree, leaf.paneKey, null);
          pane.exited = true;
          pane.awaitingStart = false;
          pane.status.textContent = "session ended";
          pane.reattach.hidden = false;
          pane.reattach.textContent = "Restart shell";
        }
      } else if (pane.awaitingStart && !pane.exited) {
        await sessionClient.startSession(pane);
        syncLeafSession(pane);
      }
    }
    if (tree !== meta.tree) {
      tabStore.update(tab.id, { meta: { tree, activePaneKey: meta.activePaneKey } });
    }
  }
  await ensureTabs();
  renderWorkspace();
}

/* Close prompts --------------------------------------------------------- */

interface RunningSession {
  readonly pane: PaneState;
  readonly sessionId: string;
}

function runningSessions(tree: SplitNode): RunningSession[] {
  const running: RunningSession[] = [];
  for (const leaf of listLeaves(tree)) {
    if (leaf.type !== "leaf" || leaf.sessionId === null) continue;
    const pane = sessionClient.pane(leaf.paneKey);
    if (pane === undefined || pane.exited) continue;
    running.push({ pane, sessionId: leaf.sessionId });
  }
  return running;
}

async function detachCap(): Promise<number | null> {
  try {
    const [sessionsBody, settingsBody] = await Promise.all([
      api("/api/sessions"),
      api("/api/settings"),
    ]);
    const sessions = parseSessions(sessionsBody);
    const maxDetached = parseHostSettings(settingsBody).maxDetachedSessions;
    const detached = sessions.filter((session) => session.state === "detached").length;
    return maxDetached - detached;
  } catch {
    return null;
  }
}

async function canCloseTab(tab: TabRecord<TermTabMeta>): Promise<boolean> {
  const meta = normalizeMeta(tab.meta);
  if (meta === null) return true;
  const running = runningSessions(meta.tree);
  if (running.length === 0) return true;
  const choice = await closeDialog.ask({
    title: `Close “${tab.title}”?`,
    sessionCount: running.length,
  });
  if (choice === "cancel") return false;
  if (choice === "kill") {
    await killSessions(running);
    return true;
  }
  const remaining = await detachSessions(running);
  if (remaining === 0) return true;
  // A partial detach leaves the tab open with the sessions that could not be
  // detached; the successfully detached panes are removed from the split tree.
  const succeeded = running.length - remaining;
  let tree = meta.tree;
  for (const entry of running.slice(0, succeeded)) {
    tree = removeLeaf(tree, entry.pane.paneKey) ?? tree;
    sessionClient.disposePane(entry.pane);
  }
  tabStore.update(tab.id, {
    meta: { tree, activePaneKey: firstPaneKey(tree) || meta.activePaneKey },
  });
  return false;
}

async function requestCloseTab(tabId: string): Promise<void> {
  const closing = tabStore.get(tabId);
  const result = await tabStore.close(tabId);
  if (!result.ok) return;
  disposeTab(tabId, closing);
  if (tabStore.snapshot().tabs.length === 0) {
    await openSessionTab(LOCAL_TARGET);
  }
}

/** Recover a tree from the rendered JSON when the tab record already left. */
function metaFromRenderedTree(tabId: string): TermTabMeta | null {
  const raw = renderedTree.get(tabId);
  if (raw === undefined) return null;
  try {
    const tree = deserializeSplitTree(JSON.parse(raw));
    if (tree === null) return null;
    return { tree, activePaneKey: firstPaneKey(tree) };
  } catch {
    return null;
  }
}

function disposeTab(tabId: string, closedTab?: TabRecord<TermTabMeta>): void {
  const tab = closedTab ?? tabStore.get(tabId);
  const meta = (tab === undefined ? null : normalizeMeta(tab.meta)) ?? metaFromRenderedTree(tabId);
  if (meta !== null) {
    for (const leaf of listLeaves(meta.tree)) {
      if (leaf.type !== "leaf") continue;
      const pane = sessionClient.pane(leaf.paneKey);
      if (pane !== undefined) sessionClient.disposePane(pane);
    }
  }
  panelByTab.get(tabId)?.remove();
  panelByTab.delete(tabId);
  renderedTree.delete(tabId);
}

async function requestClosePane(pane: PaneState): Promise<void> {
  const tabId = findTabForPane(pane.paneKey);
  if (tabId === null) {
    sessionClient.disposePane(pane);
    return;
  }
  const tab = tabStore.get(tabId);
  if (tab === undefined) return;
  const meta = normalizeMeta(tab.meta);
  if (meta === null) return;
  const running = pane.sessionId !== null && !pane.exited
    ? [{ pane, sessionId: pane.sessionId }]
    : [];
  if (running.length > 0) {
    const choice = await closeDialog.ask({ title: `Close “${pane.label.textContent ?? "pane"}”?`, sessionCount: 1 });
    if (choice === "cancel") return;
    if (choice === "kill") {
      await killSessions(running);
    } else {
      const remaining = await detachSessions(running);
      if (remaining > 0) return;
    }
  }
  const tree = removeLeaf(meta.tree, pane.paneKey);
  if (tree === null) {
    const closing = tabStore.get(tabId);
    await tabStore.close(tabId, { force: true });
    disposeTab(tabId, closing);
    if (tabStore.snapshot().tabs.length === 0) await openSessionTab(LOCAL_TARGET);
    return;
  }
  tabStore.update(tabId, {
    meta: {
      tree,
      activePaneKey: firstPaneKey(tree) || meta.activePaneKey,
    },
  });
  sessionClient.disposePane(pane);
  renderWorkspace();
  activateTabPanes(tabId);
}

async function killSessions(running: readonly RunningSession[]): Promise<void> {
  for (const entry of running) {
    try {
      await sessionClient.killSession(entry.sessionId);
    } catch (error) {
      notify("error", `A session could not be killed: ${errorMessage(error)}`);
    }
  }
}

/**
 * Detach every session, stopping early if the host reports the detached cap.
 * Returns how many sessions were NOT detached; 0 means all succeeded.
 */
async function detachSessions(running: readonly RunningSession[]): Promise<number> {
  const room = await detachCap();
  if (room !== null && room < running.length) {
    notify(
      "error",
      `Cannot detach ${running.length} session(s): would exceed maxDetachedSessions (${
        room < 0 ? 0 : room
      } slot(s) free). Kill an old detached session or raise the limit.`,
    );
    return running.length;
  }
  let index = 0;
  for (; index < running.length; index += 1) {
    try {
      await sessionClient.detachSession(running[index]!.sessionId);
    } catch (error) {
      const code = (error as HttpError).body?.code;
      notify(
        "error",
        terminalErrorMessage(
          typeof code === "string" ? code : null,
          `Detach failed after ${index} session(s): ${errorMessage(error)}`,
        ),
      );
      break;
    }
  }
  return running.length - index;
}

/* Settings drawer ------------------------------------------------------- */

function panelFor(section: SettingsSection): HTMLElement | null {
  return document.getElementById(`settings-panel-${section}`);
}

function populateSettingsControls(): void {
  settingsNav.replaceChildren();
  for (const section of SETTINGS_SECTIONS) {
    const button = element("button", "sure-menu__item sure-settings__tab", section.label);
    button.type = "button";
    button.id = `settings-tab-${section.id}`;
    button.setAttribute("role", "tab");
    button.setAttribute("aria-controls", `settings-panel-${section.id}`);
    button.setAttribute("aria-selected", String(settingsState.section === section.id));
    button.addEventListener("click", () => {
      if (settingsState.section === section.id) return;
      selectSettingsSection(section.id);
    });
    settingsNav.append(button);
  }
  settingsTheme.replaceChildren();
  for (const choice of THEME_CHOICES) {
    const option = element("option", undefined, choice.label);
    option.value = choice.id;
    settingsTheme.append(option);
  }
  settingsTheme.value = state.activeTheme;
  for (const radio of document.querySelectorAll<HTMLInputElement>(
    'input[name="settings-clipboard"]',
  )) {
    radio.checked = radio.value === (clipboard.syncPrimaryToClipboard ? "putty" : "standard");
    radio.addEventListener("change", () => {
      if (radio.checked) setClipboardMode(radio.value === "putty", true);
    });
  }
}

function openSettings(section?: SettingsSection): void {
  settingsFocusBeforeOpen =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  settingsState.open = true;
  settingsOverlay.hidden = false;
  const target = section ?? settingsState.section;
  selectSettingsSection(target);
}

function closeSettings(): void {
  settingsState.open = false;
  settingsOverlay.hidden = true;
  const focus = settingsFocusBeforeOpen;
  settingsFocusBeforeOpen = null;
  if (focus !== null && document.contains(focus)) focus.focus();
}

function selectSettingsSection(section: SettingsSection): void {
  settingsState.section = section;
  for (const entry of SETTINGS_SECTIONS) {
    const panel = panelFor(entry.id);
    if (panel !== null) panel.hidden = entry.id !== section;
    const tab = document.getElementById(`settings-tab-${entry.id}`);
    if (tab !== null) tab.setAttribute("aria-selected", String(entry.id === section));
  }
  void loadSettingsSection(section);
}

function loadSettingsSection(section: SettingsSection): Promise<void> {
  if (section === "scriptlets") {
    return Promise.all([
      settingsUi.refreshApprovals(),
      settingsUi.refreshScriptlets(),
    ]).then(() => undefined);
  }
  if (section === "hosts") {
    return Promise.all([
      connectionManager.refreshHosts(),
      connectionManager.refreshGroups(),
      refreshSessions().then(() => connectionManager.refreshConnections()),
    ]).then(() => undefined);
  }
  if (section === "sessions") return sessionsPanel.refresh();
  if (section === "terminal") {
    renderTerminalSettings();
    return sessionsPanel.renderTerminal();
  }
  if (section === "keys") return settingsUi.refreshKeys();
  if (section === "updates") return updatePanel.loadCheck();
  return Promise.resolve();
}

/* CRUD forms ------------------------------------------------------------ */

function formFieldsFor(kind: ResourceKind): FieldSpec[] {
  const generated: readonly FieldSpec[] =
    kind === "host"
      ? HOST_FIELDS
      : kind === "group"
        ? GROUP_FIELDS
        : kind === "key"
          ? KEY_FIELDS
          : SCRIPTLET_FIELDS;
  return RESOURCE_FIELDS[kind].map((field) => {
    const base = generated.find((candidate) => candidate.name === field.name);
    return {
      name: field.name,
      label: field.label,
      help: field.help ?? base?.help ?? "",
      control: field.control,
      inputType: field.inputType ?? base?.inputType ?? "text",
      type: base?.type ?? "text",
      options: field.options === undefined ? base?.options : [...field.options],
      required: field.required,
      readOnly: false,
      secret: false,
      json: false,
      validation: base?.validation ?? { regex: null, minLength: null, maxLength: null },
      hints: {
        ...(base?.hints ?? {}),
        help: field.help ?? base?.hints?.help ?? "",
        error: {
          ...(base?.hints?.error ?? {}),
          required: `${field.label} is required`,
        },
      },
      sanitize: base?.sanitize ?? ["trim"],
      source: base?.source ?? null,
    };
  });
}

function formTitle(kind: ResourceKind): string {
  if (kind === "host") return "Add host";
  if (kind === "group") return "Add group";
  if (kind === "key") return "Set key";
  return "Add scriptlet";
}

function renderResourceForm(): void {
  formModalBody.replaceChildren();
  if (formState === null) return;
  const spec: FormSpec = {
    id: `${formState.kind}-form`,
    title: formState.title,
    fields: formFieldsFor(formState.kind),
  };
  if (formState.formError !== null) {
    formModalBody.append(element("p", "sure-form__error", formState.formError));
  }
  const render =
    formState.kind === "host"
      ? renderHostForm
      : formState.kind === "group"
        ? renderGroupForm
        : formState.kind === "key"
          ? renderKeyForm
          : renderScriptletForm;
  const form = render(spec, {
    values: formState.values,
    errors: formState.errors,
    busy: formState.busy,
    submitLabel: "Save",
    validate: false,
    onChange: (name, value) => {
      if (formState !== null) formState.values[name] = value;
    },
    onSubmit: () => {
      void submitResourceForm();
    },
    onCancel: closeResourceForm,
  });
  decorateResourceForm(form);
  formModalBody.append(form);
}

function decorateResourceForm(form: HTMLElement): void {
  if (formState?.kind !== "key") return;
  const value = form.querySelector<HTMLTextAreaElement>('textarea[name="value"]');
  value?.classList.add("sure-form__secret-input");
}

function openResourceForm(
  kind: ResourceKind,
  initial: Readonly<Record<string, string>> = {},
  title?: string,
): void {
  if (kind === "key" && !settingsState.vaultUnlocked) {
    notify("error", "Unlock the vault before setting a key.");
    return;
  }
  formState = {
    kind,
    title: title ?? formTitle(kind),
    values: { ...emptyValues(kind), ...initial },
    errors: {},
    formError: null,
    busy: false,
  };
  renderResourceForm();
  if (typeof formModal.showModal === "function") {
    try {
      formModal.showModal();
    } catch {
      formModal.setAttribute("open", "");
    }
  } else {
    formModal.setAttribute("open", "");
  }
  queueMicrotask(() => {
    formModal.querySelector<HTMLElement>("input, select, textarea")?.focus();
  });
}

function closeResourceForm(): void {
  formState = null;
  formModalBody.replaceChildren();
  if (typeof formModal.close === "function" && formModal.open) formModal.close();
  else formModal.removeAttribute("open");
}

async function submitResourceForm(): Promise<void> {
  if (formState === null || formState.busy) return;
  const kind = formState.kind;
  const errors = validateResource(kind, formState.values);
  if (kind === "key" && !settingsState.vaultUnlocked) {
    formState.formError = "Unlock the vault before setting a key.";
  }
  if (Object.keys(errors).length > 0 || formState.formError !== null) {
    formState.errors = errors;
    renderResourceForm();
    return;
  }
  formState.busy = true;
  formState.formError = null;
  renderResourceForm();
  const values = { ...formState.values };
  try {
    if (kind === "key") {
      await api(`/api/keys/${encodeURIComponent(values.name.trim())}`, {
        method: "PUT",
        body: { value: values.value },
      });
    } else {
      const endpoint =
        kind === "host" ? "/api/hosts" : kind === "group" ? "/api/groups" : "/api/scriptlets";
      await api(endpoint, { method: "POST", body: createPayload(kind, values) });
    }
    const message =
      kind === "host"
        ? "Host added."
        : kind === "group"
          ? "Group added."
          : kind === "key"
            ? "Key stored; its value will not be shown again."
            : "Scriptlet added.";
    closeResourceForm();
    notify("success", message);
    if (kind === "host") {
      await Promise.all([connectionManager.refreshHosts(), connectionManager.refreshGroups()]);
    } else if (kind === "group") await connectionManager.refreshGroups();
    else if (kind === "key") await settingsUi.refreshKeys();
    else await Promise.all([settingsUi.refreshScriptlets(), settingsUi.refreshApprovals()]);
  } catch (error) {
    if (formState === null) return;
    const failure = error as HttpError;
    const mapped = serverErrors(kind, failure.body);
    formState.busy = false;
    formState.errors = mapped.fields;
    formState.formError =
      mapped.form ?? (Object.keys(mapped.fields).length === 0 ? errorMessage(error) : null);
    renderResourceForm();
  }
}

/* Relay ----------------------------------------------------------------- */

function queueWrite(paneId: number, seq: number, b64: string, retried = false): void {
  const queue = state.pendingWrites.get(paneId) ?? [];
  queue.push({ seq, b64, retried });
  if (queue.length > 32) queue.splice(0, queue.length - 32);
  state.pendingWrites.set(paneId, queue);
}

function handleStale(message: Record<string, unknown>): void {
  const paneId = readInteger(message, "pane");
  const expected = readInteger(message, "expected");
  const got = readInteger(message, "got");
  const pane = paneId === null ? undefined : sessionClient.findByRelayId(paneId);
  if (pane === undefined || expected === null) {
    notify("error", "The host rejected input with a stale sequence and no pane context.");
    return;
  }
  if (expected < 1) {
    notify("error", "The host sent an invalid stale-sequence expectation.");
    return;
  }
  state.sequencer.resync(paneId as number, expected);
  const queue = state.pendingWrites.get(paneId as number) ?? [];
  const failed = got === null ? undefined : queue.find((entry) => entry.seq === got);
  if (failed === undefined) {
    notify("error", "Input was rejected by the host (stale sequence) and was not delivered.");
    return;
  }
  if (failed.retried) {
    notify("error", "Input was rejected twice by the host and was not delivered.");
    return;
  }
  if (state.socket === null || state.socket.readyState !== WebSocket.OPEN) {
    notify("error", "Input was rejected by the host and the relay is not connected.");
    return;
  }
  const seq = state.sequencer.next(paneId as number);
  queueWrite(paneId as number, seq, failed.b64, true);
  try {
    state.socket.send(JSON.stringify({ type: "write", pane: paneId, seq, b64: failed.b64 }));
  } catch {
    notify("error", "The stale input could not be resent; the relay is not connected.");
    return;
  }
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
    setStatus("E_BUFFER_LIMIT (507): scrollback full; clear it to resume appends.", "error");
    notify(
      "error",
      "E_BUFFER_LIMIT (507): the scrollback is full. Clear the buffer to resume.",
      "toast",
    );
    if (paneId !== null) {
      const pane = sessionClient.findByRelayId(paneId);
      if (pane !== undefined) pane.status.textContent = "scrollback full";
    }
    return;
  }
  const detail = readString(message, "message") ?? "relay error";
  setStatus(`${code}: ${detail}`, "error");
  notify("error", `${code}: ${detail}`);
}

function handleServerMessage(message: Record<string, unknown>): void {
  const type = readString(message, "type");
  if (type === "status") {
    const socketId = readString(message, "socket");
    if (socketId !== null) {
      void onSocketReady(socketId);
      return;
    }
  }
  if (type === "error") {
    handleError(message);
    return;
  }
  sessionClient.handleServerMessage(message);
}

async function onSocketReady(socketId: string): Promise<void> {
  state.socketId = socketId;
  state.reconnectAttempt = 0;
  state.sequencer.resetAll();
  state.pendingWrites.clear();
  setLinkStatus("open");
  await reconcileSessions();
  const active = tabStore.snapshot().activeId;
  if (active !== null) activateTabPanes(active);
  if (settingsState.open && settingsState.section === "hosts") {
    void connectionManager.refreshConnections();
  }
}

function handleBinary(bytes: Uint8Array): void {
  sessionClient.handleBinary(bytes);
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

function scheduleReconnect(): void {
  clearReconnectTimer();
  const delay =
    RECONNECT_DELAYS[Math.min(state.reconnectAttempt, RECONNECT_DELAYS.length - 1)] ??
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
          authUi.showLogin(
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
    url = relayWebSocketUrl(state.config.relayUrl, window.location, state.config.uiUrl);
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
    sessionClient.resetForReconnect();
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
  setExportMenu(false);
  clearReconnectTimer();
  if (approvalRefreshTimer !== null) {
    clearInterval(approvalRefreshTimer);
    approvalRefreshTimer = null;
  }
  if (settingsState.open) closeSettings();
  if (formState !== null) closeResourceForm();
  settingsUi.stop();
  clipboardUi.closeDialogs();
  updatePanel.closeConfirmation();
  closeDialog.close();
  if (tabSheet.open) tabSheet.close();
  recentOsc.clear();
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
  sessionClient.disposeAll();
  sessionClient.reset();
  for (const panel of panelByTab.values()) panel.remove();
  panelByTab.clear();
  renderedTree.clear();
  state.sequencer.resetAll();
  state.pendingWrites.clear();
  state.reconnectAttempt = 0;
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
      authUi.showLogin(adminConfiguredFrom(error) === false ? missingAdminMessage() : "Sign in to continue.");
      return;
    }
    authUi.showLogin(`The host configuration could not be loaded: ${errorMessage(error)}`);
    return;
  }
  state.config = config;
  state.stopping = false;
  setClipboardMode(storageGet(CLIPBOARD_MODE_STORAGE_KEY) === "putty", false);
  const stored = storageGet(THEME_STORAGE_KEY);
  const choiceId = stored !== null && isThemeName(stored) ? stored : DEFAULT_THEME;
  const choice = themeChoice(choiceId) ?? themeChoice(DEFAULT_THEME);
  const storedPhosphor = storageGet(TERMINAL_PHOSPHOR_KEY);
  const storedScanlines = storageGet(TERMINAL_SCANLINES_KEY);
  await loadTheme(choiceId, false);
  terminalSettings = {
    phosphor: isPhosphor(storedPhosphor) ? storedPhosphor : (choice?.phosphor ?? "theme"),
    scanlines:
      storedScanlines === null ? (choice?.scanlines ?? true) : storedScanlines === "true",
  };
  applyTerminalAppearance();
  makeToolbar();
  setClipboardMode(clipboard.syncPrimaryToClipboard, false);
  authUi.showConsole();
  await ensureTabs();
  activateTabPanes(tabStore.snapshot().activeId ?? "");
  setStatus(`sure-agent-term ${config.version} · core ABI ${config.coreAbi}`, "info");
  connect();
  void settingsUi.refreshApprovals();
  if (approvalRefreshTimer === null) {
    approvalRefreshTimer = setInterval(() => {
      if (!state.stopping) void settingsUi.refreshApprovals();
    }, 20000);
  }
}

/* Buffer, print and export ---------------------------------------------- */

function paneQuery(pane: PaneState): string | null {
  if (pane.sessionId !== null) return `session=${encodeURIComponent(pane.sessionId)}`;
  if (pane.relayPaneId !== null) return `pane=${pane.relayPaneId}`;
  return null;
}

async function clearActivePane(pane: PaneState | null = activePane()): Promise<void> {
  if (pane === null) return;
  const query = pane.relayPaneId !== null ? { pane: pane.relayPaneId } : pane.sessionId !== null ? { sessionId: pane.sessionId } : null;
  if (query === null) {
    pane.terminal.clear();
    return;
  }
  try {
    await api("/api/buffer/clear", { method: "POST", body: query });
  } catch (error) {
    const code = (error as HttpError).body?.code;
    notify(
      "error",
      terminalErrorMessage(
        typeof code === "string" ? code : null,
        `The server buffer could not be cleared: ${errorMessage(error)}`,
      ),
    );
    return;
  }
  pane.terminal.clear();
  setStatus("Scrollback cleared.", "success");
}

function runConsoleKey(pane: PaneState, action: ConsoleKeyAction): void {
  if (action === null) return;
  if (action === "copy-smart") {
    const selection = pane.terminal.getSelection();
    if (selection.length > 0) void clipboardUi.copySelection(pane);
    else sendControlC(pane);
    return;
  }
  if (action === "copy-selection") {
    void clipboardUi.copySelection(pane);
    return;
  }
  if (action === "paste-clipboard") {
    void clipboardUi.readAndPaste(pane);
    return;
  }
  if (action === "copy-whole") {
    void clipboardUi.copyWholeActivePane(pane);
    return;
  }
  if (action === "clear") {
    void clearActivePane(pane);
    return;
  }
  if (action === "export") {
    setExportMenu(!exportMenuOpen);
    return;
  }
  if (action === "print-screen") {
    void printScreen(pane);
    return;
  }
  if (action === "print-buffer") {
    void printBuffer(pane);
    return;
  }
  if (action === "open-approvals") {
    openSettings("scriptlets");
  }
}

function sendControlC(pane: PaneState): void {
  if (pane.relayPaneId === null || state.socket === null || state.socket.readyState !== WebSocket.OPEN) {
    notify("error", "Input was not sent: the relay is disconnected.");
    return;
  }
  const bytes = new Uint8Array([0x03]);
  const seq = state.sequencer.next(pane.relayPaneId);
  const message = encodeClientWrite(pane.relayPaneId, seq, bytes);
  queueWrite(pane.relayPaneId, seq, message.b64);
  try {
    state.socket.send(JSON.stringify(message));
  } catch {
    notify("error", "Input was not sent: the WebSocket write failed.");
  }
}

function printHtml(html: string, label: string): void {
  const frame = document.createElement("iframe");
  frame.className = "sure-print-frame";
  frame.title = `Print ${label}`;
  frame.setAttribute("aria-hidden", "true");
  frame.setAttribute("sandbox", "allow-same-origin allow-modals");
  frame.srcdoc = html;
  frame.addEventListener(
    "load",
    () => {
      const view = frame.contentWindow;
      if (view === null || typeof view.print !== "function") {
        notify("error", `Print ${label} failed: the document frame has no print API.`);
        frame.remove();
        return;
      }
      try {
        view.focus();
        view.print();
        setStatus(`Print ${label} dialog opened.`, "success");
      } catch (error) {
        notify("error", `Print ${label} failed: ${errorMessage(error)}`);
      }
      setTimeout(() => frame.remove(), 60000);
    },
    { once: true },
  );
  document.body.append(frame);
}

async function printScreen(pane: PaneState | null = activePane()): Promise<void> {
  if (pane === null) return;
  const lines = visibleBufferLines(pane.terminal.buffer.active, pane.terminal.rows);
  const html = renderBufferDocument({
    pane: pane.relayPaneId,
    lines,
    total: lines.length,
    truncated: false,
    offset: 0,
    title: "sure-agent-term screen",
  });
  printHtml(html, "screen");
}

async function printBuffer(pane: PaneState | null = activePane()): Promise<void> {
  if (pane === null) return;
  const query = paneQuery(pane);
  if (query === null) {
    notify("error", "Print Buffer needs a live session.");
    return;
  }
  try {
    const response = await fetch(
      `/api/buffer/export?${query}&format=html&limit=${PRINT_DEFAULT_LIMIT}`,
      { credentials: "same-origin" },
    );
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(detail.length > 0 ? detail : `status ${response.status}`);
    }
    const html = await response.text();
    printHtml(html, "buffer");
    if (response.headers.get("x-sure-term-truncated") === "true") {
      setStatus(
        "@truncated_notice: the buffer print is bounded; export to see the retained window.",
        "info",
      );
      notify(
        "info",
        `@truncated_notice: printed ${response.headers.get("x-sure-term-lines") ?? "?"} of ${response.headers.get("x-sure-term-total") ?? "?"} line(s).`,
        "toast",
      );
    }
  } catch (error) {
    notify("error", `Print Buffer failed: ${errorMessage(error)}`);
  }
}

function downloadBlob(filename: string, mime: string, text: string): void {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function exportBuffer(format: ExportFormat): Promise<void> {
  const pane = activePane();
  if (pane === null) return;
  const query = paneQuery(pane);
  if (query === null) {
    notify("error", "Export needs a live session.");
    return;
  }
  try {
    const response = await fetch(
      `/api/buffer/export?${query}&format=${format}&limit=${BUFFER_EXPORT_LIMIT}`,
      { credentials: "same-origin" },
    );
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(detail.length > 0 ? detail : `status ${response.status}`);
    }
    const body = await response.text();
    downloadBlob(exportFilename(pane.relayPaneId, format), exportMime(format), body);
    setStatus(`Exported the live buffer as .${format}.`, "success");
    if (response.headers.get("x-sure-term-truncated") === "true") {
      notify(
        "info",
        `@truncated_notice: exported ${response.headers.get("x-sure-term-lines") ?? "?"} of ${response.headers.get("x-sure-term-total") ?? "?"} line(s).`,
        "toast",
      );
    }
  } catch (error) {
    notify("error", `Export failed: ${errorMessage(error)}`);
  }
}

/* Tab overflow sheet ---------------------------------------------------- */

function renderTabSheet(): void {
  tabSheetBody.replaceChildren();
  const snapshot = tabStore.snapshot();
  const section = (title: string): HTMLElement => element("h3", "sure-form__title", title);
  const row = (label: string, onPick: () => void): HTMLElement => {
    const button = element("button", "sure-menu__choice sure-tabs__sheet-row", label);
    button.type = "button";
    button.addEventListener("click", onPick);
    return button;
  };

  tabSheetBody.append(section("Open tabs"));
  for (const tab of snapshot.tabs) {
    tabSheetBody.append(
      row(`${tab.id === snapshot.activeId ? "●" : "○"} ${tab.title}`, () => {
        activateTab(tab.id);
        requestAnimationFrame(() => activateTabPanes(tab.id));
        tabSheet.close();
      }),
    );
  }
  tabSheetBody.append(section("New"));
  tabSheetBody.append(
    row("＋ New local shell", () => {
      tabSheet.close();
      void openSessionTab(LOCAL_TARGET);
    }),
  );

  if (settingsState.hosts.length > 0) {
    tabSheetBody.append(section("Saved connections"));
    for (const host of settingsState.hosts) {
      tabSheetBody.append(
        row(`${host.name} (${host.kind})`, () => {
          tabSheet.close();
          void connectionManagerConnectHost(host);
        }),
      );
    }
  }

  const detached = settingsState.connections.filter((session) => session.state === "detached");
  if (detached.length > 0) {
    tabSheetBody.append(section("Detached sessions"));
    for (const session of detached) {
      tabSheetBody.append(
        row(`${session.title} — ${session.geometry.cols}×${session.geometry.rows}`, () => {
          tabSheet.close();
          void openDetachedSession(session.id);
        }),
      );
    }
  }
}

async function connectionManagerConnectHost(host: HostSummary): Promise<void> {
  const target: ConnectionTarget =
    host.kind === "ssh" ? { kind: "ssh", hostId: host.id, name: host.name } : { kind: "local", name: host.name };
  await openSessionTab(target);
}

async function openTabSheet(): Promise<void> {
  renderTabSheet();
  if (typeof tabSheet.showModal === "function") {
    try {
      tabSheet.showModal();
    } catch {
      tabSheet.setAttribute("open", "");
    }
  } else {
    tabSheet.setAttribute("open", "");
  }
  try {
    await Promise.all([connectionManager.refreshHosts(), refreshSessions()]);
  } catch {
    // The sheet still lists local tabs if the host list fails.
  }
  renderTabSheet();
}

/* Global shortcuts ------------------------------------------------------ */

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const tag = target.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  return target.closest("[contenteditable='true']") !== null;
}

function dialogsOpen(): boolean {
  if (settingsState.open) return true;
  if (formModal.open || closeDialog.isOpen() || tabSheet.open) return true;
  if (settingsUi.isApprovalOpen() || clipboardUi.isDialogOpen() || updatePanel.isConfirmationOpen()) {
    return true;
  }
  return document.querySelector("dialog[open]") !== null;
}

function splitChromeTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest(".xterm") !== null) return false;
  return (
    target.closest(".sure-pane__header") !== null ||
    target.closest(".sure-split__divider") !== null ||
    target.closest(".sure-tabs__bar") !== null
  );
}

function moveSplitFocus(direction: "left" | "right" | "up" | "down"): void {
  const tab = activeTabRecord();
  if (tab === undefined) return;
  const meta = normalizeMeta(tab.meta);
  if (meta === null) return;
  const next = moveFocus(meta.tree, meta.activePaneKey, direction);
  if (next === meta.activePaneKey) return;
  const pane = sessionClient.pane(next);
  if (pane !== undefined) focusPane(pane);
}

function installGlobalKeys(): void {
  document.addEventListener("keydown", (event) => {
    if (event.ctrlKey || event.metaKey) return;
    if (event.altKey && event.shiftKey) {
      if (isTypingTarget(event.target) || dialogsOpen()) return;
      const key = event.key.toLowerCase();
      if (key === "t") {
        event.preventDefault();
        void openSessionTab(LOCAL_TARGET);
        return;
      }
      if (key === "w") {
        event.preventDefault();
        const pane = activePane() ?? null;
        if (pane !== null) void requestClosePane(pane);
        else {
          const tab = activeTabRecord();
          if (tab !== undefined) void requestCloseTab(tab.id);
        }
        return;
      }
      if (key === "]") {
        event.preventDefault();
        const next = tabStore.activateNext();
        if (next !== null) requestAnimationFrame(() => activateTabPanes(next));
        return;
      }
      if (key === "[") {
        event.preventDefault();
        const prev = tabStore.activatePrev();
        if (prev !== null) requestAnimationFrame(() => activateTabPanes(prev));
        return;
      }
      if (key === "d") {
        event.preventDefault();
        void splitSessionInActiveTab(LOCAL_TARGET, "horizontal");
        return;
      }
      if (key === "e") {
        event.preventDefault();
        void splitSessionInActiveTab(LOCAL_TARGET, "vertical");
        return;
      }
      if (/^[1-9]$/.test(key)) {
        event.preventDefault();
        const index = Number(key);
        if (tabStore.activateByIndex(index)) {
          const active = tabStore.snapshot().activeId;
          if (active !== null) requestAnimationFrame(() => activateTabPanes(active));
        }
        return;
      }
      return;
    }
    if (event.altKey && !event.shiftKey && /^(ArrowLeft|ArrowRight|ArrowUp|ArrowDown)$/.test(event.key)) {
      if (!splitChromeTarget(event.target)) return;
      event.preventDefault();
      const direction =
        event.key === "ArrowLeft"
          ? "left"
          : event.key === "ArrowRight"
            ? "right"
            : event.key === "ArrowUp"
              ? "up"
              : "down";
      moveSplitFocus(direction);
      return;
    }
    if (event.key === "Escape") {
      if (clipboardUi.isDialogOpen() || formModal.open || settingsUi.isApprovalOpen() || updatePanel.isConfirmationOpen()) {
        return;
      }
      if (exportMenuOpen) setExportMenu(false);
      if (settingsState.open) closeSettings();
    }
  });
}

/* Boot ------------------------------------------------------------------ */

function boot(): void {
  populateSettingsControls();
  settingsClose.addEventListener("click", closeSettings);
  settingsOverlay.addEventListener("click", (event) => {
    if (event.target === settingsOverlay) closeSettings();
  });
  settingsTheme.addEventListener("change", () => {
    void loadTheme(settingsTheme.value);
  });
  settingsUi.bind();
  sessionsPanel.bind();
  hostAdd.addEventListener("click", () => openResourceForm("host"));
  byId<HTMLInputElement>("hosts-filter").addEventListener("input", () => connectionManager.renderHosts());
  connectionsRefresh.addEventListener("click", () => {
    void connectionManager.refreshConnections();
  });
  connectionNewLocal.addEventListener("click", () => {
    void connectionManager.connectLocal();
  });
  groupAdd.addEventListener("click", () => openResourceForm("group"));
  byId<HTMLButtonElement>("update-check").addEventListener("click", () => {
    void updatePanel.loadCheck();
  });
  byId<HTMLButtonElement>("update-download").addEventListener("click", () => {
    void updatePanel.runAction("download");
  });
  byId<HTMLButtonElement>("update-apply").addEventListener("click", () =>
    updatePanel.showConfirmation(),
  );
  byId<HTMLButtonElement>("update-confirm-cancel").addEventListener("click", () =>
    updatePanel.closeConfirmation(),
  );
  byId<HTMLButtonElement>("update-confirm-apply").addEventListener("click", () => {
    updatePanel.closeConfirmation();
    void updatePanel.runAction("apply");
  });
  formModal.addEventListener("close", () => {
    formState = null;
    formModalBody.replaceChildren();
  });
  byId<HTMLDialogElement>("update-confirm").addEventListener("cancel", (event) => {
    event.preventDefault();
    updatePanel.closeConfirmation();
  });
  authUi.bind();
  clipboardUi.bind();
  tabAdd.addEventListener("click", () => {
    void openSessionTab(LOCAL_TARGET);
  });
  tabOverflow.addEventListener("click", () => {
    void openTabSheet();
  });
  tabSheetClose.addEventListener("click", () => tabSheet.close());
  tabSheet.addEventListener("cancel", () => tabSheet.close());
  document.addEventListener("click", (event) => {
    if (!exportMenuOpen) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest("#export-menu") !== null) return;
    if (target.closest('[data-action="export"]') !== null) return;
    setExportMenu(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (
      clipboardUi.isDialogOpen() ||
      formModal.open ||
      settingsUi.isApprovalOpen() ||
      updatePanel.isConfirmationOpen()
    ) {
      return;
    }
    if (exportMenuOpen) setExportMenu(false);
    if (settingsState.open) closeSettings();
  });
  installGlobalKeys();
  tabStore.subscribe(() => renderWorkspace());
  const resizeObserver = new ResizeObserver(() => {
    if (consoleView.hidden) return;
    for (const pane of sessionClient.panes()) {
      if (pane.geometry === null || (pane.geometry.mode !== "fixed" && pane.geometry.resizable)) {
        sessionClient.fitPane(pane);
        sessionClient.sendResize(pane, false);
      }
    }
  });
  resizeObserver.observe(viewport);
  window.addEventListener("pagehide", () => {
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
  window.addEventListener("beforeunload", (event) => {
    if (!tabStore.snapshot().hasDirty) return;
    event.preventDefault();
    event.returnValue = "";
  });
  void (async () => {
    try {
      await api("/api/auth/session");
    } catch (error) {
      if ((error as HttpError).status === 401) {
        authUi.showLogin(
          adminConfiguredFrom(error) === false ? missingAdminMessage() : undefined,
        );
        return;
      }
      authUi.showLogin(`The host could not be reached: ${errorMessage(error)}`);
      return;
    }
    await loadConsole();
  })();
}

boot();
