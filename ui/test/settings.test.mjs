// SPDX-License-Identifier: MIT
// Settings/approval/updater state: non-sensitive parsing, the approval badge,
// E_CONFIRM as pending rather than an error, and explanatory update states.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_HOST_SETTINGS,
  EMPTY_UPDATE_VIEW,
  SETTINGS_SECTIONS,
  UPDATE_HEADERS,
  approvalBadge,
  approvalLabel,
  connectionErrorMessage,
  credentialKey,
  isSettingsSection,
  parseApprovals,
  parseGroups,
  parseHostGeometry,
  parseHostSettings,
  parseHosts,
  parseKeys,
  parsePanes,
  parseScriptlets,
  parseSessions,
  targetForHost,
  terminalErrorMessage,
  toHostSettingsPayload,
  scriptletPendingMessage,
  scriptletRanMessage,
  scriptletRunState,
  updateActionView,
  updateSummary,
  updateView,
} from "../src/settings.ts";

const BODY = ["echo", "pending", "body"].join(" ");

test("the settings drawer covers every required section", () => {
  assert.deepEqual(
    SETTINGS_SECTIONS.map((section) => section.id),
    ["theme", "terminal", "sessions", "clipboard", "scriptlets", "hosts", "keys", "updates"],
  );
  assert.equal(isSettingsSection("updates"), true);
  assert.equal(isSettingsSection("network"), false);
});

test("approvals parse only safe fields and keep the body out of state", () => {
  const approvals = parseApprovals({
    approvals: [
      {
        id: "apr_1",
        scriptletId: 7,
        sessionId: "ses_1",
        pane: 2,
        name: "Deploy check",
        createdAt: "2026-01-01T00:00:00.000Z",
        body: BODY,
        extra: "ignored",
      },
      {
        id: "apr_2",
        scriptletId: 8,
        sessionId: "ses_detached",
        pane: null,
        name: "Detached check",
        createdAt: "2026-01-01T00:00:01.000Z",
      },
      { id: "broken" },
      null,
    ],
  });
  assert.equal(approvals.length, 2);
  assert.deepEqual(Object.keys(approvals[0]).sort(), [
    "createdAt",
    "id",
    "name",
    "pane",
    "scriptletId",
    "sessionId",
  ]);
  assert.equal(JSON.stringify(approvals).includes(BODY), false);
  assert.equal(approvalBadge(approvals), 2);
  assert.equal(approvalLabel(approvals[0]), "Deploy check — pane 2");
  assert.equal(approvalLabel(approvals[1]), "Detached check — ses_detached");
  assert.deepEqual(parseApprovals(null), []);
});

test("scriptlets drop the command body and reject unknown modes", () => {
  const scriptlets = parseScriptlets({
    scriptlets: [
      { id: 1, name: "Build", mode: "semi-auto", body: BODY },
      { id: 2, name: "Status", mode: "auto", body: BODY },
      { id: 3, name: "Manual", mode: "manual", body: BODY },
    ],
  });
  assert.deepEqual(scriptlets, [
    { id: 1, name: "Build", mode: "semi-auto" },
    { id: 2, name: "Status", mode: "auto" },
  ]);
  assert.equal(JSON.stringify(scriptlets).includes(BODY), false);
  assert.equal(scriptletRanMessage("Build"), 'Scriptlet "Build" ran.');
  assert.equal(scriptletPendingMessage("Build"), 'Scriptlet "Build" is waiting for approval.');
});

test("host, group and key lists normalise authenticated responses", () => {
  const hosts = parseHosts({
    hosts: [
      {
        id: 1,
        name: "lab",
        kind: "ssh",
        address: "127.0.0.1",
        port: 22,
        username: "dev",
        created_at: "ignored",
      },
      { id: "bad" },
    ],
  });
  assert.deepEqual(hosts, [
    {
      id: 1,
      name: "lab",
      kind: "ssh",
      address: "127.0.0.1",
      port: 22,
      username: "dev",
      geometry: null,
    },
  ]);
  assert.deepEqual(parseGroups({ groups: [{ id: 2, name: "ops" }, { name: "missing id" }] }), [
    { id: 2, name: "ops" },
  ]);
  const keys = parseKeys({ keys: [{ name: "api", masked: "••••••", value: "hidden" }] });
  assert.deepEqual(keys, [{ name: "api", masked: "••••••" }]);
  assert.equal(JSON.stringify(keys).includes("hidden"), false);
});

test("connection targets, credentials and active panes stay non-sensitive", () => {
  const ssh = {
    id: 7,
    name: "prod",
    kind: "ssh",
    address: "127.0.0.1",
    port: 22,
    username: "dev",
  };
  const local = { ...ssh, id: 8, name: "local", kind: "local" };
  assert.deepEqual(targetForHost(ssh), { kind: "ssh", hostId: 7, name: "prod" });
  assert.deepEqual(targetForHost(local), { kind: "local", name: "local" });
  assert.equal(credentialKey(ssh, "password"), "host:7:password");
  assert.equal(credentialKey(ssh, "privateKey"), "host:7:privateKey");

  const panes = parsePanes({
    panes: [
      { id: 3, kind: "ssh", hostId: 7, hostName: "prod", cols: 80, rows: 24, alive: true },
      { id: 4, kind: "local", cols: 90, rows: 30, alive: false },
      { id: "bad" },
    ],
  });
  assert.deepEqual(panes, [
    { id: 3, kind: "ssh", hostId: 7, hostName: "prod", cols: 80, rows: 24, alive: true },
    { id: 4, kind: "local", hostId: null, hostName: null, cols: 90, rows: 30, alive: false },
  ]);
  assert.match(connectionErrorMessage("E_SSH_AUTH", "fallback"), /authentication/);
  assert.match(connectionErrorMessage("E_VAULT_LOCKED", "fallback"), /Unlock the vault/);
  assert.equal(connectionErrorMessage(null, "fallback"), "fallback");
});

test("a run response distinguishes auto, pending and error", () => {
  assert.deepEqual(scriptletRunState({ ran: true }), { kind: "ran" });
  assert.deepEqual(
    scriptletRunState({ pending: true, approvalId: "apr_1", code: "E_CONFIRM" }),
    { kind: "pending", approvalId: "apr_1" },
  );
  assert.deepEqual(scriptletRunState({ approvalId: "apr_2", code: "E_CONFIRM" }), {
    kind: "pending",
    approvalId: "apr_2",
  });
  assert.deepEqual(scriptletRunState({ code: "E_SCRIPTLET_NOT_FOUND", message: "missing" }), {
    kind: "error",
    code: "E_SCRIPTLET_NOT_FOUND",
    message: "missing",
  });
});

test("updateView reports configured, unconfigured and source-refusal states", () => {
  assert.deepEqual(updateView(null), {
    ...EMPTY_UPDATE_VIEW,
    status: "error",
    message: "The host returned no update status.",
  });

  const ready = updateView({
    ok: true,
    current: "build-1",
    currentVersion: "0.3.0",
    latest: "build-2",
    updateAvailable: true,
    selfUpdate: false,
    liveSessions: { total: 3, attached: 2, detached: 1 },
    asset: { build: "build-2", size: 10, sha256: "a".repeat(64) },
  });
  assert.equal(ready.status, "ready");
  assert.equal(ready.configured, true);
  assert.equal(ready.available, true);
  assert.equal(ready.latest, "build-2");
  assert.deepEqual(ready.liveSessions, { total: 3, attached: 2, detached: 1 });
  assert.equal(JSON.stringify(ready).includes("sha256"), false);
  assert.match(updateSummary(ready), /latest build-2/);

  const unconfigured = updateView({
    ok: false,
    code: "E_UPDATE_CONFIG",
    error:
      "updates are disabled by an empty SURE_TERM_UPDATE_URL; unset it to use the GitHub latest release",
  });
  assert.equal(unconfigured.status, "unconfigured");
  assert.equal(unconfigured.configured, false);
  assert.match(updateSummary(unconfigured), /disabled/);
  assert.match(updateSummary(unconfigured), /SURE_TERM_UPDATE_URL/);

  const refused = updateView({
    ok: false,
    code: "E_UPDATE_SOURCE_CHECKOUT",
    error: "This host was started from source, not the packaged sure-agent-term binary.",
  });
  assert.equal(refused.status, "refused");
  assert.equal(refused.configured, true);
  assert.match(updateSummary(refused), /started from source/);
});

test("update actions keep refusal explanatory and require no hidden apply", () => {
  assert.deepEqual(UPDATE_HEADERS, { "x-sure-term": "1" });
  const refused = updateActionView(
    {
      ok: false,
      code: "E_UPDATE_SOURCE_CHECKOUT",
      error: "This host runs from source; start the new build manually.",
    },
    "apply",
  );
  assert.equal(refused.status, "refused");
  assert.equal(refused.restarting, false);
  assert.match(refused.message, /start the new build manually/);

  const applied = updateActionView({ ok: true, restarting: true }, "apply");
  assert.equal(applied.status, "ok");
  assert.equal(applied.restarting, true);
  assert.equal(updateActionView({ ok: false, code: "E_UPDATE_CHECKSUM", error: "bad" }, "download").status, "error");
});

test("sessions parse only the documented, non-sensitive fields", () => {
  const sessions = parseSessions({
    sessions: [
      {
        id: "ses_1",
        kind: "ssh",
        hostId: 7,
        hostName: "prod",
        title: "prod",
        state: "detached",
        exitCode: null,
        attachedSocketId: "ws_secret",
        paneId: null,
        geometry: {
          mode: "fixed",
          cols: 80,
          rows: 24,
          fontScale: "none",
          minFontPx: 10,
          resizable: true,
        },
        activeBuffer: "normal",
        createdAt: "2026-01-01T00:00:00.000Z",
        lastActivityAt: "2026-01-01T00:00:01.000Z",
        detachedAt: "2026-01-01T00:00:02.000Z",
      },
      { id: "broken" },
    ],
  });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].id, "ses_1");
  assert.equal(sessions[0].state, "detached");
  assert.equal(sessions[0].paneId, null);
  assert.equal(sessions[0].geometry.cols, 80);
  assert.equal(JSON.stringify(sessions).includes("ws_secret"), false);
  assert.equal(JSON.stringify(sessions).includes("attachedSocketId"), false);
});

test("host settings parse camelCase and map back to canonical dot keys", () => {
  const parsed = parseHostSettings({
    settings: {
      detachedIdleTtlSeconds: 3600,
      maxDetachedSessions: 4,
      approvalOnDetach: "cancel",
      geometryMode: "fixed",
      geometryCols: 132,
      geometryRows: 43,
      geometryFontScale: "fit-floor",
      geometryMinFontPx: 12,
    },
    entries: [],
  });
  assert.deepEqual(parsed, {
    detachedIdleTtlSeconds: 3600,
    maxDetachedSessions: 4,
    approvalOnDetach: "cancel",
    geometryMode: "fixed",
    geometryCols: 132,
    geometryRows: 43,
    geometryFontScale: "fit-floor",
    geometryMinFontPx: 12,
  });
  assert.deepEqual(parseHostSettings(null), DEFAULT_HOST_SETTINGS);
  assert.deepEqual(toHostSettingsPayload(parsed), {
    "session.detachedIdleTtlSeconds": 3600,
    "session.maxDetachedSessions": 4,
    "session.approvalOnDetach": "cancel",
    "terminal.geometry.mode": "fixed",
    "terminal.geometry.cols": 132,
    "terminal.geometry.rows": 43,
    "terminal.geometry.fontScale": "fit-floor",
    "terminal.geometry.minFontPx": 12,
  });
  assert.deepEqual(toHostSettingsPayload({ maxDetachedSessions: 2 }), {
    "session.maxDetachedSessions": 2,
  });
});

test("host geometry profiles parse strictly", () => {
  assert.deepEqual(
    parseHostGeometry({
      mode: "fixed",
      cols: 80,
      rows: 24,
      fontScale: "none",
      minFontPx: 10,
    }),
    { mode: "fixed", cols: 80, rows: 24, fontScale: "none", minFontPx: 10 },
  );
  assert.equal(parseHostGeometry({ mode: "fixed" }), null);
  assert.equal(parseHostGeometry(null), null);
});

test("terminal error codes map to actionable messages", () => {
  assert.match(terminalErrorMessage("E_PTY_NOT_RESIZABLE", "x"), /cannot be resized/);
  assert.match(terminalErrorMessage("E_BUFFER_ALT_SCREEN", "x"), /full-screen app/);
  assert.match(terminalErrorMessage("E_SESSION_LIMIT", "x"), /detached-session limit/);
  assert.equal(terminalErrorMessage(null, "fallback"), "fallback");
});
