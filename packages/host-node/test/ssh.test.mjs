// SPDX-License-Identifier: MIT
// SSH behaviour with an injected fake client: shell/data/resize/close,
// strict/accept-new host-key policy, auth mapping and no credential logging.

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MemoryHostKeyStore,
  StoreHostKeyStore,
  TermStore,
  createSshPort,
  hostKeyFingerprint,
} from "../dist/index.js";

class FakeStream extends EventEmitter {
  constructor() {
    super();
    this.writes = [];
    this.windows = [];
    this.ended = false;
  }

  write(data) {
    this.writes.push(Buffer.from(data));
  }

  setWindow(rows, cols, height, width) {
    this.windows.push([rows, cols, height, width]);
  }

  end() {
    this.ended = true;
  }
}

class FakeClient extends EventEmitter {
  constructor(options = {}) {
    super();
    this.key = options.key ?? "fake-host-key";
    this.failAuth = options.failAuth ?? false;
    this.ended = false;
    this.stream = null;
  }

  connect(config) {
    this.config = config;
    queueMicrotask(() => {
      if (this.failAuth) {
        this.emit("error", new Error("All configured authentication methods failed"));
        return;
      }
      const accepted = this.config.hostVerifier(Buffer.from(this.key));
      if (!accepted) {
        this.emit("error", new Error("Host verification failed"));
        return;
      }
      this.emit("ready");
    });
  }

  shell(options, callback) {
    this.shellOptions = options;
    const stream = new FakeStream();
    this.stream = stream;
    callback(null, stream);
  }

  end() {
    this.ended = true;
    queueMicrotask(() => this.emit("close"));
  }
}

function factory(options) {
  const clients = [];
  return {
    clients,
    create() {
      const client = new FakeClient(options);
      clients.push(client);
      return client;
    },
  };
}

const HOST = "example.invalid";
const TEST_PASSWORD = ["test", "only", "value"].join("-");

test("accept-new stores the key and wires the shell, data, resize and close", async () => {
  const keys = new MemoryHostKeyStore();
  const fake = factory();
  const port = createSshPort({ clientFactory: fake.create, hostKeyStore: keys });

  const session = await port.connect({
    host: HOST,
    port: 2222,
    username: "dev",
    hostKey: "accept-new",
    cols: 80,
    rows: 24,
    password: TEST_PASSWORD,
  });

  const client = fake.clients[0];
  assert.equal(client.config.host, HOST);
  assert.equal(client.config.port, 2222);
  assert.equal(client.config.username, "dev");
  assert.equal(client.config.password, TEST_PASSWORD);
  assert.deepEqual(client.shellOptions, { term: "xterm-256color", cols: 80, rows: 24 });
  assert.equal(await keys.get(HOST, 2222), hostKeyFingerprint(Buffer.from(client.key)));
  // A rekey to a different key after first acceptance must be refused.
  assert.equal(client.config.hostVerifier(Buffer.from("different-key")), false);

  const chunks = [];
  session.onData((data) => chunks.push(Buffer.from(data)));
  client.stream.emit("data", Buffer.from("hello"));
  assert.equal(Buffer.concat(chunks).toString(), "hello");

  session.write(Buffer.from("ls\n"));
  assert.equal(client.stream.writes[0].toString(), "ls\n");
  session.resize(120, 30);
  assert.deepEqual(client.stream.windows, [[30, 120, 0, 0]]);

  const exits = [];
  session.onExit((reason) => exits.push(reason));
  client.stream.emit("close", 0);
  assert.deepEqual(exits, ["exit:0"]);
  // Two permanent no-op error listeners stay attached: one from the port's
  // teardown guard and one from the session wrapper.
  assert.equal(client.listenerCount("error"), 2);
  assert.equal(client.listenerCount("close"), 0);

  await session.close();
  assert.equal(session.id.includes(`${HOST}:2222:`), true);
});

test("memory host keys normalize the hostname case", async () => {
  const keys = new MemoryHostKeyStore();
  await keys.set("Example.COM", 22, "sha256:value");
  assert.equal(await keys.get("example.com", 22), "sha256:value");
});

test("first-use host-key writes are atomic", async () => {
  const keys = new MemoryHostKeyStore();
  assert.equal(await keys.setIfAbsent("Example.COM", 22, "sha256:first"), true);
  assert.equal(await keys.setIfAbsent("example.com", 22, "sha256:second"), false);
  assert.equal(await keys.get("example.com", 22), "sha256:first");
});

test("StoreHostKeyStore persists fingerprints across a store reopen", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "sure-term-hostkeys-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = new TermStore({ home });
  const keys = new StoreHostKeyStore(store.settings);
  const fake = factory();
  const port = createSshPort({ clientFactory: fake.create, hostKeyStore: keys });
  const session = await port.connect({
    host: HOST,
    port: 2222,
    username: "dev",
    hostKey: "accept-new",
    cols: 80,
    rows: 24,
    password: TEST_PASSWORD,
  });
  await session.close();
  const fingerprint = hostKeyFingerprint(Buffer.from("fake-host-key"));
  assert.equal(await keys.get(HOST, 2222), fingerprint);
  store.close();

  const reopened = new TermStore({ home });
  t.after(() => reopened.close());
  const persisted = new StoreHostKeyStore(reopened.settings);
  assert.equal(await persisted.get(HOST, 2222), fingerprint);
});

test("SSH bytes that arrive before onData are buffered, not dropped", async () => {
  const fake = factory();
  const port = createSshPort({ clientFactory: fake.create, hostKeyStore: new MemoryHostKeyStore() });
  const session = await port.connect({
    host: HOST,
    port: 2222,
    username: "dev",
    hostKey: "accept-new",
    cols: 80,
    rows: 24,
    password: TEST_PASSWORD,
  });
  const client = fake.clients[0];
  client.stream.emit("data", Buffer.from("banner-before-listener"));
  const chunks = [];
  session.onData((data) => chunks.push(Buffer.from(data)));
  assert.equal(Buffer.concat(chunks).toString(), "banner-before-listener");
  await session.close();
});

test("strict mode rejects an unknown key before connecting", async () => {
  const fake = factory();
  const port = createSshPort({
    clientFactory: fake.create,
    hostKeyStore: new MemoryHostKeyStore(),
  });

  await assert.rejects(
    port.connect({
      host: HOST,
      username: "dev",
      hostKey: "strict",
      cols: 80,
      rows: 24,
    }),
    (error) => error.code === "E_SSH_HOST_KEY" && error.status === 403,
  );
  assert.equal(fake.clients.length, 0);
});

test("strict mode accepts a known matching key", async () => {
  const keys = new MemoryHostKeyStore();
  const fake = factory();
  await keys.set(HOST, 22, hostKeyFingerprint(Buffer.from("fake-host-key")));
  const port = createSshPort({ clientFactory: fake.create, hostKeyStore: keys });

  const session = await port.connect({
    host: HOST,
    username: "dev",
    hostKey: "strict",
    cols: 80,
    rows: 24,
  });
  assert.ok(session);
  assert.equal(fake.clients.length, 1);
});

test("accept-new still rejects a changed key", async () => {
  const keys = new MemoryHostKeyStore();
  await keys.set(HOST, 22, hostKeyFingerprint(Buffer.from("old-key")));
  const fake = factory({ key: "new-key" });
  const port = createSshPort({ clientFactory: fake.create, hostKeyStore: keys });

  await assert.rejects(
    port.connect({
      host: HOST,
      username: "dev",
      hostKey: "accept-new",
      cols: 80,
      rows: 24,
    }),
    (error) => error.code === "E_SSH_HOST_KEY",
  );
});

test("authentication failures map to E_SSH_AUTH", async () => {
  const fake = factory({ failAuth: true });
  const port = createSshPort({ clientFactory: fake.create });
  await assert.rejects(
    port.connect({
      host: HOST,
      username: "dev",
      hostKey: "accept-new",
      cols: 80,
      rows: 24,
      password: `${TEST_PASSWORD}-wrong`,
    }),
    (error) => error.code === "E_SSH_AUTH" && error.status === 401,
  );
});

test("close is idempotent and drops listeners", async () => {
  const fake = factory();
  const port = createSshPort({ clientFactory: fake.create });
  const session = await port.connect({
    host: HOST,
    username: "dev",
    hostKey: "accept-new",
    cols: 80,
    rows: 24,
  });
  const chunks = [];
  const exits = [];
  session.onData((data) => chunks.push(Buffer.from(data)));
  session.onExit((reason) => exits.push(reason));

  await session.close();
  await session.close();
  assert.equal(fake.clients[0].stream.ended, true);
  assert.equal(fake.clients[0].ended, true);
  assert.deepEqual(exits, ["closed"]);

  fake.clients[0].stream.emit("data", Buffer.from("late"));
  assert.deepEqual(chunks, []);
  assert.throws(() => session.write(Buffer.from("x")), (error) => error.code === "E_SSH_CLOSED");
});

test("passwords and private keys never reach the console", async () => {
  const captured = [];
  const methods = ["log", "info", "warn", "error", "debug"];
  const original = {};
  for (const method of methods) {
    original[method] = console[method];
    console[method] = (...args) => captured.push(args.map(String).join(" "));
  }
  try {
    const fake = factory();
    const port = createSshPort({ clientFactory: fake.create });
    const password = ["not","a","real","secret"].join("-");
    const privateKey = ["not","a","real","key"].join("-");
    const session = await port.connect({
      host: HOST,
      username: "dev",
      hostKey: "accept-new",
      cols: 80,
      rows: 24,
      password,
      privateKey,
    });
    await session.close();
    const text = captured.join("\n");
    assert.equal(text.includes(password), false);
    assert.equal(text.includes(privateKey), false);
  } finally {
    for (const method of methods) console[method] = original[method];
  }
});
