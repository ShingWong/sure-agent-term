// SPDX-License-Identifier: MIT
// Settings panels that are not the connection manager or updater: scriptlets,
// approvals, vault unlock and masked keys. The host owns the store and vault.

import { byId, element } from "./dom";
import { api, errorMessage } from "./http";
import {
  approvalBadge,
  approvalLabel,
  parseApprovals,
  parseKeys,
  parseScriptlets,
  scriptletPendingMessage,
  scriptletRanMessage,
  scriptletRunState,
  type KeySummary,
  type ScriptletSummary,
} from "./settings";
import { notify, setStatus } from "./status";
import { actionButton, actionCell } from "./table";
import { renderTable as renderKeyTable, type ColumnSpec as TableColumn } from "./generated/table-key";
import { renderTable as renderScriptletTable } from "./generated/table-scriptlet";
import { menuLabel } from "./protocol";
import type { ShellState, SettingsState } from "./main";

const approvalsList = byId<HTMLElement>("approvals-list");
const approvalsEmpty = byId<HTMLElement>("approvals-empty");
const scriptletsFilter = byId<HTMLInputElement>("scriptlets-filter");
const scriptletsList = byId<HTMLElement>("scriptlets-list");
const keysList = byId<HTMLElement>("keys-list");
const keyAdd = byId<HTMLButtonElement>("key-add");
const vaultStatus = byId<HTMLElement>("vault-status");
const vaultPassphrase = byId<HTMLInputElement>("vault-passphrase");
const vaultUnlock = byId<HTMLButtonElement>("vault-unlock");
const approvalModal = byId<HTMLDialogElement>("approval-modal");
const approvalSummaryText = byId<HTMLElement>("approval-summary");
const approvalApprove = byId<HTMLButtonElement>("approval-approve");
const approvalDeny = byId<HTMLButtonElement>("approval-deny");

interface PendingApproval {
  readonly id: string;
  readonly name: string;
  readonly pane: number | null;
}

export interface SettingsUiDeps {
  readonly state: ShellState;
  readonly settings: SettingsState;
  activeSessionId(): string | null;
  openScriptletForm(): void;
  openKeyForm(): void;
}

export interface SettingsUi {
  bind(): void;
  refreshApprovals(): Promise<void>;
  refreshScriptlets(): Promise<void>;
  refreshKeys(): Promise<void>;
  updateApprovalBadge(): void;
  isApprovalOpen(): boolean;
  stop(): void;
}

export function createSettingsUi(deps: SettingsUiDeps): SettingsUi {
  const { settings } = deps;
  let pendingApproval: PendingApproval | null = null;

  function settingsNotice(
    elementNode: HTMLElement,
    text: string,
    level: "info" | "error" | "success",
  ): void {
    elementNode.textContent = text;
    elementNode.dataset.level = level;
  }

  function updateApprovalBadge(): void {
    const button = document.querySelector<HTMLButtonElement>(
      '#console-actions [data-action="approvals"]',
    );
    if (button === null) return;
    const count = approvalBadge(settings.approvals);
    let badge = button.querySelector<HTMLElement>(".sure-menu__badge");
    if (count > 0) {
      if (badge === null) {
        badge = element("span", "sure-menu__badge");
        badge.setAttribute("aria-hidden", "true");
        button.append(badge);
      }
      badge.textContent = String(count);
      button.classList.add("sure-menu__item--badged");
    } else if (badge !== null) {
      badge.remove();
      button.classList.remove("sure-menu__item--badged");
    }
    const base = button.dataset.label ?? "Approvals";
    const shortcut = button.dataset.shortcut ?? null;
    const label = menuLabel(base, shortcut, count);
    button.title = label;
    button.setAttribute("aria-label", label);
  }

  async function refreshApprovals(): Promise<void> {
    try {
      settings.approvals = parseApprovals(await api("/api/approvals"));
      renderApprovals();
      updateApprovalBadge();
    } catch (error) {
      if ((error as { status?: number }).status !== 401) {
        notify("error", `Approvals could not be loaded: ${errorMessage(error)}`);
      }
    }
  }

  function renderApprovals(): void {
    approvalsList.replaceChildren();
    approvalsEmpty.hidden = settings.approvals.length > 0;
    for (const approval of settings.approvals) {
      const row = element("div", "sure-crud__field");
      const label = element("p", "sure-crud__label", approvalLabel(approval));
      const meta = element(
        "p",
        "sure-form__help",
        `Requested ${new Date(approval.createdAt).toLocaleTimeString()}`,
      );
      const actions = actionCell([
        actionButton("Approve", "btn-primary", () => {
          void approveApproval(approval.id, approval.name);
        }),
        actionButton("Deny", "btn-secondary", () => {
          void denyApproval(approval.id, approval.name);
        }),
      ]);
      row.append(label, meta, actions);
      approvalsList.append(row);
    }
  }

  async function refreshScriptlets(): Promise<void> {
    try {
      settings.scriptlets = parseScriptlets(await api("/api/scriptlets"));
      renderScriptlets();
    } catch (error) {
      if ((error as { status?: number }).status !== 401) {
        notify("error", `Scriptlets could not be loaded: ${errorMessage(error)}`);
      }
    }
  }

  function renderScriptlets(): void {
    scriptletsList.replaceChildren();
    const query = scriptletsFilter.value.trim().toLowerCase();
    const columns: TableColumn[] = [
      { name: "name", label: "Name" },
      { name: "mode", label: "Mode" },
      { name: "actions", label: "Actions" },
    ];
    const rows = settings.scriptlets
      .filter(
        (scriptlet) =>
          query.length === 0 ||
          scriptlet.name.toLowerCase().includes(query) ||
          scriptlet.mode.toLowerCase().includes(query),
      )
      .map((scriptlet) => ({
        name: scriptlet.name,
        mode: scriptlet.mode,
        id: scriptlet.id,
        actions: actionCell([
          actionButton("Run", "btn-primary", () => {
            void runScriptlet(scriptlet);
          }),
          actionButton("Remove", "btn-secondary", () => {
            void removeScriptlet(scriptlet);
          }),
        ]),
      }));
    scriptletsList.append(
      renderScriptletTable({
        columns,
        rows,
        emptyText: "No scriptlets yet. Add one to run it in the active pane.",
      }),
    );
  }

  async function runScriptlet(scriptlet: ScriptletSummary): Promise<void> {
    const sessionId = deps.activeSessionId();
    if (sessionId === null) {
      notify("error", "Open a terminal session before running a scriptlet.");
      return;
    }
    try {
      const body = await api(`/api/scriptlets/${scriptlet.id}/run`, {
        method: "POST",
        body: { sessionId },
      });
      const result = scriptletRunState(body);
      if (result.kind === "ran") {
        notify("success", scriptletRanMessage(scriptlet.name), "toast");
        setStatus(scriptletRanMessage(scriptlet.name), "success");
      } else if (result.kind === "pending") {
        openApprovalModal({ id: result.approvalId, name: scriptlet.name, pane: null });
        setStatus(scriptletPendingMessage(scriptlet.name), "info");
      } else {
        notify("error", `${scriptlet.name}: ${result.message}`);
      }
    } catch (error) {
      const failure = error as { body?: Record<string, unknown> };
      const code = failure.body?.code;
      const approvalId = failure.body?.approvalId;
      if (code === "E_CONFIRM" && typeof approvalId === "string") {
        openApprovalModal({ id: approvalId, name: scriptlet.name, pane: null });
        setStatus(scriptletPendingMessage(scriptlet.name), "info");
      } else {
        notify("error", `${scriptlet.name}: ${errorMessage(error)}`);
      }
    }
    void refreshApprovals();
  }

  function openApprovalModal(approval: PendingApproval): void {
    pendingApproval = approval;
    approvalSummaryText.textContent =
      approval.pane === null
        ? `${approval.name} is waiting to run in its session.`
        : `${approval.name} is waiting to run in pane ${approval.pane}.`;
    if (typeof approvalModal.showModal === "function") {
      try {
        approvalModal.showModal();
      } catch {
        approvalModal.setAttribute("open", "");
      }
    } else {
      approvalModal.setAttribute("open", "");
    }
    queueMicrotask(() => approvalDeny.focus());
  }

  function closeApprovalModal(): void {
    pendingApproval = null;
    if (typeof approvalModal.close === "function" && approvalModal.open) approvalModal.close();
    else approvalModal.removeAttribute("open");
  }

  async function approveApproval(id: string, name: string): Promise<void> {
    try {
      await api(`/api/approvals/${encodeURIComponent(id)}/approve`, { method: "POST" });
      closeApprovalModal();
      notify("success", scriptletRanMessage(name), "toast");
      setStatus(scriptletRanMessage(name), "success");
    } catch (error) {
      notify("error", `The approval could not be applied: ${errorMessage(error)}`);
    }
    await refreshApprovals();
  }

  async function denyApproval(id: string, name: string): Promise<void> {
    try {
      await api(`/api/approvals/${encodeURIComponent(id)}/deny`, { method: "POST" });
      closeApprovalModal();
      notify("info", `Scriptlet "${name}" was denied.`, "toast");
    } catch (error) {
      notify("error", `The approval could not be denied: ${errorMessage(error)}`);
    }
    await refreshApprovals();
  }

  async function removeScriptlet(scriptlet: ScriptletSummary): Promise<void> {
    if (!window.confirm(`Remove scriptlet "${scriptlet.name}"?`)) return;
    try {
      await api(`/api/scriptlets/${scriptlet.id}`, { method: "DELETE" });
      notify("success", `Scriptlet "${scriptlet.name}" removed.`);
      await refreshScriptlets();
      await refreshApprovals();
    } catch (error) {
      notify("error", `The scriptlet could not be removed: ${errorMessage(error)}`);
    }
  }

  async function refreshKeys(): Promise<void> {
    try {
      settings.keys = parseKeys(await api("/api/keys"));
      settings.vaultUnlocked = true;
      settingsNotice(vaultStatus, "Vault unlocked. Only masked key names are shown.", "success");
    } catch (error) {
      const failure = error as { status?: number };
      if (failure.status === 423) {
        settings.vaultUnlocked = false;
        settings.keys = [];
        settingsNotice(vaultStatus, "Vault locked. Enter the passphrase to manage keys.", "info");
      } else {
        settingsNotice(vaultStatus, `Keys could not be loaded: ${errorMessage(error)}`, "error");
      }
    }
    keyAdd.disabled = !settings.vaultUnlocked;
    renderKeys();
  }

  function renderKeys(): void {
    keysList.replaceChildren();
    const columns: TableColumn[] = [
      { name: "name", label: "Name" },
      { name: "masked", label: "Value" },
      { name: "actions", label: "Actions" },
    ];
    const rows = settings.keys.map((key: KeySummary) => ({
      name: key.name,
      masked: key.masked,
      actions: actionCell([
        actionButton("Remove", "btn-secondary", () => {
          void removeKey(key);
        }),
      ]),
    }));
    keysList.append(
      renderKeyTable({ columns, rows, emptyText: "No keys stored. Unlock the vault to add one." }),
    );
  }

  async function removeKey(key: KeySummary): Promise<void> {
    if (!window.confirm(`Remove key "${key.name}"?`)) return;
    try {
      await api(`/api/keys/${encodeURIComponent(key.name)}`, { method: "DELETE" });
      notify("success", `Key "${key.name}" removed.`);
    } catch (error) {
      notify("error", `The key could not be removed: ${errorMessage(error)}`);
    }
    await refreshKeys();
  }

  async function unlockVault(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const passphrase = vaultPassphrase.value;
    vaultPassphrase.value = "";
    if (passphrase.length === 0) {
      settingsNotice(vaultStatus, "A passphrase is required.", "error");
      return;
    }
    vaultUnlock.disabled = true;
    try {
      await api("/api/vault/unlock", { method: "POST", body: { passphrase } });
      settings.vaultUnlocked = true;
      settingsNotice(vaultStatus, "Vault unlocked for this session.", "success");
      await refreshKeys();
    } catch (error) {
      settingsNotice(vaultStatus, `Vault unlock failed: ${errorMessage(error)}`, "error");
      notify("error", "The vault passphrase was not accepted.");
    } finally {
      vaultPassphrase.value = "";
      vaultUnlock.disabled = false;
    }
  }

  async function lockVault(): Promise<void> {
    try {
      await api("/api/vault/lock", { method: "POST" });
      settings.vaultUnlocked = false;
      settings.keys = [];
      keyAdd.disabled = true;
      settingsNotice(vaultStatus, "Vault locked.", "info");
      renderKeys();
    } catch (error) {
      notify("error", `The vault could not be locked: ${errorMessage(error)}`);
    }
  }

  function bind(): void {
    byId<HTMLButtonElement>("approvals-refresh").addEventListener("click", () => {
      void refreshApprovals();
    });
    byId<HTMLButtonElement>("scriptlet-add").addEventListener("click", () => {
      deps.openScriptletForm();
    });
    scriptletsFilter.addEventListener("input", renderScriptlets);
    byId<HTMLButtonElement>("key-add").addEventListener("click", () => {
      deps.openKeyForm();
    });
    byId<HTMLFormElement>("vault-unlock-form").addEventListener("submit", (event) => {
      void unlockVault(event);
    });
    byId<HTMLButtonElement>("vault-lock").addEventListener("click", () => {
      void lockVault();
    });
    approvalApprove.addEventListener("click", () => {
      if (pendingApproval === null) return;
      const approval = pendingApproval;
      void approveApproval(approval.id, approval.name);
    });
    approvalDeny.addEventListener("click", () => {
      if (pendingApproval === null) return;
      const approval = pendingApproval;
      void denyApproval(approval.id, approval.name);
    });
    approvalModal.addEventListener("cancel", (event) => {
      event.preventDefault();
      closeApprovalModal();
    });
    approvalModal.addEventListener("close", () => {
      pendingApproval = null;
    });
  }

  function isApprovalOpen(): boolean {
    return approvalModal.open;
  }

  function stop(): void {
    closeApprovalModal();
    approvalsList.replaceChildren();
    scriptletsList.replaceChildren();
    keysList.replaceChildren();
  }

  return {
    bind,
    refreshApprovals,
    refreshScriptlets,
    refreshKeys,
    updateApprovalBadge,
    isApprovalOpen,
    stop,
  };
}
