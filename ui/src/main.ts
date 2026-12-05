// SPDX-License-Identifier: MIT
// M3a/M3b browser shell: login, authenticated config, one binary WebSocket
// relay connection, 1/2/4 local xterm panes, the live buffer, dual-buffer
// clipboard, print/export, the settings/CRUD drawer, scriptlet approvals and
// the updater panel. The shell owns no PTY: the host spawns processes and this
// module decodes relay frames and forwards input/resize messages.

import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";

import { SureAgentAddon, type AgentOscEvent } from "./sure-agent-addon";
import { byId, cssVar, element, readInteger, readString, storageGet, storageSet } from "./dom";
import { createAuthUi } from "./auth-ui";
import { createClipboardUi } from "./clipboard-ui";
import { createSettingsUi } from "./settings-ui";
import { createConnectionManager } from "./connection-manager";
import { createUpdatePanel } from "./update-panel";
import {
  adminConfiguredFrom,
  api,
  errorMessage,
  missingAdminMessage,
  type HttpError,
} from "./http";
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
  consoleKeyAction,
  decodeOsc52Payload,
  middlePasteText,
} from "./clipboard";
import {
  PRINT_DEFAULT_LIMIT,
  PRINT_MAX_LIMIT,
  clampPrintLimit,
  renderBufferDocument,
  visibleBufferLines,
} from "./print";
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
  connectionErrorMessage,
  type ApprovalSummary,
  type ConnectionTarget,
  type GroupSummary,
  type HostSummary,
  type KeySummary,
  type PaneSummary,
  type ScriptletSummary,
  type SettingsSection,
  type UpdateView,
} from "./settings";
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
import "./app.css";

type PhosphorMode = "theme" | "amber" | "green" | "white";

interface ThemeChoice {
  readonly id: string;
  readonly label: string;
  readonly base: string;
  readonly phosphor: PhosphorMode;
  readonly scanlines: boolean;
}

/**
 * Terminal-first themes sit at the top of the selector. They reuse the
 * positronic base stylesheet and drive the CRT console's phosphor/scanline
 * attributes, so the xterm surface and the console chrome share one palette.
 */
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
const BUFFER_EXPORT_LIMIT = clampPrintLimit(PRINT_MAX_LIMIT);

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

export interface PaneState {
  readonly terminal: Terminal;
  readonly fit: FitAddon;
  readonly addon: SureAgentAddon;
  readonly element: HTMLElement;
  readonly label: HTMLElement;
  readonly status: HTMLElement;
  readonly mouse: HTMLElement;
  target: ConnectionTarget;
  id: number | null;
  exited: boolean;
  disposed: boolean;
  allocating: boolean;
  mouseReporting: boolean;
  mouseHintShown: boolean;
  lastCols: number;
  lastRows: number;
  sentCols: number;
  sentRows: number;
}

export interface ShellState {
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
  connections: PaneSummary[];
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
const paneGrid = byId<HTMLElement>("pane-grid");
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

const settingsUi = createSettingsUi({
  state,
  settings: settingsState,
  openScriptletForm: () => openResourceForm("scriptlet"),
  openKeyForm: () => openResourceForm("key"),
});

const connectionManager = createConnectionManager({
  state,
  settings: settingsState,
  paneGrid,
  closeSettings,
  selectSettingsSection,
  openResourceForm: (kind, initial, title) => openResourceForm(kind, initial, title),
  refreshKeys: settingsUi.refreshKeys,
  createPane,
  disposePane,
  allocatePane,
  renderLayout,
  fitAll,
  focusPane,
});

const updatePanel = createUpdatePanel(settingsState);
const clipboardUi = createClipboardUi({ state, clipboard });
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

const formModalBody = byId<HTMLElement>("form-modal-body");

let recentOsc = new Map<string, number>();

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
  refreshTerminalThemes();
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
  refreshTerminalThemes();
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

function applyTerminalTheme(pane: PaneState): void {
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

  const runs: Record<string, () => void> = {
    "copy-whole": () => {
      void clipboardUi.copyWholeActivePane();
    },
    clear: () => {
      void clearActivePane();
    },
    export: () => {
      setExportMenu(!exportMenuOpen);
    },
    "print-screen": () => {
      void printScreen();
    },
    "print-buffer": () => {
      void printBuffer();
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

/* M3b-2 settings, CRUD, approvals and updater ---------------------------- */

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
    button.addEventListener("click", () => selectSettingsSection(section.id));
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
      connectionManager.refreshConnections(),
    ]).then(() => undefined);
  }
  if (section === "terminal") {
    renderTerminalSettings();
    return Promise.resolve();
  }
  if (section === "keys") return settingsUi.refreshKeys();
  if (section === "updates") return updatePanel.loadCheck();
  return Promise.resolve();
}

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
    formModalBody.append(
      element("p", "sure-form__error", formState.formError),
    );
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

/**
 * The sure-factor template applies `value` as an HTML attribute. That is
 * ignored by textarea, clobbers a select before its options exist, and puts a
 * secret into outerHTML. Re-apply the live form state after the control tree
 * exists and keep secrets out of attributes.
 */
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
      mapped.form ??
      (Object.keys(mapped.fields).length === 0 ? errorMessage(error) : null);
    renderResourceForm();
  }
}

function paneStatusText(pane: PaneState): string {
  if (pane.id === null) return "waiting for relay";
  if (pane.exited) return "exited";
  return "running";
}

const LOCAL_TARGET: ConnectionTarget = { kind: "local", name: "Local shell" };

function createPane(target: ConnectionTarget = { ...LOCAL_TARGET }): PaneState {
  const shell = element("section", "sure-pane");
  shell.setAttribute("aria-label", "Terminal pane");

  const header = element("div", "sure-pane__header");
  const label = element("span", "sure-pane__label", "Pane");
  const status = element("span", "sure-pane__status", "waiting for relay");
  const mouse = element("span", "sure-pane__mouse", "mouse");
  mouse.hidden = true;
  mouse.title = "The application is capturing mouse events; hold Shift and drag to select text.";
  header.append(label, status, mouse);

  const host = element("div", "sure-pane__terminal");
  shell.append(header, host);
  paneGrid.append(shell);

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
    mouse,
    target: { ...target },
    id: null,
    exited: false,
    disposed: false,
    allocating: false,
    mouseReporting: false,
    mouseHintShown: false,
    lastCols: 0,
    lastRows: 0,
    sentCols: 0,
    sentRows: 0,
  };

  terminal.open(host);
  applyTerminalTheme(pane);
  fitPane(pane);
  terminal.onData((data) => sendInput(pane, data));
  terminal.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") return true;
    const action = consoleKeyAction(event);
    if (action === null) return true;
    event.preventDefault();
    event.stopPropagation();
    void runConsoleKey(pane, action);
    return false;
  });
  terminal.onSelectionChange(() => {
    const text = terminal.getSelection();
    if (text.length === 0) return;
    clipboard.select(text);
    if (clipboard.syncPrimaryToClipboard) {
      void clipboardUi.writeClipboard(text, true);
    }
  });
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
    void clipboardUi.pasteText(pane, clipboard.primary, "PRIMARY");
  };
  const startMiddlePasteTimer = (): void => {
    if (!middlePastePending) return;
    clearMiddlePasteTimer();
    // The fallback starts after mouseup, not on mousedown: a slow middle click
    // must not outrun the native paste and write twice.
    middlePasteTimer = setTimeout(fallbackMiddlePaste, 250);
  };
  host.addEventListener(
    "mousedown",
    (event) => {
      if (event.button !== 1) return;
      if (pane.mouseReporting && !event.shiftKey) {
        // The application owns mouse events; let xterm forward this one.
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      middlePastePending = true;
      clearMiddlePasteTimer();
      focusPane(pane);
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
      void clipboardUi.pasteText(pane, middlePasteText(native, clipboard.primary), "PRIMARY");
    },
    true,
  );
  host.addEventListener("auxclick", (event) => {
    if (event.button === 1) {
      event.preventDefault();
      startMiddlePasteTimer();
    }
  });
  // xterm 6 treats Shift+drag as a local selection even when the application
  // has enabled mouse reporting; the shell does not preventDefault that path.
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
    const ssh = pane.target.kind === "ssh";
    pane.label.textContent = ssh ? pane.target.name : `Pane ${index + 1}`;
    pane.label.title = ssh
      ? `SSH connection "${pane.target.name}" in pane ${index + 1}`
      : `Local shell in pane ${index + 1}`;
    pane.status.textContent = paneStatusText(pane);
    pane.mouse.hidden = !pane.mouseReporting;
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
  if (
    state.stopping ||
    pane.disposed ||
    pane.allocating ||
    state.socketId === null ||
    pane.id !== null
  ) {
    return;
  }
  pane.allocating = true;
  const socketId = state.socketId;
  const { cols, rows } = fitPane(pane);
  pane.status.textContent = "allocating";
  try {
    const created = await api("/api/panes", {
      method: "POST",
      body: {
        kind: pane.target.kind,
        ...(pane.target.hostId === undefined ? {} : { hostId: pane.target.hostId }),
        cols,
        rows,
        socketId,
      },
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
    const code = (error as HttpError).body?.code;
    notify(
      "error",
      connectionErrorMessage(
        typeof code === "string" ? code : null,
        `${pane.target.name}: ${errorMessage(error)}`,
      ),
    );
  } finally {
    pane.allocating = false;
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
  if (expected < 1) {
    notify("error", "The host sent an invalid stale-sequence expectation.");
    return;
  }
  state.sequencer.resync(pane.id as number, expected);
  const queue = state.pendingWrites.get(pane.id as number) ?? [];
  const failed =
    got === null ? undefined : queue.find((entry) => entry.seq === got);
  if (failed === undefined) {
    // Never replay an older already-executed keystroke just because the exact
    // sequence is not in the queue.
    notify("error", "Input was rejected by the host (stale sequence) and was not delivered.");
    return;
  }
  if (failed.retried) {
    notify("error", "Input was rejected twice by the host and was not delivered.");
    return;
  }
  if (state.socket === null || state.socket.readyState !== WebSocket.OPEN || pane.id === null) {
    notify("error", "Input was rejected by the host and the relay is not connected.");
    return;
  }
  const seq = state.sequencer.next(pane.id);
  queueWrite(pane.id, seq, failed.b64, true);
  try {
    state.socket.send(JSON.stringify({ type: "write", pane: pane.id, seq, b64: failed.b64 }));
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
    const pane =
      paneId === null ? undefined : state.panes.find((candidate) => candidate.id === paneId);
    if (pane !== undefined) pane.status.textContent = "scrollback full";
    setStatus("E_BUFFER_LIMIT (507): scrollback full; clear it to resume appends.", "error");
    notify(
      "error",
      "E_BUFFER_LIMIT (507): the scrollback is full. Clear the buffer to resume.",
      "toast",
    );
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
      notify("success", "Command finished successfully (exit 0).", "toast", 4000);
    } else {
      setStatus(`Command finished with exit ${exitCode}`, "error");
      notify(
        "error",
        `Pane ${pane.id ?? "local"} exited command with status ${exitCode}. Brain recall placeholder: no brain adapter is configured in M3b-1.`,
        "sidePanel",
      );
    }
    return;
  }
  if (kind === "52:c" || kind === "52:p") {
    const text = decodeOsc52Payload(payload);
    if (text === null) {
      setStatus("E_OSC_INVALID: OSC 52 payload was not valid base64; clipboard unchanged.", "error");
      notify("error", "E_OSC_INVALID: the OSC 52 payload was malformed; the previous clipboard value was kept.", "toast");
      return;
    }
    const target = clipboard.writeOsc(kind, text);
    // A remote application asked for the system clipboard, not just the
    // in-memory mirror. The write is quiet: a denied permission must not turn
    // a working terminal action into an error toast.
    if (kind === "52:c") void clipboardUi.writeClipboard(text, true);
    setStatus(`OSC 52 updated ${target.toUpperCase()} (${text.length} characters).`, "info");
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
    if (paneState === "fence" && pane !== undefined) {
      const expected = readInteger(message, "expected");
      if (expected !== null && pane.id !== null) {
        state.sequencer.resync(pane.id, expected);
        state.pendingWrites.delete(pane.id);
      }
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
      if (kind === "52:c" || kind === "52:p") {
        // The WS envelope already carries OSC 52 as base64, exactly like the
        // addon path. Decoding here made handleOscEvent decode it a second
        // time, corrupting base64-looking text and breaking deduplication.
        payload = b64;
      } else {
        try {
          payload = new TextDecoder().decode(base64ToBytes(b64));
        } catch {
          payload = "";
        }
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
  if (settingsState.open && settingsState.section === "hosts") {
    void connectionManager.refreshConnections();
  }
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
    pane.addon.resetMouseMode();
    pane.mouseReporting = false;
    pane.mouse.hidden = true;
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
  await syncPanes(1, false);
  setStatus(`sure-agent-term ${config.version} · core ABI ${config.coreAbi}`, "info");
  connect();
  void settingsUi.refreshApprovals();
  if (approvalRefreshTimer === null) {
    approvalRefreshTimer = setInterval(() => {
      if (!state.stopping) void settingsUi.refreshApprovals();
    }, 20000);
  }
}

async function clearActivePane(pane: PaneState | null = state.active): Promise<void> {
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

function runConsoleKey(pane: PaneState, action: ReturnType<typeof consoleKeyAction>): void {
  if (action === null) return;
  if (action === "copy-smart") {
    const selection = pane.terminal.getSelection();
    if (selection.length > 0) void clipboardUi.copySelection(pane);
    else sendInput(pane, "\x03");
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
  }
  if (action === "open-approvals") {
    openSettings("scriptlets");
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

async function printScreen(pane: PaneState | null = state.active): Promise<void> {
  if (pane === null) return;
  const lines = visibleBufferLines(pane.terminal.buffer.active, pane.terminal.rows);
  const html = renderBufferDocument({
    pane: pane.id,
    lines,
    total: lines.length,
    truncated: false,
    offset: 0,
    title: "sure-agent-term screen",
  });
  printHtml(html, "screen");
}

async function printBuffer(pane: PaneState | null = state.active): Promise<void> {
  if (pane === null || pane.id === null) {
    notify("error", "Print Buffer needs a live pane bound to the relay.");
    return;
  }
  try {
    const response = await fetch(
      `/api/buffer/export?pane=${pane.id}&format=html&limit=${PRINT_DEFAULT_LIMIT}`,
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
  const pane = state.active;
  if (pane === null || pane.id === null) {
    notify("error", "Export needs a live pane bound to the relay.");
    return;
  }
  try {
    const response = await fetch(
      `/api/buffer/export?pane=${pane.id}&format=${format}&limit=${BUFFER_EXPORT_LIMIT}`,
      { credentials: "same-origin" },
    );
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(detail.length > 0 ? detail : `status ${response.status}`);
    }
    const body = await response.text();
    downloadBlob(exportFilename(pane.id, format), exportMime(format), body);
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

async function setPaneCount(count: number): Promise<void> {
  const target = normalisePaneCount(count);
  const change = planPaneChange(state.panes.length, target);
  if (change.from === change.to && state.panes.length === target) return;
  await syncPanes(target, state.socketId !== null);
  setStatus(`${target} pane${target === 1 ? "" : "s"} (${layoutForPaneCount(target)}).`, "info");
}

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
