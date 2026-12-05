// SPDX-License-Identifier: MIT
// TermStore behaviour: schema, CRUD, grouping, settings and file modes.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { TermStore } from "../dist/index.js";

function home(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-term-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("creates the forward-only schema and restrictive file modes", (t) => {
  const dir = home(t);
  const store = new TermStore({ home: dir });
  t.after(() => store.close());

  const db = new DatabaseSync(store.path);
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map((row) => row.name);
  const version = db.prepare("PRAGMA user_version").get().user_version;
  db.close();

  assert.deepEqual(tables, ["group_hosts", "groups", "hosts", "scriptlets", "secrets", "settings"]);
  assert.equal(version, 2);
  if (process.platform !== "win32") {
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(store.path).mode & 0o777, 0o600);
  }
});

test("reopening applies the idempotent schema and keeps rows", (t) => {
  const dir = home(t);
  const first = new TermStore({ home: dir });
  first.settings.set("theme", "crt");
  const host = first.hosts.add({
    name: "local",
    kind: "local",
    address: "127.0.0.1",
    port: 22,
    username: "dev",
  });
  first.close();

  const second = new TermStore({ home: dir });
  t.after(() => second.close());
  assert.equal(second.settings.get("theme"), "crt");
  assert.deepEqual(second.hosts.get(host.id), host);
});

test("hosts add/list/get/remove", (t) => {
  const store = new TermStore({ home: home(t) });
  t.after(() => store.close());

  const one = store.hosts.add({
    name: "alpha",
    kind: "ssh",
    address: "example.invalid",
    port: 2222,
    username: "dev",
  });
  const two = store.hosts.add({
    name: "beta",
    kind: "local",
    address: "127.0.0.1",
    port: 1,
    username: "dev",
  });

  assert.deepEqual(store.hosts.list().map((item) => item.name), ["alpha", "beta"]);
  assert.equal(store.hosts.get(one.id).username, "dev");
  assert.equal(store.hosts.get(99999), null);
  assert.equal(store.hosts.remove(two.id), true);
  assert.equal(store.hosts.remove(two.id), false);
  assert.deepEqual(store.hosts.list().map((item) => item.name), ["alpha"]);
});

test("groups attach and detach hosts with foreign-key cleanup", (t) => {
  const store = new TermStore({ home: home(t) });
  t.after(() => store.close());

  const group = store.groups.add("lab");
  const second = store.groups.add("other");
  const host = store.hosts.add({
    name: "alpha",
    kind: "ssh",
    address: "example.invalid",
    port: 22,
    username: "dev",
  });
  assert.deepEqual(store.groups.list().map((item) => item.name), ["lab", "other"]);

  store.groups.addHost(group.id, host.id);
  assert.deepEqual(store.groups.listHosts(group.id), [host]);
  assert.deepEqual(store.groups.listHosts(second.id), []);
  assert.equal(store.groups.removeHost(group.id, host.id), true);
  assert.equal(store.groups.removeHost(group.id, host.id), false);
  assert.deepEqual(store.groups.listHosts(group.id), []);

  store.groups.addHost(group.id, host.id);
  store.hosts.remove(host.id);
  assert.deepEqual(store.groups.listHosts(group.id), []);
});

test("secrets store opaque fields and support delete/list", (t) => {
  const store = new TermStore({ home: home(t) });
  t.after(() => store.close());

  const record = store.secrets.put("ssh-alpha", "Y2lwaGVy", "aXY=", "dGFn");
  assert.equal(record.name, "ssh-alpha");
  assert.equal(store.secrets.get("ssh-alpha").ciphertext, "Y2lwaGVy");
  store.secrets.put("ssh-beta", "b3RoZXI=", "aXYy", "dGFnMg==");
  assert.deepEqual(store.secrets.list().map((item) => item.name), ["ssh-alpha", "ssh-beta"]);

  const updated = store.secrets.put("ssh-alpha", "bmV3", "aXYz", "dGFnMw==");
  assert.equal(updated.ciphertext, "bmV3");
  assert.deepEqual(store.secrets.list().map((item) => item.name), ["ssh-alpha", "ssh-beta"]);

  assert.equal(store.secrets.delete("ssh-alpha"), true);
  assert.equal(store.secrets.delete("ssh-alpha"), false);
  assert.deepEqual(store.secrets.list().map((item) => item.name), ["ssh-beta"]);
});

test("scriptlets and settings round-trip", (t) => {
  const store = new TermStore({ home: home(t) });
  t.after(() => store.close());

  const scriptlet = store.scriptlets.add({
    name: "deploy",
    mode: "semi-auto",
    body: "printf deploy\n",
  });
  const second = store.scriptlets.add("inspect", "auto", "printf inspect\n");
  assert.deepEqual(store.scriptlets.list().map((item) => item.name), ["deploy", "inspect"]);
  assert.equal(store.scriptlets.list()[0].body, "printf deploy\n");
  assert.equal(store.scriptlets.remove(scriptlet.id), true);
  assert.equal(store.scriptlets.remove(scriptlet.id), false);
  assert.equal(store.scriptlets.remove(second.id), true);
  assert.deepEqual(store.scriptlets.list(), []);

  assert.equal(store.settings.get("missing"), null);
  store.settings.set("term", "xterm-256color");
  store.settings.set("term", "screen-256color");
  assert.equal(store.settings.get("term"), "screen-256color");
});

test("rejects invalid input with stable codes", (t) => {
  const store = new TermStore({ home: home(t) });
  t.after(() => store.close());

  assert.throws(
    () => store.hosts.add({ name: "", kind: "local", address: "127.0.0.1", port: 1, username: "x" }),
    (error) => error.code === "E_STORE_INVALID",
  );
  assert.throws(
    () => store.hosts.add({ name: "x", kind: "local", address: "127.0.0.1", port: 0, username: "x" }),
    (error) => error.code === "E_STORE_INVALID",
  );
  store.hosts.add({ name: "x", kind: "local", address: "127.0.0.1", port: 1, username: "x" });
  assert.throws(
    () => store.hosts.add({ name: "x", kind: "local", address: "127.0.0.1", port: 2, username: "x" }),
    (error) => error.code === "E_STORE_CONFLICT",
  );
});

test("migrates a v1 hosts table forward with nullable geometry", (t) => {
  const dir = home(t);
  const db = new DatabaseSync(join(dir, "sure.db"));
  db.exec(`
    CREATE TABLE hosts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      address TEXT NOT NULL,
      port INTEGER NOT NULL,
      username TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;
    INSERT INTO hosts (name, kind, address, port, username, created_at)
      VALUES ('legacy', 'local', '127.0.0.1', 22, 'dev', '2026-01-01T00:00:00.000Z');
    PRAGMA user_version = 1;
  `);
  db.close();

  const store = new TermStore({ home: dir });
  try {
    const host = store.hosts.get(1);
    assert.equal(host.name, "legacy");
    assert.equal(host.geometry, null);
    const probe = new DatabaseSync(join(dir, "sure.db"));
    try {
      const columns = probe.prepare("PRAGMA table_info(hosts)").all().map((row) => row.name);
      assert.equal(columns.includes("geometry_json"), true);
      assert.equal(probe.prepare("PRAGMA user_version").get().user_version, 2);
    } finally {
      probe.close();
    }
  } finally {
    store.close();
  }
});
