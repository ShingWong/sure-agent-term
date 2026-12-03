// SPDX-License-Identifier: MIT
// Pure state helpers for the M3b-2 settings drawer, approval queue and updater
// panel. They normalise authenticated API payloads into the small shapes the
// DOM renders, drop anything unexpected, and never retain a command body, key
// value or passphrase. `node --test` covers this module without a browser.

export const SETTINGS_SECTIONS = [
  { id: "theme", label: "Theme" },
  { id: "terminal", label: "Terminal" },
  { id: "clipboard", label: "Clipboard" },
  { id: "scriptlets", label: "Scriptlets" },
  { id: "hosts", label: "Connections" },
  { id: "keys", label: "Keys & Vault" },
  { id: "updates", label: "Updates" },
] as const;

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number]["id"];

export function isSettingsSection(value: string): value is SettingsSection {
  return SETTINGS_SECTIONS.some((section) => section.id === value);
}

export interface ApprovalSummary {
  readonly id: string;
  readonly scriptletId: number;
  readonly pane: number;
  readonly name: string;
  readonly createdAt: string;
}

export interface ScriptletSummary {
  readonly id: number;
  readonly name: string;
  readonly mode: "semi-auto" | "auto";
}

export interface HostSummary {
  readonly id: number;
  readonly name: string;
  readonly kind: string;
  readonly address: string;
  readonly port: number;
  readonly username: string;
}

export interface GroupSummary {
  readonly id: number;
  readonly name: string;
}

export interface KeySummary {
  readonly name: string;
  readonly masked: string;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function integer(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

function array(body: unknown, key: string): unknown[] {
  const root = record(body);
  const value = root?.[key];
  return Array.isArray(value) ? value : [];
}

/** Parse the approval list; only the documented, non-sensitive keys survive. */
export function parseApprovals(body: unknown): ApprovalSummary[] {
  const approvals: ApprovalSummary[] = [];
  for (const entry of array(body, "approvals")) {
    const item = record(entry);
    if (item === null) continue;
    const id = text(item.id);
    const scriptletId = integer(item.scriptletId);
    const pane = integer(item.pane);
    const name = text(item.name);
    const createdAt = text(item.createdAt);
    if (id === null || scriptletId === null || pane === null || name === null || createdAt === null) {
      continue;
    }
    approvals.push({ id, scriptletId, pane, name, createdAt });
  }
  return approvals;
}

export function approvalBadge(approvals: readonly ApprovalSummary[]): number {
  return approvals.length;
}

/** The accessible label of the approval item; no command text is involved. */
export function approvalLabel(approval: ApprovalSummary): string {
  return `${approval.name} — pane ${approval.pane}`;
}

/** Parse scriptlets without retaining their bodies. */
export function parseScriptlets(body: unknown): ScriptletSummary[] {
  const scriptlets: ScriptletSummary[] = [];
  for (const entry of array(body, "scriptlets")) {
    const item = record(entry);
    if (item === null) continue;
    const id = integer(item.id);
    const name = text(item.name);
    const mode = item.mode === "auto" ? "auto" : item.mode === "semi-auto" ? "semi-auto" : null;
    if (id === null || name === null || mode === null) continue;
    scriptlets.push({ id, name, mode });
  }
  return scriptlets;
}

export function parseHosts(body: unknown): HostSummary[] {
  const hosts: HostSummary[] = [];
  for (const entry of array(body, "hosts")) {
    const item = record(entry);
    if (item === null) continue;
    const id = integer(item.id);
    const name = text(item.name);
    const kind = text(item.kind);
    const address = text(item.address);
    const port = integer(item.port);
    const username = text(item.username);
    if (
      id === null ||
      name === null ||
      kind === null ||
      address === null ||
      port === null ||
      username === null
    ) {
      continue;
    }
    hosts.push({ id, name, kind, address, port, username });
  }
  return hosts;
}

export interface PaneSummary {
  readonly id: number;
  readonly kind: "local" | "ssh";
  readonly hostId: number | null;
  readonly hostName: string | null;
  readonly cols: number;
  readonly rows: number;
  readonly alive: boolean;
}

/** Parse GET /api/panes into the active-connection table shape. */
export function parsePanes(body: unknown): PaneSummary[] {
  const panes: PaneSummary[] = [];
  for (const entry of array(body, "panes")) {
    const item = record(entry);
    if (item === null) continue;
    const id = integer(item.id);
    const kind = item.kind === "local" ? "local" : item.kind === "ssh" ? "ssh" : null;
    const cols = integer(item.cols);
    const rows = integer(item.rows);
    if (id === null || kind === null || cols === null || rows === null) continue;
    const hostId = integer(item.hostId);
    const hostName = text(item.hostName);
    panes.push({
      id,
      kind,
      hostId,
      hostName,
      cols,
      rows,
      alive: item.alive !== false,
    });
  }
  return panes;
}

export interface ConnectionTarget {
  readonly kind: "local" | "ssh";
  readonly name: string;
  readonly hostId?: number;
}

/** A saved host becomes a local pane or an SSH pane target. */
export function targetForHost(host: HostSummary): ConnectionTarget {
  return host.kind === "ssh"
    ? { kind: "ssh", hostId: host.id, name: host.name }
    : { kind: "local", name: host.name };
}

/** The vault key used by the host's SSH credential lookup. */
export function credentialKey(host: HostSummary, field: "password" | "privateKey"): string {
  return `host:${host.id}:${field}`;
}

/**
 * Turn a connection failure code into the next action a person can take.
 * The host never returns credentials, so these are all safe to display.
 */
export function connectionErrorMessage(code: string | null, fallback: string): string {
  if (code === "E_VAULT_LOCKED") {
    return "Unlock the vault under Keys & Vault, then set the SSH credential again.";
  }
  if (code === "E_VAULT_DECRYPT") {
    return "The vault passphrase was not accepted; unlock it under Keys & Vault.";
  }
  if (code === "E_SSH_AUTH") {
    return "SSH authentication failed. Set host:<id>:password or host:<id>:privateKey in the vault.";
  }
  if (code === "E_SSH_HOST_KEY") {
    return "The SSH host key is not trusted yet. This build accepts new keys; check the address and retry.";
  }
  if (code === "E_SSH_CONNECT") {
    return "The SSH client could not connect. Check the address, port and network, then retry.";
  }
  return fallback;
}

export function parseGroups(body: unknown): GroupSummary[] {
  const groups: GroupSummary[] = [];
  for (const entry of array(body, "groups")) {
    const item = record(entry);
    if (item === null) continue;
    const id = integer(item.id);
    const name = text(item.name);
    if (id === null || name === null) continue;
    groups.push({ id, name });
  }
  return groups;
}

/** The API only ever returns names and a fixed mask; keep it that way. */
export function parseKeys(body: unknown): KeySummary[] {
  const keys: KeySummary[] = [];
  for (const entry of array(body, "keys")) {
    const item = record(entry);
    if (item === null) continue;
    const name = text(item.name);
    if (name === null) continue;
    keys.push({ name, masked: "••••••" });
  }
  return keys;
}

export type ScriptletRunState =
  | { readonly kind: "ran" }
  | { readonly kind: "pending"; readonly approvalId: string }
  | { readonly kind: "error"; readonly code: string | null; readonly message: string };

/** Interpret a run response; E_CONFIRM is a pending approval, not an error. */
export function scriptletRunState(body: unknown): ScriptletRunState {
  const root = record(body);
  if (root === null) return { kind: "error", code: null, message: "The host returned no result." };
  const approvalId = text(root.approvalId);
  const code = text(root.code);
  if ((root.pending === true || code === "E_CONFIRM") && approvalId !== null) {
    return { kind: "pending", approvalId };
  }
  if (root.ran === true) return { kind: "ran" };
  return {
    kind: "error",
    code,
    message: text(root.message) ?? "The scriptlet did not run.",
  };
}

export type UpdateStatus = "idle" | "ready" | "unconfigured" | "refused" | "error";

export interface UpdateView {
  readonly status: UpdateStatus;
  readonly configured: boolean | null;
  readonly current: string;
  readonly currentVersion: string;
  readonly latest: string;
  readonly available: boolean;
  readonly selfUpdate: boolean | null;
  readonly code: string | null;
  readonly message: string | null;
}

export const EMPTY_UPDATE_VIEW: UpdateView = {
  status: "idle",
  configured: null,
  current: "",
  currentVersion: "",
  latest: "",
  available: false,
  selfUpdate: null,
  code: null,
  message: null,
};

/**
 * Normalise GET /__update. A missing URL is an explanatory state, and a
 * source-checkout refusal is a message rather than a thrown error. No URL,
 * token or asset digest is carried into UI state.
 */
export function updateView(body: unknown): UpdateView {
  const root = record(body);
  if (root === null) {
    return {
      ...EMPTY_UPDATE_VIEW,
      status: "error",
      message: "The host returned no update status.",
    };
  }
  const code = text(root.code);
  const current = text(root.current) ?? "";
  const currentVersion = text(root.currentVersion) ?? "";
  const latest = text(root.latest) ?? "";
  const selfUpdate = typeof root.selfUpdate === "boolean" ? root.selfUpdate : null;
  const message = text(root.error) ?? text(root.reason);
  if (code === "E_UPDATE_CONFIG") {
    return {
      status: "unconfigured",
      configured: false,
      current,
      currentVersion,
      latest,
      available: false,
      selfUpdate,
      code,
      message:
        message ??
        "Updates are disabled by an empty SURE_TERM_UPDATE_URL; unset it to use the GitHub latest release.",
    };
  }
  if (code === "E_UPDATE_SOURCE_CHECKOUT") {
    return {
      status: "refused",
      configured: true,
      current,
      currentVersion,
      latest,
      available: false,
      selfUpdate,
      code,
      message:
        message ??
        "This host runs from source, so it cannot replace itself. Stop it and start the new build manually.",
    };
  }
  if (root.ok === true) {
    return {
      status: "ready",
      configured: true,
      current,
      currentVersion,
      latest,
      available: root.updateAvailable === true,
      selfUpdate,
      code,
      message,
    };
  }
  return {
    status: "error",
    configured: code === null ? null : true,
    current,
    currentVersion,
    latest,
    available: false,
    selfUpdate,
    code,
    message: message ?? "The update check failed.",
  };
}

export type UpdateActionStatus = "ok" | "refused" | "error";

export interface UpdateActionView {
  readonly status: UpdateActionStatus;
  readonly code: string | null;
  readonly message: string;
  readonly restarting: boolean;
}

/** Normalise a download/apply response; refusal stays explanatory. */
export function updateActionView(
  body: unknown,
  action: "download" | "apply",
): UpdateActionView {
  const root = record(body);
  const code = text(root?.code);
  const message = text(root?.error) ?? text(root?.message);
  if (code === "E_UPDATE_SOURCE_CHECKOUT") {
    return {
      status: "refused",
      code,
      message:
        message ??
        "This host runs from source, so it cannot replace itself. Stop it and start the new build manually.",
      restarting: false,
    };
  }
  if (root?.ok === true) {
    return {
      status: "ok",
      code,
      message:
        message ??
        (action === "apply"
          ? "The update was applied; the host is restarting."
          : "The update payload was downloaded and verified."),
      restarting: root.restarting === true,
    };
  }
  return {
    status: "error",
    code,
    message: message ?? (action === "apply" ? "The update could not be applied." : "The update could not be downloaded."),
    restarting: false,
  };
}

/** The CSRF header the update boundary requires on POST. */
export const UPDATE_HEADERS: Readonly<Record<string, string>> = { "x-sure-term": "1" };

/** A check may be explicit; apply must always ask a person first. */
export function applyNeedsConfirmation(): true {
  return true;
}

export function updateSummary(view: UpdateView): string {
  if (view.status === "idle") return "No update check has run yet.";
  if (view.status === "unconfigured") {
    return (
      view.message ??
      "Updates are disabled by an empty SURE_TERM_UPDATE_URL; unset it to use the GitHub latest release."
    );
  }
  if (view.status === "refused") return view.message ?? "This source run cannot apply an update.";
  if (view.status === "error") return view.message ?? "The update check failed.";
  const available = view.available ? "an update is available" : "this build is current";
  return `Current ${view.current || view.currentVersion || "unknown"}; latest ${view.latest || "unknown"}; ${available}.`;
}

export function scriptletRanMessage(name: string): string {
  return `Scriptlet "${name}" ran.`;
}

export function scriptletPendingMessage(name: string): string {
  return `Scriptlet "${name}" is waiting for approval.`;
}
