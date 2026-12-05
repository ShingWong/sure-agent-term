// SPDX-License-Identifier: MIT
// Host server behaviour: login/401/cookie session, hosts/groups/scriptlets,
// vault keys without plaintext, Origin and cookie checks on the relay,
// authenticated WebSocket traffic, fence 409, resize/group, pane cleanup,
// buffer bounds and no secret in responses or logs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WebSocket } from "ws";

import { startHostServer, ApprovalStore, TermAuth, TermStore, Vault, readRuntimeFile } from "../dist/index.js";

const EMAIL = "admin@example.com";
const PASSWORD = ["Local", "Admin", "1"].join("");
const WRONG_PASSWORD = `${PASSWORD}-wrong`;
const SECRET = ["top", "secret", "value", "123"].join("-");

class FakeHandle {
  constructor(pid = 4100) {
    this.pid = pid;
    this.data = new Set();
    this.exit = new Set();
    this.writes = [];
    this.resizes = [];
    this.kills = [];
    this.exited = false;
  }

  write(bytes) {
    if (this.exited) throw Object.assign(new Error("closed"), { code: "E_PTY_CLOSED" });
    this.writes.push(Buffer.from(bytes));
  }

  resize(cols, rows) {
    this.resizes.push([cols, rows]);
  }

  kill(signal = "SIGTERM") {
    if (this.exited) return;
    this.kills.push(signal);
    this.emitExit(0, null);
  }

  onData(listener) {
    this.data.add(listener);
    return () => this.data.delete(listener);
  }

  onExit(listener) {
    this.exit.add(listener);
    return () => this.exit.delete(listener);
  }

  emitData(value) {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
    for (const listener of [...this.data]) listener(bytes);
  }

  emitExit(exitCode, signal) {
    if (this.exited) return;
    this.exited = true;
    for (const listener of [...this.exit]) listener(exitCode, signal);
    this.exit.clear();
  }
}

class FakePtyPort {
  constructor() {
    this.spawned = [];
    this.handles = [];
  }

  async available() {
    return true;
  }

  async spawn(options) {
    this.spawned.push(options);
    const handle = new FakeHandle(4100 + this.handles.length);
    this.handles.push(handle);
    return handle;
  }
}

class FakeSshPort {
  constructor() {
    this.connections = [];
  }

  async connect(options) {
    const stream = new FakeHandle(5100 + this.connections.length);
    const session = {
      id: `fake-ssh-${this.connections.length}`,
      write: (bytes) => stream.write(bytes),
      resize: (cols, rows) => stream.resize(cols, rows),
      close: async () => stream.kill("SIGTERM"),
      onData: (listener) => stream.onData(listener),
      onExit: (listener) => stream.onExit((code) => listener(String(code))),
    };
    this.connections.push({ options, session, stream });
    return session;
  }
}

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "sure-term-server-"));
  const uiDir = join(home, "ui");
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>fixture</title>");
  const store = new TermStore({ home });
  const vault = new Vault(store);
  const pty = new FakePtyPort();
  const ssh = new FakeSshPort();
  const approvals = new ApprovalStore();
  const logs = [];
  t.after(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, uiDir, store, vault, pty, ssh, approvals, logs };
}

async function start(t, parts) {
  const auth = await TermAuth.create({
    env: { SURE_TERM_ADMIN_EMAIL: EMAIL, SURE_TERM_ADMIN_PASSWORD: PASSWORD },
  });
  const server = await startHostServer({
    uiDir: parts.uiDir,
    home: parts.home,
    store: parts.store,
    vault: parts.vault,
    pty: parts.pty,
    ssh: parts.ssh,
    auth,
    approvals: parts.approvals,
    port: 0,
    noOpen: true,
    log: (message) => parts.logs.push(message),
  });
  t.after(async () => {
    await server.close();
  });
  return server;
}

function base(server) {
  return server.uiUrl.replace(/\/$/, "");
}

async function api(server, path, options = {}) {
  const headers = { "x-sure-term": "1" };
  if (options.cookie) headers.cookie = options.cookie;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${base(server)}${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text.length === 0 ? null : JSON.parse(text);
  } catch {
    json = null;
  }
  return {
    status: response.status,
    headers: response.headers,
    text,
    json,
    cookie: (response.headers.getSetCookie?.() ?? [])[0],
  };
}

async function login(server) {
  const response = await api(server, "/api/auth/login", {
    method: "POST",
    body: { email: EMAIL, password: PASSWORD },
  });
  assert.equal(response.status, 200);
  return response.cookie.split(";")[0];
}

class Client {
  constructor(ws) {
    this.ws = ws;
    this.messages = [];
    this.waiters = [];
    ws.on("message", (data, isBinary) => {
      const value = isBinary ? Buffer.from(data) : data.toString("utf8");
      this.messages.push(value);
      this.#flush();
    });
    ws.on("close", () => {
      for (const waiter of this.waiters.splice(0)) waiter.reject(new Error("socket closed"));
    });
  }

  #flush() {
    for (const waiter of [...this.waiters]) {
      const index = this.messages.findIndex(waiter.predicate);
      if (index >= 0) {
        const [value] = this.messages.splice(index, 1);
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        waiter.resolve(value);
      }
    }
  }

  next(predicate, timeoutMs = 2000) {
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject };
      this.waiters.push(waiter);
      this.#flush();
      setTimeout(() => {
        const at = this.waiters.indexOf(waiter);
        if (at >= 0) {
          this.waiters.splice(at, 1);
          reject(new Error("timed out waiting for a websocket message"));
        }
      }, timeoutMs);
    });
  }

  json(predicate, timeoutMs) {
    return this.next((value) => {
      if (typeof value !== "string") return false;
      try {
        return predicate(JSON.parse(value));
      } catch {
        return false;
      }
    }, timeoutMs).then((value) => JSON.parse(value));
  }

  binary(predicate = () => true, timeoutMs) {
    return this.next(
      (value) => Buffer.isBuffer(value) && predicate(value),
      timeoutMs,
    );
  }
}

function openClient(server, cookie, origin, host) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(server.relayUrl, {
      headers: { cookie, ...(host === undefined ? {} : { host }) },
      ...(origin === undefined ? {} : { origin }),
    });
    ws.once("open", () => resolve(new Client(ws)));
    ws.once("error", reject);
  });
}

function rejectedStatus(url, options) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    ws.once("unexpected-response", (_req, response) => {
      const status = response.statusCode;
      ws.terminate();
      resolve(status);
    });
    ws.once("open", () => {
      ws.terminate();
      reject(new Error("the upgrade unexpectedly succeeded"));
    });
    ws.once("error", () => {
      // `unexpected-response` is the expected path; ignore the socket error.
    });
    setTimeout(() => reject(new Error("timed out waiting for a rejected upgrade")), 2000);
  });
}

/** Raw HTTP request; `Host` is a forbidden header in fetch, so tests use this. */
function rawHttp(port, path, options = {}) {
  return new Promise((resolve, reject) => {
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    const headers = { ...options.headers };
    if (body !== undefined) headers["content-length"] = Buffer.byteLength(body);
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        setHost: options.setHost ?? true,
        headers,
      },
      (response) => {
        response.resume();
        response.on("end", () => {
          resolve({
            status: response.statusCode,
            cookie: (response.headers["set-cookie"] ?? [])[0]?.split(";")[0],
          });
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function rawLogin(server, host, origin) {
  return rawHttp(Number(new URL(server.uiUrl).port), "/api/auth/login", {
    method: "POST",
    setHost: host !== undefined,
    headers: {
      ...(host === undefined ? {} : { host }),
      ...(origin === undefined ? {} : { origin }),
      "x-sure-term": "1",
      "content-type": "application/json",
    },
    body: { email: EMAIL, password: PASSWORD },
  });
}

test("refuses a non-loopback bind before opening the store", async (t) => {
  const parts = fixture(t);
  await assert.rejects(
    startHostServer({ home: parts.home, uiDir: parts.uiDir, host: "0.0.0.0" }),
    (error) => error.code === "E_HOST_BIND" && /non-loopback/.test(error.message),
  );
});

test("health is public, login sets an HttpOnly cookie and 401s are JSON", async (t) => {
  const parts = fixture(t);
  const server = await start(t, parts);

  const health = await api(server, "/api/health");
  assert.equal(health.status, 200);
  assert.equal(health.json.status, "ok");
  assert.equal(health.text.includes("token"), false);

  const anonymous = await api(server, "/api/hosts");
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.json.code, "E_AUTH_DENIED");
  assert.equal(anonymous.json.details.adminConfigured, true);
  assert.equal(anonymous.headers.get("www-authenticate"), null);

  const wrong = await api(server, "/api/auth/login", {
    method: "POST",
    body: { email: EMAIL, password: WRONG_PASSWORD },
  });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.json.code, "E_AUTH_DENIED");
  assert.equal(wrong.json.details.adminConfigured, true);
  assert.equal(wrong.text.includes(WRONG_PASSWORD), false);

  const ok = await api(server, "/api/auth/login", {
    method: "POST",
    body: { email: EMAIL, password: PASSWORD },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.identity.metadata.email, EMAIL);
  assert.equal(ok.text.includes("token"), false);
  assert.equal(ok.text.includes(PASSWORD), false);
  assert.match(ok.cookie, /sure_term_session=/);
  assert.match(ok.cookie, /HttpOnly/);
  assert.match(ok.cookie, /SameSite=Lax/);

  const cookie = ok.cookie.split(";")[0];
  const session = await api(server, "/api/auth/session", { cookie });
  assert.equal(session.status, 200);
  assert.equal(session.json.identity.metadata.email, EMAIL);
  assert.equal(session.text.includes("token"), false);

  const hosts = await api(server, "/api/hosts", { cookie });
  assert.equal(hosts.status, 200);
  assert.deepEqual(hosts.json.hosts, []);

  const logout = await api(server, "/api/auth/logout", { method: "POST", cookie });
  assert.equal(logout.status, 200);
  assert.match(logout.cookie, /Max-Age=0/);
  const after = await api(server, "/api/auth/session", { cookie });
  assert.equal(after.status, 401);

  for (const line of parts.logs) {
    assert.equal(line.includes(PASSWORD), false);
    assert.equal(line.includes(EMAIL), false);
  }
});

test("config is authenticated and reports the relay, version and core ABI", async (t) => {
  const parts = fixture(t);
  const server = await start(t, parts);

  const anonymous = await api(server, "/api/config");
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.json.code, "E_AUTH_DENIED");

  const cookie = await login(server);
  const config = await api(server, "/api/config", { cookie });
  assert.equal(config.status, 200);
  assert.equal(config.json.uiUrl, server.uiUrl);
  assert.equal(config.json.relayUrl, server.relayUrl);
  assert.equal(config.json.version, "0.4.1");
  assert.equal(typeof config.json.build, "string");
  assert.equal(config.json.coreAbi, 1);
  assert.equal(config.text.includes("token"), false);
});

test("login reports a missing local admin instead of looking like a bad password", async (t) => {
  const parts = fixture(t);
  const auth = await TermAuth.create({ env: {} });
  const server = await startHostServer({
    uiDir: parts.uiDir,
    home: parts.home,
    store: parts.store,
    vault: parts.vault,
    pty: parts.pty,
    ssh: parts.ssh,
    auth,
    port: 0,
    noOpen: true,
    log: (message) => parts.logs.push(message),
  });
  t.after(async () => {
    await server.close();
  });

  const response = await api(server, "/api/auth/login", {
    method: "POST",
    body: { email: EMAIL, password: PASSWORD },
  });
  assert.equal(response.status, 401);
  assert.equal(response.json.code, "E_AUTH_DENIED");
  assert.equal(response.json.details.adminConfigured, false);
  assert.match(response.json.message, /SURE_TERM_ADMIN_EMAIL/);
  assert.equal(response.text.includes(PASSWORD), false);

  const session = await api(server, "/api/auth/session");
  assert.equal(session.status, 401);
  assert.equal(session.json.details.adminConfigured, false);
});

test("hosts, groups and scriptlets validate input and never interpolate SQL", async (t) => {
  const parts = fixture(t);
  const server = await start(t, parts);
  const cookie = await login(server);

  const created = await api(server, "/api/hosts", {
    method: "POST",
    cookie,
    body: { name: "dev", kind: "ssh", address: "127.0.0.1", port: 22, username: "dev" },
  });
  assert.equal(created.status, 201);
  const hostId = created.json.host.id;

  const duplicate = await api(server, "/api/hosts", {
    method: "POST",
    cookie,
    body: { name: "dev", kind: "ssh", address: "127.0.0.1", port: 22, username: "dev" },
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.json.code, "E_STORE_CONFLICT");

  const invalid = await api(server, "/api/hosts", {
    method: "POST",
    cookie,
    body: { name: "bad", kind: "ssh", address: "127.0.0.1", port: 0, username: "dev" },
  });
  assert.equal(invalid.status, 400);

  const quoted = await api(server, "/api/hosts", {
    method: "POST",
    cookie,
    body: {
      name: "quote'; DROP TABLE hosts; --",
      kind: "ssh",
      address: "127.0.0.1",
      port: 22,
      username: "dev",
    },
  });
  assert.equal(quoted.status, 201);
  const listed = await api(server, "/api/hosts", { cookie });
  assert.equal(listed.json.hosts.length, 2);

  const group = await api(server, "/api/groups", {
    method: "POST",
    cookie,
    body: { name: "lab" },
  });
  assert.equal(group.status, 201);
  const groupId = group.json.group.id;
  const added = await api(server, `/api/groups/${groupId}/hosts`, {
    method: "POST",
    cookie,
    body: { hostId },
  });
  assert.equal(added.status, 200);
  const members = await api(server, `/api/groups/${groupId}/hosts`, { cookie });
  assert.deepEqual(members.json.hosts.map((host) => host.id), [hostId]);
  const removed = await api(server, `/api/groups/${groupId}/hosts/${hostId}`, {
    method: "DELETE",
    cookie,
  });
  assert.equal(removed.status, 200);

  const scriptlet = await api(server, "/api/scriptlets", {
    method: "POST",
    cookie,
    body: { name: "build", mode: "semi-auto", body: "npm test" },
  });
  assert.equal(scriptlet.status, 201);
  const scripts = await api(server, "/api/scriptlets", { cookie });
  assert.deepEqual(scripts.json.scriptlets.map((item) => item.name), ["build"]);

  const gone = await api(server, `/api/hosts/${hostId}`, { method: "DELETE", cookie });
  assert.equal(gone.status, 200);
  const missing = await api(server, `/api/hosts/${hostId}`, { method: "DELETE", cookie });
  assert.equal(missing.status, 404);
});

test("saved host geometry is stored, listed and inherited by new sessions", async (t) => {
  const parts = fixture(t);
  const server = await start(t, parts);
  const cookie = await login(server);

  const geometry = {
    mode: "fixed",
    cols: 132,
    rows: 43,
    fontScale: "fit-floor",
    minFontPx: 12,
  };
  const created = await api(server, "/api/hosts", {
    method: "POST",
    cookie,
    body: {
      name: "geometry-host",
      kind: "local",
      address: "127.0.0.1",
      port: 22,
      username: "dev",
      geometry,
    },
  });
  assert.equal(created.status, 201);
  assert.deepEqual(created.json.host.geometry, geometry);

  const listed = await api(server, "/api/hosts", { cookie });
  assert.deepEqual(listed.json.hosts[0].geometry, geometry);

  const session = await api(server, "/api/sessions", {
    method: "POST",
    cookie,
    body: { kind: "local", hostId: created.json.host.id },
  });
  assert.equal(session.status, 201);
  assert.deepEqual(
    {
      mode: session.json.session.geometry.mode,
      cols: session.json.session.geometry.cols,
      rows: session.json.session.geometry.rows,
      fontScale: session.json.session.geometry.fontScale,
      minFontPx: session.json.session.geometry.minFontPx,
    },
    geometry,
  );

  const invalid = await api(server, "/api/hosts", {
    method: "POST",
    cookie,
    body: {
      name: "bad-geometry",
      kind: "local",
      address: "127.0.0.1",
      port: 22,
      username: "dev",
      geometry: { ...geometry, cols: 1 },
    },
  });
  assert.equal(invalid.status, 400);
});

test("pane ids recycle within 1..255 and a huge chunk does not crash the host", async (t) => {
  const parts = fixture(t);
  const server = await start(t, parts);
  const cookie = await login(server);
  const origin = `http://127.0.0.1:${server.uiPort}`;
  const client = await openClient(server, cookie, origin);
  t.after(() => client.ws.terminate());

  const ids = new Set();
  for (let index = 0; index < 260; index += 1) {
    const created = await api(server, "/api/panes", {
      method: "POST",
      cookie,
      body: { kind: "local", cols: 80, rows: 24 },
    });
    assert.equal(created.status, 201);
    const id = created.json.pane.id;
    assert.ok(Number.isInteger(id) && id >= 1 && id <= 255, `pane id ${id}`);
    ids.add(id);
    assert.equal(ids.size <= 255, true);
    const closed = await api(server, `/api/panes/${id}`, { method: "DELETE", cookie });
    assert.equal(closed.status, 200);
  }
  assert.equal(ids.size, 1, "closing the only pane reuses id 1 instead of overflowing");

  const created = await api(server, "/api/panes", {
    method: "POST",
    cookie,
    body: { kind: "local", cols: 80, rows: 24 },
  });
  const paneId = created.json.pane.id;
  const handle = parts.pty.handles.at(-1);
  client.ws.send(JSON.stringify({ type: "write", pane: paneId, seq: 1, b64: "" }));
  await client.json((message) => message.type === "status" && typeof message.socket === "string");

  // The PTY can emit an arbitrarily large burst; the host must chunk it and
  // stay alive rather than throwing E_FRAME_INVALID out of onData.
  handle.emitData("x".repeat(1_200_000));
  await new Promise((resolve) => setTimeout(resolve, 100));
  const health = await api(server, "/api/health");
  assert.equal(health.status, 200);
  const panes = await api(server, "/api/panes", { cookie });
  assert.equal(panes.json.panes.length, 1);
});

test("SSH panes expose their saved host identity", async (t) => {
  const parts = fixture(t);
  const server = await start(t, parts);
  const cookie = await login(server);

  const createdHost = await api(server, "/api/hosts", {
    method: "POST",
    cookie,
    body: {
      name: "edge",
      kind: "ssh",
      address: "127.0.0.1",
      port: 2222,
      username: "dev",
    },
  });
  assert.equal(createdHost.status, 201);
  const hostId = createdHost.json.host.id;
  // The host now refuses to guess when the vault is locked; unlock it first.
  await parts.vault.unlock("test-passphrase");

  const created = await api(server, "/api/panes", {
    method: "POST",
    cookie,
    body: { kind: "ssh", hostId, cols: 90, rows: 30 },
  });
  assert.equal(created.status, 201);
  assert.deepEqual(created.json.pane, {
    id: 1,
    kind: "ssh",
    hostId,
    hostName: "edge",
    cols: 90,
    rows: 30,
    alive: true,
  });
  assert.equal(parts.ssh.connections.length, 1);
  assert.equal(parts.ssh.connections[0].options.host, "127.0.0.1");
  assert.equal(parts.ssh.connections[0].options.port, 2222);
  assert.equal(parts.ssh.connections[0].options.username, "dev");

  const list = await api(server, "/api/panes", { cookie });
  assert.deepEqual(list.json.panes, [
    { id: 1, kind: "ssh", hostId, hostName: "edge", cols: 90, rows: 30, alive: true },
  ]);
  const closed = await api(server, "/api/panes/1", { method: "DELETE", cookie });
  assert.equal(closed.status, 200);
});

test("logout revokes relay sockets and closes their panes", async (t) => {
  const parts = fixture(t);
  const server = await start(t, parts);
  const cookie = await login(server);
  const origin = `http://127.0.0.1:${server.uiPort}`;
  const client = await openClient(server, cookie, origin);
  t.after(() => client.ws.terminate());

  const created = await api(server, "/api/panes", {
    method: "POST",
    cookie,
    body: { kind: "local", cols: 80, rows: 24 },
  });
  assert.equal(created.status, 201);
  client.ws.send(JSON.stringify({ type: "hello" }));
  await client.json((message) => message.type === "status" && typeof message.socket === "string");

  const logout = await api(server, "/api/auth/logout", { method: "POST", cookie });
  assert.equal(logout.status, 200);
  const revoked = await client.json((message) => message.code === "E_AUTH_DENIED");
  assert.equal(revoked.status, 401);

  const fresh = await login(server);
  const panes = await api(server, "/api/panes", { cookie: fresh });
  assert.deepEqual(panes.json.panes, []);
});

test("mutating API routes require CSRF headers, JSON and the loopback Host", async (t) => {
  const parts = fixture(t);
  const server = await start(t, parts);
  const cookie = await login(server);
  const body = JSON.stringify({ kind: "local", cols: 80, rows: 24 });

  const missingHeader = await fetch(`${base(server)}/api/panes`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body,
  });
  assert.equal(missingHeader.status, 403);
  assert.equal((await missingHeader.json()).code, "E_HTTP_FORBIDDEN");

  const textPlain = await fetch(`${base(server)}/api/panes`, {
    method: "POST",
    headers: { cookie, "x-sure-term": "1", "content-type": "text/plain" },
    body,
  });
  assert.equal(textPlain.status, 403);

  const foreignOrigin = await fetch(`${base(server)}/api/panes`, {
    method: "POST",
    headers: {
      cookie,
      "x-sure-term": "1",
      "content-type": "application/json",
      origin: "http://evil.example:9999",
    },
    body,
  });
  assert.equal(foreignOrigin.status, 403);

  // Node fetch overrides Host from the URL; use a raw request to prove the
  // DNS-rebinding guard sees a foreign Host.
  const foreignHost = await new Promise((resolvePromise, reject) => {
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port: server.uiPort,
        path: "/api/panes",
        method: "POST",
        headers: {
          cookie,
          "x-sure-term": "1",
          "content-type": "application/json",
          host: "evil.example",
          "content-length": Buffer.byteLength(body),
        },
      },
      (response) => {
        let text = "";
        response.on("data", (chunk) => {
          text += chunk;
        });
        response.on("end", () => resolvePromise({ status: response.statusCode, body: text }));
      },
    );
    request.on("error", reject);
    request.end(body);
  });
  assert.equal(foreignHost.status, 403);

  const allowed = await api(server, "/api/panes", {
    method: "POST",
    cookie,
    body: { kind: "local", cols: 80, rows: 24 },
  });
  assert.equal(allowed.status, 201);
});

test("vault keys never return plaintext and stay locked until unlocked", async (t) => {
  const parts = fixture(t);
  const server = await start(t, parts);
  const cookie = await login(server);

  const locked = await api(server, "/api/keys", { cookie });
  assert.equal(locked.status, 423);
  assert.equal(locked.json.code, "E_VAULT_LOCKED");

  const unlocked = await api(server, "/api/vault/unlock", {
    method: "POST",
    cookie,
    body: { passphrase: "correct horse battery staple" },
  });
  assert.equal(unlocked.status, 200);
  assert.equal(unlocked.json.unlocked, true);

  assert.equal((await api(server, "/api/vault/lock", { method: "POST", cookie })).status, 200);
  const wrong = await api(server, "/api/vault/unlock", {
    method: "POST",
    cookie,
    body: { passphrase: "wrong-passphrase" },
  });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.json.code, "E_VAULT_DECRYPT");
  assert.equal(
    (await api(server, "/api/vault/unlock", {
      method: "POST",
      cookie,
      body: { passphrase: "correct horse battery staple" },
    })).status,
    200,
  );

  const stored = await api(server, "/api/keys/api-token", {
    method: "PUT",
    cookie,
    body: { value: SECRET },
  });
  assert.equal(stored.status, 200);
  assert.equal(stored.text.includes(SECRET), false);

  const keys = await api(server, "/api/keys", { cookie });
  assert.equal(keys.status, 200);
  assert.deepEqual(keys.json.keys.map((key) => key.name), ["api-token"]);
  assert.equal(keys.json.keys[0].value, null);
  assert.equal(keys.text.includes(SECRET), false);

  const record = parts.store.secrets.get("api-token");
  assert.equal(record.ciphertext.includes(SECRET), false);
  const raw = JSON.stringify(record);
  assert.equal(raw.includes(SECRET), false);

  const lockedAgain = await api(server, "/api/vault/lock", { method: "POST", cookie });
  assert.equal(lockedAgain.status, 200);
  const after = await api(server, "/api/keys", { cookie });
  assert.equal(after.status, 423);

  for (const line of parts.logs) {
    assert.equal(line.includes(SECRET), false);
    assert.equal(line.includes("correct horse battery staple"), false);
  }
});

test("the relay rejects missing/foreign origins and missing sessions", async (t) => {
  const parts = fixture(t);
  const server = await start(t, parts);
  const cookie = await login(server);
  const origin = `http://127.0.0.1:${server.uiPort}`;

  assert.equal(await rejectedStatus(server.relayUrl, { headers: { cookie } }), 403);
  assert.equal(
    await rejectedStatus(server.relayUrl, {
      headers: { cookie },
      origin: "http://evil.example:9999",
    }),
    403,
  );
  assert.equal(
    await rejectedStatus(server.relayUrl, { origin }),
    401,
  );

  const client = await openClient(server, cookie, origin);
  await client.ws.close();
});

test("SURE_TERM_ALLOWED_ORIGINS extends the origin allow list", async (t) => {
  const previous = process.env.SURE_TERM_ALLOWED_ORIGINS;
  process.env.SURE_TERM_ALLOWED_ORIGINS = "http://allowed.example:3210";
  t.after(() => {
    if (previous === undefined) delete process.env.SURE_TERM_ALLOWED_ORIGINS;
    else process.env.SURE_TERM_ALLOWED_ORIGINS = previous;
  });

  const parts = fixture(t);
  const server = await start(t, parts);
  const cookie = await login(server);
  const client = await openClient(server, cookie, "http://allowed.example:3210");
  await client.ws.close();

  assert.equal(
    await rejectedStatus(server.relayUrl, {
      headers: { cookie },
      origin: "http://other.example:3210",
    }),
    403,
  );
});

test("single-port is the default: the relay shares the UI port", async (t) => {
  const parts = fixture(t);
  const server = await start(t, parts);
  assert.equal(server.relayPort, server.uiPort);
  assert.equal(new URL(server.relayUrl).port, String(server.uiPort));
  assert.equal(server.relayUrl, `ws://127.0.0.1:${server.uiPort}/`);
});

test("the relay rejects missing/foreign Host headers and non-root paths", async (t) => {
  const parts = fixture(t);
  const server = await start(t, parts);
  const cookie = await login(server);
  const origin = `http://127.0.0.1:${server.uiPort}`;
  const port = Number(new URL(server.uiUrl).port);

  // Node's HTTP/1.1 parser rejects a request without Host before our upgrade
  // handler runs; `onWsUpgrade` keeps a defensive 403 for HTTP/1.0.
  assert.equal((await rawHttp(port, "/api/health", { setHost: false })).status, 400);

  assert.equal(
    await rejectedStatus(server.relayUrl, {
      headers: { cookie, host: `evil.example:${port}` },
      origin,
    }),
    403,
  );
  assert.equal(
    await rejectedStatus(`ws://127.0.0.1:${port}/api/health`, { headers: { cookie }, origin }),
    404,
  );
});

test("a reverse proxy works with a normalized allowed origin", async (t) => {
  const previous = process.env.SURE_TERM_ALLOWED_ORIGINS;
  process.env.SURE_TERM_ALLOWED_ORIGINS = "https://term.example.ts.net/";
  t.after(() => {
    if (previous === undefined) delete process.env.SURE_TERM_ALLOWED_ORIGINS;
    else process.env.SURE_TERM_ALLOWED_ORIGINS = previous;
  });

  const parts = fixture(t);
  const server = await start(t, parts);
  const origin = "https://term.example.ts.net";
  const loopbackHost = `127.0.0.1:${server.uiPort}`;

  // Preserved Host, explicit default-port Host, and rewritten loopback Host all
  // pass; the trailing slash in the env var is normalized for the Origin check.
  for (const host of ["term.example.ts.net", "term.example.ts.net:443", loopbackHost]) {
    const logged = await rawLogin(server, host, origin);
    assert.equal(logged.status, 200, `login with Host ${host}`);
    assert.ok(logged.cookie, `cookie with Host ${host}`);
    const client = await openClient(server, logged.cookie, origin, host);
    await client.ws.close();
  }

  assert.equal((await rawLogin(server, loopbackHost, "http://127.0.0.1:9999")).status, 403);
});

test("a public Origin is rejected without SURE_TERM_ALLOWED_ORIGINS", async (t) => {
  const previous = process.env.SURE_TERM_ALLOWED_ORIGINS;
  delete process.env.SURE_TERM_ALLOWED_ORIGINS;
  t.after(() => {
    if (previous === undefined) delete process.env.SURE_TERM_ALLOWED_ORIGINS;
    else process.env.SURE_TERM_ALLOWED_ORIGINS = previous;
  });

  const parts = fixture(t);
  const server = await start(t, parts);
  const loopbackHost = `127.0.0.1:${server.uiPort}`;
  assert.equal((await rawLogin(server, loopbackHost, "https://term.example.ts.net")).status, 403);
});

test("a different local port works when admitted by SURE_TERM_ALLOWED_ORIGINS", async (t) => {
  const previous = process.env.SURE_TERM_ALLOWED_ORIGINS;
  process.env.SURE_TERM_ALLOWED_ORIGINS = "http://127.0.0.1:9000";
  t.after(() => {
    if (previous === undefined) delete process.env.SURE_TERM_ALLOWED_ORIGINS;
    else process.env.SURE_TERM_ALLOWED_ORIGINS = previous;
  });

  const parts = fixture(t);
  const server = await start(t, parts);
  const origin = "http://127.0.0.1:9000";
  const logged = await rawLogin(server, "127.0.0.1:9000", origin);
  assert.equal(logged.status, 200);
  const client = await openClient(server, logged.cookie, origin, "127.0.0.1:9000");
  await client.ws.close();
});

test("an explicit relay port allocates a second listener", async (t) => {
  const parts = fixture(t);
  const auth = await TermAuth.create({
    env: { SURE_TERM_ADMIN_EMAIL: EMAIL, SURE_TERM_ADMIN_PASSWORD: PASSWORD },
  });
  const server = await startHostServer({
    uiDir: parts.uiDir,
    home: parts.home,
    store: parts.store,
    vault: parts.vault,
    pty: parts.pty,
    ssh: parts.ssh,
    auth,
    approvals: parts.approvals,
    port: 0,
    relayPort: 0,
    noOpen: true,
    log: (message) => parts.logs.push(message),
  });
  t.after(async () => {
    await server.close();
  });

  assert.notEqual(server.relayPort, server.uiPort);
  assert.equal(new URL(server.relayUrl).port, String(server.relayPort));
  const cookie = await login(server);
  const client = await openClient(server, cookie, `http://127.0.0.1:${server.uiPort}`);
  await client.ws.close();
});

test("colliding explicit UI and relay ports are rejected", async (t) => {
  const parts = fixture(t);
  await assert.rejects(
    startHostServer({ home: parts.home, uiDir: parts.uiDir, port: 8798, relayPort: 8798 }),
    (error) => error.code === "E_HOST_BIND" && /relayPort must differ/.test(error.message),
  );
});

test("authenticated writes are fenced, resize/group round-trip and output is binary", async (t) => {
  const parts = fixture(t);
  const server = await start(t, parts);
  const cookie = await login(server);
  const origin = `http://127.0.0.1:${server.uiPort}`;
  const client = await openClient(server, cookie, origin);
  t.after(() => client.ws.terminate());

  const created = await api(server, "/api/panes", {
    method: "POST",
    cookie,
    body: { kind: "local", cols: 80, rows: 24 },
  });
  assert.equal(created.status, 201);
  const paneId = created.json.pane.id;
  assert.equal(parts.pty.spawned.length, 1);
  assert.equal(parts.pty.spawned[0].cols, 80);
  const handle = parts.pty.handles[0];

  client.ws.send(JSON.stringify({ type: "write", pane: paneId, seq: 1, b64: Buffer.from("ls\n").toString("base64") }));
  const greeting = await client.json((message) => message.type === "status" && typeof message.socket === "string");
  assert.match(greeting.socket, /^ws_/);
  assert.equal(handle.writes.length, 1);
  assert.equal(handle.writes[0].toString(), "ls\n");

  client.ws.send(JSON.stringify({ type: "write", pane: paneId, seq: 1, b64: Buffer.from("dup\n").toString("base64") }));
  const stale = await client.json((message) => message.code === "stale");
  assert.equal(stale.status, 409);
  assert.equal(stale.pane, paneId);
  assert.equal(stale.expected, 2);
  assert.equal(stale.got, 1);
  assert.equal(handle.writes.length, 1);

  client.ws.send(JSON.stringify({ type: "resize", pane: paneId, cols: 100, rows: 40 }));
  const resized = await client.json((message) => message.state === "resized");
  assert.equal(resized.cols, 100);
  assert.deepEqual(handle.resizes.at(-1), [100, 40]);
  const resizeFrame = await client.binary((frame) => frame[0] === 0x01);
  assert.deepEqual(resizeFrame, Buffer.from([0x01, paneId, 0, 100, 0, 40]));

  client.ws.send(JSON.stringify({ type: "group", group: 5, b64: Buffer.from("grp").toString("base64") }));
  const groupFrame = await client.binary((frame) => frame[0] === 0x02);
  assert.deepEqual(groupFrame, Buffer.from([0x02, 0x05, ...Buffer.from("grp")]));

  handle.emitData("hello\r\nworld\r\n");
  const dataFrame = await client.binary((frame) => frame[0] === 0x00 && frame[1] === paneId);
  assert.equal(dataFrame.subarray(2).toString(), "hello\r\nworld\r\n");
  // Regression: every client message used to add another send closure, so one
  // PTY chunk was emitted once per message. Exactly one frame is allowed.
  await assert.rejects(
    client.binary(() => true, 100),
    /timed out waiting for a websocket message/,
  );

  const buffer = await api(server, `/api/buffer?pane=${paneId}`, { cookie });
  assert.equal(buffer.status, 200);
  assert.deepEqual(buffer.json.lines, ["hello", "world"]);
  assert.equal(buffer.json.total, 2);
  assert.equal(buffer.json.truncated, false);

  const cleared = await api(server, "/api/buffer/clear", {
    method: "POST",
    cookie,
    body: { pane: paneId },
  });
  assert.equal(cleared.status, 200);
  const empty = await api(server, `/api/buffer?pane=${paneId}`, { cookie });
  assert.deepEqual(empty.json.lines, []);

  client.ws.close();
  const started = Date.now();
  while ((await api(server, "/api/panes", { cookie })).json.panes.length !== 0) {
    if (Date.now() - started > 2000) throw new Error("onWsClose did not detach the pane");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(handle.kills.length, 0, "socket close detaches; it must not kill the child");
  const detached = await api(server, "/api/sessions", { cookie });
  assert.equal(detached.json.sessions.length, 1);
  assert.equal(detached.json.sessions[0].state, "detached");
});

test("rolling emulator buffer keeps 2000 lines and clears", async (t) => {
  const parts = fixture(t);
  const server = await start(t, parts);
  const cookie = await login(server);
  const origin = `http://127.0.0.1:${server.uiPort}`;
  const client = await openClient(server, cookie, origin);
  t.after(() => client.ws.terminate());

  const created = await api(server, "/api/panes", {
    method: "POST",
    cookie,
    body: { kind: "local", cols: 80, rows: 24 },
  });
  const paneId = created.json.pane.id;
  const handle = parts.pty.handles[0];
  // The first client message binds the socket to the pane, so relay errors are
  // delivered to this connection.
  client.ws.send(JSON.stringify({ type: "write", pane: paneId, seq: 1, b64: "" }));
  await client.json((message) => message.type === "status" && typeof message.socket === "string");

  const many = Array.from({ length: 2001 }, (_, index) => `line ${index}`).join("\r\n") + "\r\n";
  handle.emitData(many);
  await new Promise((resolve) => setTimeout(resolve, 100));

  const buffer = await api(server, `/api/buffer?pane=${paneId}&limit=2000`, { cookie });
  assert.equal(buffer.status, 200);
  assert.equal(buffer.json.lines.length, 2000);
  assert.equal(buffer.json.total, 2000);
  assert.equal(buffer.json.truncated, false);
  assert.equal(buffer.json.lines[0], "line 1");
  assert.equal(buffer.json.lines[1999], "line 2000");

  const cleared = await api(server, "/api/buffer/clear", {
    method: "POST",
    cookie,
    body: { pane: paneId },
  });
  assert.equal(cleared.status, 200);
  const empty = await api(server, `/api/buffer?pane=${paneId}`, { cookie });
  assert.deepEqual(empty.json.lines, []);
});

test("live-buffer windows are bounded, truncated honestly and export three formats", async (t) => {
  const parts = fixture(t);
  const server = await start(t, parts);
  const cookie = await login(server);
  const origin = `http://127.0.0.1:${server.uiPort}`;
  const client = await openClient(server, cookie, origin);
  t.after(() => client.ws.terminate());

  const created = await api(server, "/api/panes", {
    method: "POST",
    cookie,
    body: { kind: "local", cols: 80, rows: 24 },
  });
  const paneId = created.json.pane.id;
  const handle = parts.pty.handles[0];
  client.ws.send(JSON.stringify({ type: "write", pane: paneId, seq: 1, b64: "" }));
  await client.json((message) => message.type === "status" && typeof message.socket === "string");

  const lines = Array.from({ length: 600 }, (_, index) => `line ${index}`);
  handle.emitData(`${lines.join("\r\n")}\r\n`);

  const anonymous = await api(server, `/api/buffer?pane=${paneId}`);
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.json.code, "E_AUTH_DENIED");
  const anonymousExport = await api(server, `/api/buffer/export?pane=${paneId}&format=txt`);
  assert.equal(anonymousExport.status, 401);

  const missing = await api(server, "/api/buffer?pane=99", { cookie });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.code, "E_PANE_NOT_FOUND");

  const first = await api(server, `/api/buffer?pane=${paneId}`, { cookie });
  assert.equal(first.status, 200);
  assert.equal(first.json.total, 600);
  assert.equal(first.json.lines.length, 500);
  assert.equal(first.json.truncated, true);
  assert.equal(first.json.lines[0], "line 0");
  assert.equal(first.json.lines[499], "line 499");

  const later = await api(server, `/api/buffer?pane=${paneId}&offset=500&limit=500`, { cookie });
  assert.equal(later.status, 200);
  assert.equal(later.json.lines.length, 100);
  assert.equal(later.json.truncated, true);
  assert.equal(later.json.lines[0], "line 500");
  assert.equal(later.json.lines[99], "line 599");

  const end = await api(server, `/api/buffer?pane=${paneId}&offset=600`, { cookie });
  assert.equal(end.status, 200);
  assert.deepEqual(end.json.lines, []);
  assert.equal(end.json.truncated, true);

  const ceiling = await api(server, `/api/buffer?pane=${paneId}&limit=9999`, { cookie });
  assert.equal(ceiling.status, 200);
  assert.equal(ceiling.json.lines.length, 600);
  assert.equal(ceiling.json.truncated, false);

  const past = await api(server, `/api/buffer?pane=${paneId}&offset=601`, { cookie });
  assert.equal(past.status, 416);
  assert.equal(past.json.code, "E_BUFFER_RANGE");

  const negative = await api(server, `/api/buffer?pane=${paneId}&offset=-1`, { cookie });
  assert.equal(negative.status, 400);
  assert.equal(negative.json.code, "E_HTTP_BODY");

  const zeroLimit = await api(server, `/api/buffer?pane=${paneId}&limit=0`, { cookie });
  assert.equal(zeroLimit.status, 400);
  assert.equal(zeroLimit.json.code, "E_HTTP_BODY");

  const txt = await api(server, `/api/buffer/export?pane=${paneId}&format=txt&limit=10`, {
    cookie,
  });
  assert.equal(txt.status, 200);
  assert.match(txt.headers.get("content-type"), /^text\/plain/);
  assert.equal(txt.headers.get("x-sure-term-truncated"), "true");
  assert.equal(txt.headers.get("x-sure-term-total"), "600");
  assert.match(txt.text, /^line 0\n/);
  assert.match(txt.text, /@truncated_notice: showing 10 of 600/);

  const json = await api(
    server,
    `/api/buffer/export?pane=${paneId}&format=json&offset=595&limit=10`,
    { cookie },
  );
  assert.equal(json.status, 200);
  assert.match(json.headers.get("content-type"), /^application\/json/);
  assert.deepEqual(Object.keys(json.json).sort(), ["lines", "pane", "sessionId", "total", "truncated"]);
  assert.equal(json.json.pane, paneId);
  assert.equal(json.json.total, 600);
  assert.equal(json.json.lines.length, 5);
  assert.equal(json.json.lines[0], "line 595");
  assert.equal(json.json.truncated, true);

  const html = await api(server, `/api/buffer/export?pane=${paneId}&format=html&limit=5`, {
    cookie,
  });
  assert.equal(html.status, 200);
  assert.match(html.headers.get("content-type"), /^text\/html/);
  assert.match(html.text, /@page/);
  assert.match(html.text, /sure-document__sheet/);
  assert.match(html.text, /line 0/);
  assert.match(html.text, /@truncated_notice|showing lines/);

  const badFormat = await api(server, `/api/buffer/export?pane=${paneId}&format=pdf`, {
    cookie,
  });
  assert.equal(badFormat.status, 400);
  assert.equal(badFormat.json.code, "E_HTTP_BODY");

  const clearedMissing = await api(server, "/api/buffer/clear", {
    method: "POST",
    cookie,
    body: { pane: 99 },
  });
  assert.equal(clearedMissing.status, 404);
  assert.equal(clearedMissing.json.code, "E_PANE_NOT_FOUND");

  const cleared = await api(server, "/api/buffer/clear", {
    method: "POST",
    cookie,
    body: { pane: paneId },
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.cleared, 1);
  const empty = await api(server, `/api/buffer?pane=${paneId}`, { cookie });
  assert.deepEqual(empty.json.lines, []);
  assert.equal(empty.json.total, 0);
  assert.equal(empty.json.truncated, false);
});

test("auto scriptlets write once; semi-auto waits for an explicit approval", async (t) => {
  const parts = fixture(t);
  const server = await start(t, parts);
  const cookie = await login(server);
  const semiBody = ["echo", "semi-body"].join(" ");
  const autoBody = ["echo", "auto-body"].join(" ");

  const paneResponse = await api(server, "/api/panes", {
    method: "POST",
    cookie,
    body: { kind: "local", cols: 80, rows: 24 },
  });
  assert.equal(paneResponse.status, 201);
  const paneId = paneResponse.json.pane.id;
  const handle = parts.pty.handles[0];

  const semi = await api(server, "/api/scriptlets", {
    method: "POST",
    cookie,
    body: { name: "Deploy check", mode: "semi-auto", body: semiBody },
  });
  assert.equal(semi.status, 201);
  const semiId = semi.json.scriptlet.id;

  const auto = await api(server, "/api/scriptlets", {
    method: "POST",
    cookie,
    body: { name: "Build status", mode: "auto", body: autoBody },
  });
  assert.equal(auto.status, 201);
  const autoId = auto.json.scriptlet.id;

  const invalidMode = await api(server, "/api/scriptlets", {
    method: "POST",
    cookie,
    body: { name: "Manual", mode: "manual", body: "true" },
  });
  assert.equal(invalidMode.status, 400);
  assert.equal(invalidMode.json.code, "E_SCRIPTLET_MODE");

  const anonymousRun = await api(server, `/api/scriptlets/${semiId}/run`, {
    method: "POST",
    body: { pane: paneId },
  });
  assert.equal(anonymousRun.status, 401);
  assert.equal(anonymousRun.json.code, "E_AUTH_DENIED");
  assert.equal((await api(server, "/api/approvals")).status, 401);

  const pending = await api(server, `/api/scriptlets/${semiId}/run`, {
    method: "POST",
    cookie,
    body: { pane: paneId },
  });
  assert.equal(pending.status, 202);
  assert.equal(pending.json.pending, true);
  assert.equal(pending.json.code, "E_CONFIRM");
  assert.match(pending.json.approvalId, /^apr_/);
  assert.equal(pending.text.includes(semiBody), false);
  assert.equal(handle.writes.length, 0, "semi-auto must not write before approval");

  const list = await api(server, "/api/approvals", { cookie });
  assert.equal(list.status, 200);
  assert.equal(list.json.approvals.length, 1);
  assert.deepEqual(Object.keys(list.json.approvals[0]).sort(), [
    "createdAt",
    "id",
    "name",
    "pane",
    "scriptletId",
    "sessionId",
  ]);
  assert.equal(list.json.approvals[0].name, "Deploy check");
  assert.equal(list.json.approvals[0].pane, paneId);
  assert.equal(list.text.includes(semiBody), false);

  const approved = await api(server, `/api/approvals/${pending.json.approvalId}/approve`, {
    method: "POST",
    cookie,
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.json.ran, true);
  assert.equal(handle.writes.length, 1);
  assert.equal(handle.writes[0].toString("utf8"), semiBody);
  assert.equal(approved.text.includes(semiBody), false);

  const again = await api(server, `/api/approvals/${pending.json.approvalId}/approve`, {
    method: "POST",
    cookie,
  });
  assert.equal(again.status, 409);
  assert.equal(again.json.code, "E_APPROVAL_NOT_FOUND");
  assert.equal(handle.writes.length, 1, "an approval is executed exactly once");

  const deniedRun = await api(server, `/api/scriptlets/${semiId}/run`, {
    method: "POST",
    cookie,
    body: { pane: paneId },
  });
  assert.equal(deniedRun.status, 202);
  const denied = await api(server, `/api/approvals/${deniedRun.json.approvalId}/deny`, {
    method: "POST",
    cookie,
  });
  assert.equal(denied.status, 200);
  assert.equal(denied.json.denied, true);
  assert.equal(handle.writes.length, 1, "deny writes nothing");
  assert.equal((await api(server, "/api/approvals", { cookie })).json.approvals.length, 0);

  const autoRun = await api(server, `/api/scriptlets/${autoId}/run`, {
    method: "POST",
    cookie,
    body: { pane: paneId },
  });
  assert.equal(autoRun.status, 200);
  assert.equal(autoRun.json.ran, true);
  assert.equal(autoRun.text.includes(autoBody), false);
  assert.equal(handle.writes.length, 2);
  assert.equal(handle.writes[1].toString("utf8"), autoBody);

  const unknownScriptlet = await api(server, "/api/scriptlets/999/run", {
    method: "POST",
    cookie,
    body: { pane: paneId },
  });
  assert.equal(unknownScriptlet.status, 404);
  assert.equal(unknownScriptlet.json.code, "E_SCRIPTLET_NOT_FOUND");

  const unknownPane = await api(server, `/api/scriptlets/${autoId}/run`, {
    method: "POST",
    cookie,
    body: { pane: 99 },
  });
  assert.equal(unknownPane.status, 404);
  assert.equal(unknownPane.json.code, "E_PANE_NOT_FOUND");

  const unknownApproval = await api(server, "/api/approvals/apr_missing/approve", {
    method: "POST",
    cookie,
  });
  assert.equal(unknownApproval.status, 409);
  assert.equal(unknownApproval.json.code, "E_APPROVAL_NOT_FOUND");

  const deleteMissing = await api(server, "/api/scriptlets/999", { method: "DELETE", cookie });
  assert.equal(deleteMissing.status, 404);
  assert.equal(deleteMissing.json.code, "E_SCRIPTLET_NOT_FOUND");

  for (const line of parts.logs) {
    assert.equal(line.includes(semiBody), false);
    assert.equal(line.includes(autoBody), false);
  }
});

test("expired approvals are rejected with E_APPROVAL_NOT_FOUND", async (t) => {
  const parts = fixture(t);
  const clock = { value: 10_000 };
  parts.approvals = new ApprovalStore({ ttlMs: 1000, now: () => clock.value });
  const server = await start(t, parts);
  const cookie = await login(server);
  const body = ["echo", "expiring"].join(" ");

  const paneResponse = await api(server, "/api/panes", {
    method: "POST",
    cookie,
    body: { kind: "local", cols: 80, rows: 24 },
  });
  const paneId = paneResponse.json.pane.id;
  const scriptlet = await api(server, "/api/scriptlets", {
    method: "POST",
    cookie,
    body: { name: "Expires", mode: "semi-auto", body },
  });
  const id = scriptlet.json.scriptlet.id;

  const pending = await api(server, `/api/scriptlets/${id}/run`, {
    method: "POST",
    cookie,
    body: { pane: paneId },
  });
  assert.equal(pending.status, 202);
  clock.value += 1000;
  assert.deepEqual((await api(server, "/api/approvals", { cookie })).json.approvals, []);

  const expired = await api(server, `/api/approvals/${pending.json.approvalId}/approve`, {
    method: "POST",
    cookie,
  });
  assert.equal(expired.status, 409);
  assert.equal(expired.json.code, "E_APPROVAL_NOT_FOUND");
  assert.equal(parts.pty.handles[0].writes.length, 0);
});

test("persistent sessions serve screen, send and wait while detached", async (t) => {
  const parts = fixture(t);
  const server = await start(t, parts);
  const cookie = await login(server);

  const created = await api(server, "/api/sessions", {
    method: "POST",
    cookie,
    body: { kind: "local", cols: 80, rows: 24 },
  });
  assert.equal(created.status, 201);
  const id = created.json.session.id;
  assert.equal(created.json.session.state, "detached");
  assert.equal(created.json.session.paneId, null);
  const handle = parts.pty.handles[0];
  handle.emitData("HELLO\r\nREADY\r\n");
  await new Promise((resolve) => setTimeout(resolve, 50));

  const screen = await api(server, `/api/sessions/${id}/screen?view=screen`, { cookie });
  assert.equal(screen.status, 200);
  assert.equal(screen.json.lines.includes("READY"), true);
  const scrollback = await api(server, `/api/sessions/${id}/screen?view=scrollback`, { cookie });
  assert.deepEqual(scrollback.json.lines, ["HELLO", "READY"]);
  const ansi = await api(server, `/api/sessions/${id}/screen?view=scrollback&ansi=1`, { cookie });
  assert.equal(ansi.status, 200);
  assert.match(ansi.json.ansi, /HELLO/);
  assert.equal("lines" in ansi.json, false);

  const sent = await api(server, `/api/sessions/${id}/send`, {
    method: "POST",
    cookie,
    body: { text: "echo hi", enter: true },
  });
  assert.equal(sent.status, 200);
  assert.equal(handle.writes.at(-1).toString(), "echo hi\r");

  const waiting = api(server, `/api/sessions/${id}/wait`, {
    method: "POST",
    cookie,
    body: { match: "DONE", timeoutMs: 1000 },
  });
  setTimeout(() => handle.emitData("\r\nDONE\r\n"), 30);
  const waited = await waiting;
  assert.equal(waited.status, 200);
  assert.equal(waited.json.matched, true);
  assert.equal(waited.json.line, "DONE");

  const detached = await api(server, `/api/sessions/${id}/detach`, {
    method: "POST",
    cookie,
    body: {},
  });
  assert.equal(detached.status, 200);
});

test("reattach invalidates a stale pane binding", async (t) => {
  const parts = fixture(t);
  const server = await start(t, parts);
  const cookie = await login(server);
  const origin = `http://127.0.0.1:${server.uiPort}`;
  const clientA = await openClient(server, cookie, origin);
  clientA.ws.send(JSON.stringify({ type: "hello" }));
  const greetA = await clientA.json((message) => message.type === "status" && typeof message.socket === "string");
  const created = await api(server, "/api/sessions", {
    method: "POST",
    cookie,
    body: { kind: "local", socketId: greetA.socket },
  });
  assert.equal(created.status, 201);
  const id = created.json.session.id;
  const paneA = created.json.session.paneId;
  assert.equal(Number.isInteger(paneA), true);

  const clientB = await openClient(server, cookie, origin);
  clientB.ws.send(JSON.stringify({ type: "hello" }));
  const greetB = await clientB.json((message) => message.type === "status" && typeof message.socket === "string");
  const attached = await api(server, `/api/sessions/${id}/attach`, {
    method: "POST",
    cookie,
    body: { socketId: greetB.socket },
  });
  assert.equal(attached.status, 200);
  assert.notEqual(attached.json.paneId, paneA);

  clientA.ws.send(JSON.stringify({ type: "write", pane: paneA, seq: 1, b64: "" }));
  const forbidden = await clientA.json((message) => message.code === "forbidden");
  assert.equal(forbidden.status, 403);

  const list = await api(server, "/api/sessions", { cookie });
  assert.equal(list.json.sessions[0].state, "attached");
  assert.equal(list.json.sessions[0].attachedSocketId, greetB.socket);
});

test("settings are live, health reports the bearer pid and a second host is refused", async (t) => {
  const parts = fixture(t);
  const server = await start(t, parts);
  const cookie = await login(server);

  const put = await api(server, "/api/settings", {
    method: "PUT",
    cookie,
    body: { "session.maxDetachedSessions": 3, "terminal.geometry.mode": "fixed" },
  });
  assert.equal(put.status, 200);
  assert.equal(put.json.settings.maxDetachedSessions, 3);
  assert.equal(put.json.settings.geometryMode, "fixed");
  const read = await api(server, "/api/settings", { cookie });
  assert.equal(read.json.settings.maxDetachedSessions, 3);
  const invalid = await api(server, "/api/settings", {
    method: "PUT",
    cookie,
    body: { "session.maxDetachedSessions": 0 },
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.code, "E_SETTING_INVALID");

  const runtime = readRuntimeFile(parts.home);
  assert.notEqual(runtime, null);
  const health = await fetch(`${server.uiUrl}api/health`, {
    headers: { authorization: `Bearer ${runtime.token}` },
  });
  const healthBody = await health.json();
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.pid, process.pid);
  const publicHealth = await fetch(`${server.uiUrl}api/health`);
  assert.equal((await publicHealth.json()).pid, undefined);

  await assert.rejects(
    start(t, parts),
    (error) => error.code === "E_HOST_ALREADY_RUNNING" && error.status === 409,
  );
});

test("a detached session sends zero frames to other sockets", async (t) => {
  const parts = fixture(t);
  const server = await start(t, parts);
  const cookie = await login(server);
  const origin = `http://127.0.0.1:${server.uiPort}`;
  const owner = await openClient(server, cookie, origin);
  owner.ws.send(JSON.stringify({ type: "hello" }));
  const greeting = await owner.json((message) => message.type === "status" && typeof message.socket === "string");
  const created = await api(server, "/api/sessions", {
    method: "POST",
    cookie,
    body: { kind: "local", socketId: greeting.socket },
  });
  const id = created.json.session.id;
  const handle = parts.pty.handles[0];
  await api(server, `/api/sessions/${id}/detach`, { method: "POST", cookie, body: {} });

  const observer = await openClient(server, cookie, origin);
  handle.emitData("SECRET_OUTPUT\r\n");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(observer.messages.length, 0);
  const buffer = await api(server, `/api/sessions/${id}/screen?view=scrollback`, { cookie });
  assert.deepEqual(buffer.json.lines, ["SECRET_OUTPUT"]);
  observer.ws.close();
  owner.ws.close();
});
