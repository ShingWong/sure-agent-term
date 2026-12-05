// SPDX-License-Identifier: MIT
// Connection manager: saved hosts, groups, groups' members and the live
// session list. The workspace owns tabs and splits; this module only asks it
// to open or focus a session.

import { byId, element } from "./dom";
import { api, errorMessage } from "./http";
import {
  parseGroups,
  parseHosts,
  targetForHost,
  credentialKey,
  type ConnectionTarget,
  type GroupSummary,
  type HostSummary,
  type SessionSummary,
  type SettingsSection,
} from "./settings";
import type { SplitDirection } from "./splits";
import { notify } from "./status";
import { actionButton, actionCell } from "./table";
import { renderTable as renderHostTable, type ColumnSpec as TableColumn } from "./generated/table-host";
import type { SettingsState } from "./main";

const hostsFilter = byId<HTMLInputElement>("hosts-filter");
const hostsList = byId<HTMLElement>("hosts-list");
const groupsList = byId<HTMLElement>("groups-list");
const groupMembers = byId<HTMLElement>("group-members");
const groupMembersEmpty = byId<HTMLElement>("group-members-empty");
const groupMembersTitle = byId<HTMLElement>("group-members-title");
const connectionsList = byId<HTMLElement>("connections-list");

export interface WorkspaceConnectionHost {
  openSessionTab(target: ConnectionTarget): Promise<void>;
  splitSessionInActiveTab(target: ConnectionTarget, direction?: SplitDirection): Promise<void>;
  focusSession(sessionId: string): boolean;
}

export interface ConnectionManagerDeps {
  readonly settings: SettingsState;
  closeSettings(): void;
  selectSettingsSection(section: SettingsSection): void;
  openResourceForm(
    kind: "key",
    initial: Readonly<Record<string, string>>,
    title?: string,
  ): void;
  refreshKeys(): Promise<void>;
  readonly workspace: WorkspaceConnectionHost;
  openDetachedSession(sessionId: string): Promise<void>;
  killSession(sessionId: string): Promise<void>;
  refreshSessions(): Promise<void>;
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
  const { settings } = deps;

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

  function geometryText(host: HostSummary): string {
    if (host.geometry === undefined || host.geometry === null) return "default";
    const geometry = host.geometry;
    return `${geometry.cols}×${geometry.rows}${geometry.mode === "fixed" ? " locked" : ""}`;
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
      { name: "geometry", label: "Geometry" },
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
        geometry: geometryText(host),
        actions: actionCell([
          actionButton("Open", "btn-primary", () => {
            void connectHost(host);
          }),
          actionButton("Split", "btn-secondary", () => {
            void splitHost(host);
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
        emptyText: "No connections yet. Add a host, then use Open.",
      }),
    );
  }

  async function ensureVault(host: HostSummary): Promise<boolean> {
    if (host.kind !== "ssh" || settings.vaultUnlocked) return true;
    await deps.refreshKeys();
    if (!settings.vaultUnlocked) {
      notify(
        "info",
        "Unlock the vault under Keys & Vault before connecting to an SSH host.",
        "toast",
      );
      deps.selectSettingsSection("keys");
      return false;
    }
    return true;
  }

  async function connectHost(host: HostSummary): Promise<void> {
    if (!(await ensureVault(host))) return;
    const target = targetForHost(host);
    deps.closeSettings();
    await deps.workspace.openSessionTab(target);
    await refreshConnections();
  }

  async function splitHost(host: HostSummary): Promise<void> {
    if (!(await ensureVault(host))) return;
    const target = targetForHost(host);
    deps.closeSettings();
    await deps.workspace.splitSessionInActiveTab(target);
    await refreshConnections();
  }

  async function connectLocal(): Promise<void> {
    deps.closeSettings();
    await deps.workspace.openSessionTab({ kind: "local", name: "Local shell" });
    await refreshConnections();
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
    await deps.refreshSessions();
    renderConnections();
  }

  function renderConnections(): void {
    connectionsList.replaceChildren();
    const columns: TableColumn[] = [
      { name: "title", label: "Title" },
      { name: "kind", label: "Kind" },
      { name: "state", label: "State" },
      { name: "size", label: "Size" },
      { name: "actions", label: "Actions" },
    ];
    const rows = settings.connections.map((session: SessionSummary) => ({
      title: session.title,
      kind: session.kind,
      state: session.state,
      size: `${session.geometry.cols}×${session.geometry.rows}`,
      actions: actionCell([
        session.state === "detached"
          ? actionButton("Attach", "btn-primary", () => {
              void attachConnection(session);
            })
          : actionButton("Focus", "btn-secondary", () => {
              focusConnection(session);
            }),
        actionButton("Kill", "btn-secondary", () => {
          void killConnection(session);
        }),
      ]),
    }));
    connectionsList.append(
      renderHostTable({
        columns,
        rows,
        emptyText: "No sessions. Connect a host or open a local tab.",
      }),
    );
  }

  function focusConnection(session: SessionSummary): void {
    if (deps.workspace.focusSession(session.id)) {
      deps.closeSettings();
      return;
    }
    notify("info", "That session is not attached to this client; use Attach.", "toast");
  }

  async function attachConnection(session: SessionSummary): Promise<void> {
    try {
      await deps.openDetachedSession(session.id);
      deps.closeSettings();
      notify("info", `Session "${session.title}" attached.`, "toast");
    } catch (error) {
      notify("error", `The session could not be attached: ${errorMessage(error)}`);
    }
    await refreshConnections();
  }

  async function killConnection(session: SessionSummary): Promise<void> {
    if (!window.confirm(`Kill session "${session.title}"?`)) return;
    try {
      await deps.killSession(session.id);
      notify("info", `Session "${session.title}" killed.`, "toast");
    } catch (error) {
      notify("error", `The session could not be killed: ${errorMessage(error)}`);
    }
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
