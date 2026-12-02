// SPDX-License-Identifier: MIT
// Connection manager: saved hosts, groups, active panes and the connect /
// disconnect flow. The host owns PTY/SSH; this module owns the settings-panel
// presentation and calls back into the shell's pane topology.

import { byId, element } from "./dom";
import { api, errorMessage } from "./http";
import { normalisePaneCount } from "./protocol";
import {
  connectionErrorMessage,
  credentialKey,
  parseGroups,
  parseHosts,
  parsePanes,
  targetForHost,
  type ConnectionTarget,
  type GroupSummary,
  type HostSummary,
  type PaneSummary,
  type SettingsSection,
} from "./settings";
import { notify } from "./status";
import { actionButton, actionCell } from "./table";
import { renderTable as renderHostTable, type ColumnSpec as TableColumn } from "./generated/table-host";
import type { PaneState, ShellState, SettingsState } from "./main";

const hostsFilter = byId<HTMLInputElement>("hosts-filter");
const hostsList = byId<HTMLElement>("hosts-list");
const groupsList = byId<HTMLElement>("groups-list");
const groupMembers = byId<HTMLElement>("group-members");
const groupMembersEmpty = byId<HTMLElement>("group-members-empty");
const groupMembersTitle = byId<HTMLElement>("group-members-title");
const connectionsList = byId<HTMLElement>("connections-list");

export interface ConnectionManagerDeps {
  readonly state: ShellState;
  readonly settings: SettingsState;
  readonly paneGrid: HTMLElement;
  closeSettings(): void;
  selectSettingsSection(section: SettingsSection): void;
  openResourceForm(
    kind: "key",
    initial: Readonly<Record<string, string>>,
    title?: string,
  ): void;
  refreshKeys(): Promise<void>;
  createPane(target: ConnectionTarget): PaneState;
  disposePane(pane: PaneState, closeRemote: boolean): Promise<void>;
  allocatePane(pane: PaneState): Promise<void>;
  renderLayout(): void;
  fitAll(): void;
  focusPane(pane: PaneState): void;
}

export interface ConnectionManager {
  refreshHosts(): Promise<void>;
  renderHosts(): void;
  refreshGroups(): Promise<void>;
  refreshConnections(): Promise<void>;
  renderGroups(): void;
  connectLocal(): Promise<void>;
}

export function createConnectionManager(deps: ConnectionManagerDeps): ConnectionManager {
  const { state, settings, paneGrid } = deps;

  async function refreshHosts(): Promise<void> {
    try {
      settings.hosts = parseHosts(await api("/api/hosts"));
      renderHosts();
    } catch (error) {
      if ((error as { status?: number }).status !== 401) {
        notify("error", `Hosts could not be loaded: ${errorMessage(error)}`);
      }
    }
  }

  function renderHosts(): void {
    hostsList.replaceChildren();
    const query = hostsFilter.value.trim().toLowerCase();
    const columns: TableColumn[] = [
      { name: "name", label: "Name" },
      { name: "kind", label: "Kind" },
      { name: "address", label: "Address" },
      { name: "port", label: "Port" },
      { name: "username", label: "Username" },
      { name: "actions", label: "Actions" },
    ];
    const rows = settings.hosts
      .filter(
        (host) =>
          query.length === 0 ||
          host.name.toLowerCase().includes(query) ||
          host.address.toLowerCase().includes(query) ||
          host.username.toLowerCase().includes(query),
      )
      .map((host) => ({
        ...host,
        actions: actionCell([
          actionButton("Connect", "btn-primary", () => {
            void connectHost(host);
          }),
          ...(host.kind === "ssh"
            ? [
                actionButton("Credential", "btn-secondary", () => {
                  void openHostCredential(host);
                }),
              ]
            : []),
          actionButton("Remove", "btn-secondary", () => {
            void removeHost(host);
          }),
        ]),
      }));
    hostsList.append(
      renderHostTable({
        columns,
        rows,
        emptyText: "No connections yet. Add a host, then use Connect.",
      }),
    );
  }

  async function connectHost(host: HostSummary): Promise<void> {
    const target = targetForHost(host);
    if (target.kind === "ssh" && !settings.vaultUnlocked) {
      await deps.refreshKeys();
      if (!settings.vaultUnlocked) {
        notify(
          "info",
          "Unlock the vault under Keys & Vault before connecting to an SSH host.",
          "toast",
        );
        deps.selectSettingsSection("keys");
        return;
      }
    }

    let pane = state.panes.find((candidate) => candidate.id === null) ?? null;
    if (pane !== null) {
      pane.target = target;
      pane.exited = false;
      pane.status.textContent = "waiting for relay";
      pane.addon.resetMouseMode();
      pane.mouseReporting = false;
      pane.mouse.hidden = true;
      pane.terminal.reset();
    } else if (state.panes.length < 4) {
      pane = deps.createPane(target);
      state.panes.push(pane);
    } else {
      const victim = state.active ?? state.panes[0];
      if (victim === undefined) return;
      const index = state.panes.indexOf(victim);
      await deps.disposePane(victim, true);
      pane = deps.createPane(target);
      state.panes[index] = pane;
      paneGrid.insertBefore(pane.element, paneGrid.children[index] ?? null);
      if (state.active === victim) state.active = pane;
    }

    state.active = pane;
    state.desiredCount = normalisePaneCount(state.panes.length);
    deps.renderLayout();
    deps.fitAll();
    deps.closeSettings();
    deps.focusPane(pane);
    if (state.socketId === null) {
      notify(
        "info",
        `The relay is not connected; ${host.name} starts when it reconnects.`,
        "toast",
      );
      return;
    }
    await deps.allocatePane(pane);
    await refreshConnections();
  }

  async function connectLocal(): Promise<void> {
    await connectHost({
      id: 0,
      name: "Local shell",
      kind: "local",
      address: "127.0.0.1",
      port: 0,
      username: "local",
    });
  }

  async function openHostCredential(host: HostSummary): Promise<void> {
    if (!settings.vaultUnlocked) {
      await deps.refreshKeys();
    }
    if (!settings.vaultUnlocked) {
      notify("error", "Unlock the vault under Keys & Vault before setting a credential.");
      deps.selectSettingsSection("keys");
      return;
    }
    deps.openResourceForm(
      "key",
      { name: credentialKey(host, "password") },
      `SSH credential for ${host.name}`,
    );
  }

  async function refreshConnections(): Promise<void> {
    try {
      settings.connections = parsePanes(await api("/api/panes"));
      renderConnections();
    } catch (error) {
      if ((error as { status?: number }).status !== 401) {
        notify("error", `Connections could not be loaded: ${errorMessage(error)}`);
      }
    }
  }

  function renderConnections(): void {
    connectionsList.replaceChildren();
    const columns: TableColumn[] = [
      { name: "pane", label: "Pane" },
      { name: "kind", label: "Kind" },
      { name: "host", label: "Host" },
      { name: "size", label: "Size" },
      { name: "actions", label: "Actions" },
    ];
    const rows = settings.connections.map((connection) => ({
      pane: String(connection.id),
      kind: connection.kind,
      host: connection.hostName ?? (connection.kind === "ssh" ? "SSH" : "Local"),
      size: `${connection.cols}×${connection.rows}`,
      actions: actionCell([
        actionButton("Focus", "btn-secondary", () => {
          focusConnection(connection);
        }),
        actionButton("Disconnect", "btn-secondary", () => {
          void disconnectConnection(connection);
        }),
      ]),
    }));
    connectionsList.append(
      renderHostTable({
        columns,
        rows,
        emptyText: "No active panes. Connect a host or use the pane buttons.",
      }),
    );
  }

  function focusConnection(connection: PaneSummary): void {
    const pane = state.panes.find((candidate) => candidate.id === connection.id);
    if (pane === undefined) {
      notify("info", "That pane belongs to another client; disconnect it or connect a new one.");
      return;
    }
    deps.closeSettings();
    deps.focusPane(pane);
  }

  async function disconnectConnection(connection: PaneSummary): Promise<void> {
    if (!window.confirm(`Disconnect pane ${connection.id}?`)) return;
    try {
      await api(`/api/panes/${connection.id}`, { method: "DELETE" });
    } catch (error) {
      notify("error", `The connection could not be closed: ${errorMessage(error)}`);
      return;
    }
    const pane = state.panes.find((candidate) => candidate.id === connection.id);
    if (pane !== undefined) {
      const index = state.panes.indexOf(pane);
      await deps.disposePane(pane, false);
      const replacement = deps.createPane({ kind: "local", name: "Local shell" });
      state.panes[index] = replacement;
      paneGrid.insertBefore(replacement.element, paneGrid.children[index] ?? null);
      if (state.active === pane) state.active = replacement;
      state.desiredCount = normalisePaneCount(state.panes.length);
      deps.renderLayout();
      deps.fitAll();
      deps.focusPane(replacement);
      if (state.socketId !== null) await deps.allocatePane(replacement);
    }
    notify("info", `Pane ${connection.id} disconnected.`, "toast");
    await refreshConnections();
  }

  async function removeHost(host: HostSummary): Promise<void> {
    if (!window.confirm(`Remove host "${host.name}"?`)) return;
    try {
      await api(`/api/hosts/${host.id}`, { method: "DELETE" });
      notify("success", `Host "${host.name}" removed.`);
      await refreshHosts();
      await refreshGroups();
      await refreshConnections();
    } catch (error) {
      notify("error", `The host could not be removed: ${errorMessage(error)}`);
    }
  }

  async function refreshGroups(): Promise<void> {
    try {
      settings.groups = parseGroups(await api("/api/groups"));
      renderGroups();
      await refreshGroupMembers();
    } catch (error) {
      if ((error as { status?: number }).status !== 401) {
        notify("error", `Groups could not be loaded: ${errorMessage(error)}`);
      }
    }
  }

  function renderGroups(): void {
    groupsList.replaceChildren();
    const columns: TableColumn[] = [
      { name: "name", label: "Name" },
      { name: "actions", label: "Actions" },
    ];
    const rows = settings.groups.map((group: GroupSummary) => ({
      name: group.name,
      actions: actionCell([
        actionButton("Members", "btn-secondary", () => {
          settings.selectedGroupId = group.id;
          renderGroups();
          void refreshGroupMembers();
        }),
      ]),
    }));
    groupsList.append(
      renderHostTable({ columns, rows, emptyText: "No groups yet. Add one to collect hosts." }),
    );
  }

  async function refreshGroupMembers(): Promise<void> {
    groupMembers.replaceChildren();
    const groupId = settings.selectedGroupId;
    if (groupId === null) {
      groupMembersEmpty.hidden = false;
      groupMembersEmpty.textContent = "Select a group to see its hosts.";
      groupMembersTitle.textContent = "Group members";
      return;
    }
    const group = settings.groups.find((entry) => entry.id === groupId);
    groupMembersTitle.textContent =
      group === undefined ? "Group members" : `Members of ${group.name}`;
    try {
      const members = parseHosts(await api(`/api/groups/${groupId}/hosts`));
      groupMembersEmpty.hidden = members.length > 0;
      if (members.length === 0) groupMembersEmpty.textContent = "This group has no hosts yet.";
      const columns: TableColumn[] = [
        { name: "name", label: "Name" },
        { name: "address", label: "Address" },
        { name: "actions", label: "Actions" },
      ];
      const rows = members.map((host) => ({
        name: host.name,
        address: host.address,
        actions: actionCell([
          actionButton("Remove", "btn-secondary", () => {
            void removeHostFromGroup(groupId, host);
          }),
        ]),
      }));
      if (members.length > 0) {
        groupMembers.append(renderHostTable({ columns, rows }));
      }
      const add = element("div", "sure-settings__group-add");
      const label = element("label", "sure-form__field");
      label.htmlFor = "group-host-select";
      label.append(element("span", "sure-form__label", "Add host to group"));
      const select = element("select", "sure-form__input");
      select.id = "group-host-select";
      for (const host of settings.hosts) {
        const option = element("option", undefined, `${host.name} (${host.address})`);
        option.value = String(host.id);
        select.append(option);
      }
      label.append(select);
      add.append(
        label,
        actionButton(
          "Add host",
          "btn-primary",
          () => {
            void addHostToGroup(groupId, Number(select.value));
          },
          settings.hosts.length === 0,
        ),
      );
      groupMembers.append(add);
    } catch (error) {
      groupMembersEmpty.hidden = false;
      groupMembersEmpty.textContent = `Group members could not be loaded: ${errorMessage(error)}`;
    }
  }

  async function addHostToGroup(groupId: number, hostId: number): Promise<void> {
    if (!Number.isInteger(hostId) || hostId < 1) {
      notify("error", "Select a host to add.");
      return;
    }
    try {
      await api(`/api/groups/${groupId}/hosts`, { method: "POST", body: { hostId } });
      await refreshGroupMembers();
    } catch (error) {
      notify("error", `The host could not be added: ${errorMessage(error)}`);
    }
  }

  async function removeHostFromGroup(groupId: number, host: HostSummary): Promise<void> {
    try {
      await api(`/api/groups/${groupId}/hosts/${host.id}`, { method: "DELETE" });
      await refreshGroupMembers();
    } catch (error) {
      notify("error", `The host could not be removed: ${errorMessage(error)}`);
    }
  }

  return {
    refreshHosts,
    renderHosts,
    refreshGroups,
    refreshConnections,
    renderGroups,
    connectLocal,
  };
}
