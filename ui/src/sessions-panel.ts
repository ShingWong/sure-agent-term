// SPDX-License-Identifier: MIT
// Settings -> Sessions and the Terminal geometry cards. The host owns every
// session and its geometry; this module only renders state and sends the
// explicit attach/kill/geometry/settings requests.

import { byId, element } from "./dom";
import { api, errorMessage, type HttpError } from "./http";
import { notify } from "./status";
import {
  DEFAULT_HOST_SETTINGS,
  parseHostSettings,
  parseSessions,
  terminalErrorMessage,
  toHostSettingsPayload,
  type HostSettings,
  type SessionGeometry,
  type SessionSummary,
} from "./settings";
import { GEOMETRY_PRESETS } from "./geometry";
import type { PaneState } from "./pane";
import { actionButton, actionCell } from "./table";
import { renderTable } from "./generated/table-host";

export interface SessionsPanelDeps {
  activePane(): PaneState | null;
  attachSession(sessionId: string): Promise<void>;
  applyGeometry(pane: PaneState, geometry: SessionGeometry): void;
}

export interface SessionsPanel {
  bind(): void;
  refresh(): Promise<void>;
  renderTerminal(): Promise<void>;
}

const sessionsList = byId<HTMLElement>("sessions-list");
const sessionsEmpty = byId<HTMLElement>("sessions-empty");
const sessionsRefresh = byId<HTMLButtonElement>("sessions-refresh");
const geometryHost = byId<HTMLElement>("terminal-geometry-host");
const hostSettingsHost = byId<HTMLElement>("terminal-host-settings-host");

export function createSessionsPanel(deps: SessionsPanelDeps): SessionsPanel {
  let sessions: SessionSummary[] = [];
  let hostSettings: HostSettings = DEFAULT_HOST_SETTINGS;
  let hostSettingsGeneration = 0;
  let terminalRender: Promise<void> | null = null;

  function renderSessions(): void {
    sessionsList.replaceChildren();
    sessionsEmpty.hidden = sessions.length > 0;
    if (sessions.length === 0) {
      sessionsEmpty.textContent = "No sessions. Open a tab to start one.";
      return;
    }
    const rows = sessions.map((session) => ({
      title: session.title,
      host: session.hostName,
      state: session.state + (session.exitCode === null ? "" : ` (${session.exitCode})`),
      buffer: session.activeBuffer,
      geometry: `${session.geometry.cols}×${session.geometry.rows}${
        session.geometry.mode === "fixed" ? " locked" : ""
      }`,
      activity: session.lastActivityAt.slice(0, 19).replace("T", " "),
      actions: actionCell([
        actionButton("Attach", "btn-primary", () => {
          void deps.attachSession(session.id);
        }),
        actionButton("Kill", "btn-secondary", () => {
          void killSession(session);
        }),
      ]),
    }));
    sessionsList.append(
      renderTable({
        columns: [
          { name: "title", label: "Title" },
          { name: "host", label: "Host" },
          { name: "state", label: "State" },
          { name: "buffer", label: "Buffer" },
          { name: "geometry", label: "Geometry" },
          { name: "activity", label: "Last activity" },
          { name: "actions", label: "Actions" },
        ],
        rows,
        emptyText: "No sessions.",
      }),
    );
  }

  async function refresh(): Promise<void> {
    try {
      sessions = parseSessions(await api("/api/sessions"));
      renderSessions();
    } catch (error) {
      if ((error as { status?: number }).status !== 401) {
        notify("error", `Sessions could not be loaded: ${errorMessage(error)}`);
      }
    }
  }

  async function killSession(session: SessionSummary): Promise<void> {
    if (!window.confirm(`Kill session "${session.title}"?`)) return;
    try {
      await api(`/api/sessions/${encodeURIComponent(session.id)}`, { method: "DELETE" });
      notify("success", `Session "${session.title}" killed.`);
      await refresh();
    } catch (error) {
      notify("error", `The session could not be killed: ${errorMessage(error)}`);
    }
  }

  function field(labelText: string, control: HTMLElement): HTMLElement {
    const label = element("label", "sure-form__field");
    const span = element("span", "sure-form__label", labelText);
    label.append(span, control);
    return label;
  }

  function select(options: readonly { value: string; label: string }[]): HTMLSelectElement {
    const node = element("select", "sure-form__input") as HTMLSelectElement;
    for (const option of options) {
      const choice = element("option", undefined, option.label) as HTMLOptionElement;
      choice.value = option.value;
      node.append(choice);
    }
    return node;
  }

  function numberInput(value: number, min: number, max: number): HTMLInputElement {
    const input = element("input", "sure-form__input") as HTMLInputElement;
    input.type = "number";
    input.min = String(min);
    input.max = String(max);
    input.value = String(value);
    return input;
  }

  function renderGeometryCard(): void {
    geometryHost.replaceChildren();
    const pane = deps.activePane();
    const geometry = pane?.geometry ?? {
      mode: DEFAULT_HOST_SETTINGS.geometryMode,
      cols: DEFAULT_HOST_SETTINGS.geometryCols,
      rows: DEFAULT_HOST_SETTINGS.geometryRows,
      fontScale: DEFAULT_HOST_SETTINGS.geometryFontScale,
      minFontPx: DEFAULT_HOST_SETTINGS.geometryMinFontPx,
      resizable: true,
    };
    const title = element("h4", "sure-form__title", "Active pane geometry");
    const hint = element(
      "p",
      "sure-form__help",
      pane === null || pane.sessionId === null
        ? "Open a tab before changing geometry."
        : "Fixed geometry locks the PTY size; the pane scrolls instead of resizing.",
    );

    const mode = select([
      { value: "adaptive", label: "Adaptive (fit the pane)" },
      { value: "fixed", label: "Fixed (locked size)" },
    ]);
    mode.value = geometry.mode;
    mode.id = "geometry-mode";
    const preset = select([
      { value: "", label: "Custom" },
      ...GEOMETRY_PRESETS.map((entry) => ({ value: entry.id, label: entry.label })),
    ]);
    preset.id = "geometry-preset";
    preset.value =
      GEOMETRY_PRESETS.find((entry) => entry.cols === geometry.cols && entry.rows === geometry.rows)
        ?.id ?? "";
    const cols = numberInput(geometry.cols, 20, 500);
    cols.id = "geometry-cols";
    const rows = numberInput(geometry.rows, 5, 200);
    rows.id = "geometry-rows";
    const fontScale = select([
      { value: "none", label: "None (scroll)" },
      { value: "fit-floor", label: "Fit to floor" },
    ]);
    fontScale.id = "geometry-font-scale";
    fontScale.value = geometry.fontScale;
    const minFont = numberInput(geometry.minFontPx, 6, 18);
    minFont.id = "geometry-min-font";
    const apply = actionButton("Apply", "btn-primary", () => {
      void applyGeometry(mode, preset, cols, rows, fontScale, minFont);
    });
    apply.id = "geometry-apply";

    preset.addEventListener("change", () => {
      const chosen = GEOMETRY_PRESETS.find((entry) => entry.id === preset.value);
      if (chosen !== undefined) {
        cols.value = String(chosen.cols);
        rows.value = String(chosen.rows);
        mode.value = "fixed";
      }
    });

    const actions = element("div", "sure-settings__actions");
    actions.append(apply);
    const form = element("div", "sure-form");
    form.append(
      title,
      hint,
      field("Mode", mode),
      field("Preset", preset),
      field("Columns", cols),
      field("Rows", rows),
      field("Font scaling", fontScale),
      field("Min font (px)", minFont),
      actions,
    );
    geometryHost.append(form);
  }

  async function applyGeometry(
    mode: HTMLSelectElement,
    preset: HTMLSelectElement,
    colsInput: HTMLInputElement,
    rowsInput: HTMLInputElement,
    fontScale: HTMLSelectElement,
    minFont: HTMLInputElement,
  ): Promise<void> {
    void preset;
    const pane = deps.activePane();
    if (pane === null || pane.sessionId === null) {
      notify("error", "Open a terminal session before changing its geometry.");
      return;
    }
    const body = {
      mode: mode.value,
      cols: Number(colsInput.value),
      rows: Number(rowsInput.value),
      fontScale: fontScale.value,
      minFontPx: Number(minFont.value),
    };
    try {
      const result = await api(`/api/sessions/${encodeURIComponent(pane.sessionId)}/geometry`, {
        method: "PUT",
        body,
      });
      const session =
        typeof result.session === "object" && result.session !== null
          ? (result.session as Record<string, unknown>)
          : null;
      const geometry =
        typeof session?.geometry === "object" && session.geometry !== null
          ? (session.geometry as SessionGeometry)
          : null;
      if (geometry !== null) deps.applyGeometry(pane, geometry);
      notify("success", "Pane geometry updated.");
      renderGeometryCard();
    } catch (error) {
      const code = (error as HttpError).body?.code;
      notify(
        "error",
        terminalErrorMessage(typeof code === "string" ? code : null, errorMessage(error)),
      );
    }
  }

  function renderHostSettings(): void {
    hostSettingsHost.dataset.generation = String(++hostSettingsGeneration);
    hostSettingsHost.replaceChildren();
    const title = element("h4", "sure-form__title", "Host defaults");
    const ttl = numberInput(hostSettings.detachedIdleTtlSeconds, 0, 604800);
    ttl.id = "host-detached-ttl";
    const maxDetached = numberInput(hostSettings.maxDetachedSessions, 1, 64);
    maxDetached.id = "host-max-detached";
    const approval = select([
      { value: "keep", label: "Keep approvals on detach" },
      { value: "cancel", label: "Cancel approvals on detach" },
    ]);
    approval.id = "host-approval-on-detach";
    approval.value = hostSettings.approvalOnDetach;
    const mode = select([
      { value: "adaptive", label: "Adaptive" },
      { value: "fixed", label: "Fixed" },
    ]);
    mode.id = "host-geometry-mode";
    mode.value = hostSettings.geometryMode;
    const cols = numberInput(hostSettings.geometryCols, 20, 500);
    cols.id = "host-geometry-cols";
    const rows = numberInput(hostSettings.geometryRows, 5, 200);
    rows.id = "host-geometry-rows";
    const fontScale = select([
      { value: "none", label: "None (scroll)" },
      { value: "fit-floor", label: "Fit to floor" },
    ]);
    fontScale.id = "host-geometry-font-scale";
    fontScale.value = hostSettings.geometryFontScale;
    const minFont = numberInput(hostSettings.geometryMinFontPx, 6, 18);
    minFont.id = "host-geometry-min-font";
    const save = actionButton("Save host settings", "btn-primary", () => {
      void saveHostSettings({
        detachedIdleTtlSeconds: Number(ttl.value),
        maxDetachedSessions: Number(maxDetached.value),
        approvalOnDetach: approval.value === "cancel" ? "cancel" : "keep",
        geometryMode: mode.value === "fixed" ? "fixed" : "adaptive",
        geometryCols: Number(cols.value),
        geometryRows: Number(rows.value),
        geometryFontScale: fontScale.value === "fit-floor" ? "fit-floor" : "none",
        geometryMinFontPx: Number(minFont.value),
      });
    });
    save.id = "host-settings-save";
    const actions = element("div", "sure-settings__actions");
    actions.append(save);
    const form = element("div", "sure-form");
    form.append(
      title,
      field("Detached idle TTL (s)", ttl),
      field("Max detached sessions", maxDetached),
      field("Approval on detach", approval),
      field("Default geometry mode", mode),
      field("Default columns", cols),
      field("Default rows", rows),
      field("Default font scaling", fontScale),
      field("Default min font (px)", minFont),
      actions,
    );
    hostSettingsHost.append(form);
  }

  async function saveHostSettings(next: HostSettings): Promise<void> {
    try {
      const result = await api("/api/settings", {
        method: "PUT",
        body: toHostSettingsPayload(next),
      });
      hostSettings = parseHostSettings(result);
      // Keep the user's form in place; re-rendering mid-flight can race a
      // second edit. The server already validated and stored these values.
      notify("success", "Host settings saved.");
    } catch (error) {
      const code = (error as HttpError).body?.code;
      notify(
        "error",
        terminalErrorMessage(typeof code === "string" ? code : null, errorMessage(error)),
      );
    }
  }

  function renderTerminal(): Promise<void> {
    if (terminalRender !== null) return terminalRender;
    terminalRender = (async () => {
      try {
        hostSettings = parseHostSettings(await api("/api/settings"));
      } catch {
        hostSettings = DEFAULT_HOST_SETTINGS;
      }
      renderGeometryCard();
      renderHostSettings();
    })();
    terminalRender.finally(() => {
      terminalRender = null;
    });
    return terminalRender;
  }

  function bind(): void {
    sessionsRefresh.addEventListener("click", () => {
      void refresh();
    });
  }

  return { bind, refresh, renderTerminal };
}
