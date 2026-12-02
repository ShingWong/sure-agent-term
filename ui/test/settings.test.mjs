// SPDX-License-Identifier: MIT
// Settings/approval/updater state: non-sensitive parsing, the approval badge,
// E_CONFIRM as pending rather than an error, and explanatory update states.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  EMPTY_UPDATE_VIEW,
  SETTINGS_SECTIONS,
  UPDATE_HEADERS,
  approvalBadge,
  approvalLabel,
  isSettingsSection,
  parseApprovals,
  parseGroups,
  parseHosts,
  parseKeys,
  parseScriptlets,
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
    ["theme", "clipboard", "scriptlets", "hosts", "keys", "updates"],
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
        pane: 2,
        name: "Deploy check",
        createdAt: "2026-01-01T00:00:00.000Z",
        body: BODY,
        extra: "ignored",
      },
      { id: "broken" },
      null,
    ],
  });
  assert.equal(approvals.length, 1);
  assert.deepEqual(Object.keys(approvals[0]).sort(), [
    "createdAt",
    "id",
    "name",
    "pane",
    "scriptletId",
  ]);
  assert.equal(JSON.stringify(approvals).includes(BODY), false);
  assert.equal(approvalBadge(approvals), 1);
  assert.equal(approvalLabel(approvals[0]), "Deploy check — pane 2");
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
    { id: 1, name: "lab", kind: "ssh", address: "127.0.0.1", port: 22, username: "dev" },
  ]);
  assert.deepEqual(parseGroups({ groups: [{ id: 2, name: "ops" }, { name: "missing id" }] }), [
    { id: 2, name: "ops" },
  ]);
  const keys = parseKeys({ keys: [{ name: "api", masked: "••••••", value: "hidden" }] });
  assert.deepEqual(keys, [{ name: "api", masked: "••••••" }]);
  assert.equal(JSON.stringify(keys).includes("hidden"), false);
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
    asset: { build: "build-2", size: 10, sha256: "a".repeat(64) },
  });
  assert.equal(ready.status, "ready");
  assert.equal(ready.configured, true);
  assert.equal(ready.available, true);
  assert.equal(ready.latest, "build-2");
  assert.equal(JSON.stringify(ready).includes("sha256"), false);
  assert.match(updateSummary(ready), /latest build-2/);

  const unconfigured = updateView({
    ok: false,
    code: "E_UPDATE_CONFIG",
    error: "no update URL is configured (set SURE_TERM_UPDATE_URL)",
  });
  assert.equal(unconfigured.status, "unconfigured");
  assert.equal(unconfigured.configured, false);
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
