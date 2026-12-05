// SPDX-License-Identifier: MIT
// Settings -> Updates panel. The host owns the updater and the manifest URL;
// this module only renders status and sends the explicit download/apply POSTs.

import { byId } from "./dom";
import { api, errorMessage } from "./http";
import {
  EMPTY_UPDATE_VIEW,
  UPDATE_HEADERS,
  updateActionView,
  updateSummary,
  updateView,
} from "./settings";
import { notify } from "./status";
import type { SettingsState } from "./main";

const summaryText = byId<HTMLElement>("update-summary");
const current = byId<HTMLElement>("update-current");
const latest = byId<HTMLElement>("update-latest");
const available = byId<HTMLElement>("update-available");
const configured = byId<HTMLElement>("update-configured");
const resultText = byId<HTMLElement>("update-result");
const checkButton = byId<HTMLButtonElement>("update-check");
const downloadButton = byId<HTMLButtonElement>("update-download");
const applyButton = byId<HTMLButtonElement>("update-apply");
const confirmDialog = byId<HTMLDialogElement>("update-confirm");
const confirmCancel = byId<HTMLButtonElement>("update-confirm-cancel");
const liveWarning = document.getElementById("update-live-warning");

export interface UpdatePanel {
  loadCheck(): Promise<void>;
  runAction(action: "download" | "apply"): Promise<void>;
  showConfirmation(): void;
  closeConfirmation(): void;
  isConfirmationOpen(): boolean;
}

export function createUpdatePanel(settings: SettingsState): UpdatePanel {
  function render(): void {
    const view = settings.update;
    summaryText.textContent = updateSummary(view);
    summaryText.dataset.level = view.status === "error" ? "error" : "info";
    current.textContent = view.current || view.currentVersion || "—";
    latest.textContent = view.latest || "—";
    available.textContent = view.status === "ready" ? (view.available ? "Yes" : "No") : "—";
    configured.textContent =
      view.status === "unconfigured"
        ? "Not configured"
        : view.status === "refused"
          ? "Configured; source run refuses to replace itself"
          : view.status === "ready" || view.status === "error"
            ? "Configured"
            : "Unknown";
    if (liveWarning !== null) {
      const total = view.liveSessions?.total ?? 0;
      liveWarning.hidden = total === 0;
      liveWarning.textContent =
        total === 0
          ? ""
          : `Restarting for this update will end ${total} active/detached session${
              total === 1 ? "" : "s"
            }.`;
    }
    const busy = settings.updateBusy;
    checkButton.disabled = busy;
    downloadButton.disabled = busy;
    applyButton.disabled = busy;
  }

  async function loadCheck(): Promise<void> {
    settings.updateBusy = true;
    render();
    try {
      settings.update = updateView(await api("/__update"));
    } catch (error) {
      const body = (error as { body?: Record<string, unknown> | null }).body;
      settings.update =
        body !== null && body !== undefined
          ? updateView(body)
          : { ...EMPTY_UPDATE_VIEW, status: "error", message: errorMessage(error) };
    } finally {
      settings.updateBusy = false;
      render();
    }
  }

  async function post(path: string): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(path, {
        method: "POST",
        credentials: "same-origin",
        headers: { ...UPDATE_HEADERS },
      });
    } catch (error) {
      return { ok: false, code: "E_UPDATE_UNREACHABLE", error: errorMessage(error) };
    }
    const body = await response.text();
    if (body.length === 0) {
      return { ok: false, code: "E_UPDATE_EMPTY", error: "The host returned no result." };
    }
    try {
      return JSON.parse(body) as unknown;
    } catch {
      return { ok: false, code: "E_UPDATE_EMPTY", error: "The host returned invalid JSON." };
    }
  }

  async function runAction(action: "download" | "apply"): Promise<void> {
    settings.updateBusy = true;
    render();
    resultText.textContent = action === "apply" ? "Applying…" : "Downloading…";
    resultText.dataset.level = "info";
    try {
      const view = updateActionView(await post(`/__update/${action}`), action);
      resultText.textContent = view.message;
      resultText.dataset.level =
        view.status === "ok" ? "success" : view.status === "refused" ? "info" : "error";
      if (view.status === "ok") {
        notify("success", view.message, "toast");
        if (action === "apply" && view.restarting) summaryText.textContent = view.message;
      } else if (view.status === "refused") {
        summaryText.textContent = view.message;
        summaryText.dataset.level = "info";
      } else {
        notify("error", view.message);
      }
    } finally {
      settings.updateBusy = false;
      render();
    }
  }

  function showConfirmation(): void {
    if (typeof confirmDialog.showModal === "function") {
      try {
        confirmDialog.showModal();
      } catch {
        confirmDialog.setAttribute("open", "");
      }
    } else {
      confirmDialog.setAttribute("open", "");
    }
    queueMicrotask(() => confirmCancel.focus());
  }

  function closeConfirmation(): void {
    if (typeof confirmDialog.close === "function" && confirmDialog.open) confirmDialog.close();
    else confirmDialog.removeAttribute("open");
  }

  function isConfirmationOpen(): boolean {
    return confirmDialog.open;
  }

  return { loadCheck, runAction, showConfirmation, closeConfirmation, isConfirmationOpen };
}
