// SPDX-License-Identifier: MIT
// PTY behaviour: fake node-pty wiring, the real POSIX `script` fallback when
// available, safe quoting, and the Windows capability gap.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createPtyPort } from "../dist/index.js";
import { quotePosixArg, scriptInvocation } from "../dist/pty.js";

class FakeIpty {
  constructor() {
    this.pid = 4242;
    this.dataListeners = new Set();
    this.exitListeners = new Set();
    this.writes = [];
    this.resizes = [];
    this.kills = [];
  }

  onData(listener) {
    this.dataListeners.add(listener);
    return { dispose: () => this.dataListeners.delete(listener) };
  }

  onExit(listener) {
    this.exitListeners.add(listener);
    return { dispose: () => this.exitListeners.delete(listener) };
  }

  write(data) {
    this.writes.push(data);
  }

  resize(cols, rows) {
    this.resizes.push([cols, rows]);
  }

  kill(signal) {
    this.kills.push(signal);
  }

  emitData(data) {
    for (const listener of [...this.dataListeners]) listener(data);
  }

  emitExit(exitCode, signal) {
    for (const listener of [...this.exitListeners]) listener({ exitCode, signal });
  }
}

function fakeModule() {
  const spawned = [];
  return {
    spawned,
    spawn(command, args, options) {
      const child = new FakeIpty();
      child.spawned = { command, args, options };
      spawned.push(child);
      return child;
    },
  };
}

test("packaged builds load node-pty from SURE_TERM_UI_DIR", async () => {
  const uiDir = mkdtempSync(join(tmpdir(), "sure-term-pty-ui-"));
  const lib = join(uiDir, "node-pty", "lib");
  const marker = join(uiDir, "loaded.txt");
  mkdirSync(lib, { recursive: true });
  writeFileSync(
    join(lib, "index.js"),
    `const fs = require("node:fs");\n` +
      `fs.writeFileSync(${JSON.stringify(marker)}, "loaded");\n` +
      `exports.spawn = function () { throw new Error("not used"); };\n`,
  );
  const saved = process.env.SURE_TERM_UI_DIR;
  process.env.SURE_TERM_UI_DIR = uiDir;
  try {
    const port = createPtyPort({ platform: "win32", scriptPath: null });
    assert.equal(await port.available(), true);
    assert.equal(existsSync(marker), true, "the extracted node-pty copy was not loaded");
  } finally {
    if (saved === undefined) delete process.env.SURE_TERM_UI_DIR;
    else process.env.SURE_TERM_UI_DIR = saved;
    rmSync(uiDir, { recursive: true, force: true });
  }
});

test("the script fallback forces a POSIX outer shell", () => {
  const env = { SHELL: "/usr/bin/fish", PATH: "/bin" };
  const linux = scriptInvocation("linux", "/usr/bin/fish", ["-l"], env);
  assert.equal(linux.env.SHELL, "/bin/sh");
  assert.deepEqual(linux.args, ["-qefc", "'/usr/bin/fish' '-l'", "/dev/null"]);
  assert.equal(env.SHELL, "/usr/bin/fish", "the caller env is not mutated");

  const mac = scriptInvocation("darwin", "/usr/bin/fish", ["-l"], env);
  assert.deepEqual(mac.args, ["-q", "/dev/null", "/usr/bin/fish", "-l"]);
  assert.equal(mac.env.SHELL, "/usr/bin/fish");
});

test("child shells never inherit host bootstrap secrets", async () => {
  const module = fakeModule();
  const port = createPtyPort({
    platform: "linux",
    importer: async () => module,
    scriptPath: null,
  });
  const saved = {
    password: process.env.SURE_TERM_ADMIN_PASSWORD,
    passphrase: process.env.SURE_TERM_VAULT_PASSPHRASE,
    email: process.env.SURE_TERM_ADMIN_EMAIL,
    update: process.env.SURE_TERM_UPDATE_URL,
  };
  process.env.SURE_TERM_ADMIN_PASSWORD = "admin-secret";
  process.env.SURE_TERM_VAULT_PASSPHRASE = "vault-secret";
  process.env.SURE_TERM_ADMIN_EMAIL = "admin@example.com";
  process.env.SURE_TERM_UPDATE_URL = "https://updates.example/manifest.json";
  try {
    const handle = await port.spawn({
      command: "sh",
      cwd: "/data",
      env: { TERM_EXTRA: "1" },
      cols: 80,
      rows: 24,
    });
    const env = module.spawned[0].spawned.options.env;
    assert.equal(env.TERM_EXTRA, "1");
    for (const key of [
      "SURE_TERM_ADMIN_PASSWORD",
      "SURE_TERM_VAULT_PASSPHRASE",
      "SURE_TERM_ADMIN_EMAIL",
      "SURE_TERM_UPDATE_URL",
    ]) {
      assert.equal(env[key], undefined, `${key} leaked into the child`);
    }
    await handle.kill("SIGTERM");
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      const name =
        key === "password"
          ? "SURE_TERM_ADMIN_PASSWORD"
          : key === "passphrase"
            ? "SURE_TERM_VAULT_PASSPHRASE"
            : key === "email"
              ? "SURE_TERM_ADMIN_EMAIL"
              : "SURE_TERM_UPDATE_URL";
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("node-pty adapter wires data, write, resize, kill and listener removal", async () => {
  const module = fakeModule();
  const port = createPtyPort({
    platform: "linux",
    importer: async () => module,
    scriptPath: null,
  });
  assert.equal(await port.available(), true);

  const handle = await port.spawn({
    command: "sh",
    args: ["-c", "printf hi"],
    cwd: "/data",
    env: { TERM_EXTRA: "1" },
    cols: 80,
    rows: 24,
  });

  const child = module.spawned[0];
  assert.equal(child.spawned.command, "sh");
  assert.deepEqual(child.spawned.args, ["-c", "printf hi"]);
  assert.equal(child.spawned.options.name, "xterm-256color");
  assert.equal(child.spawned.options.cwd, "/data");
  assert.equal(child.spawned.options.cols, 80);
  assert.equal(child.spawned.options.rows, 24);
  assert.equal(child.spawned.options.env.TERM_EXTRA, "1");
  assert.equal(handle.pid, 4242);

  const chunks = [];
  const exits = [];
  const offData = handle.onData((data) => chunks.push(Buffer.from(data)));
  handle.onExit((code, signal) => exits.push([code, signal]));

  child.emitData("hello");
  handle.write(Buffer.from("typed"));
  handle.resize(100, 40);
  handle.kill("SIGINT");

  assert.deepEqual(Buffer.concat(chunks).toString(), "hello");
  assert.deepEqual(child.writes, ["typed"]);
  assert.deepEqual(child.resizes, [[100, 40]]);
  assert.deepEqual(child.kills, ["SIGINT"]);

  offData();
  child.emitData("after-unsubscribe");
  assert.deepEqual(Buffer.concat(chunks).toString(), "hello");

  child.emitExit(0, 9);
  assert.deepEqual(exits, [[0, "9"]]);
  assert.equal(child.dataListeners.size, 0);
  assert.equal(child.exitListeners.size, 0);
});

test("spawn validation rejects an empty command and bad size", async () => {
  const port = createPtyPort({ importer: async () => fakeModule(), scriptPath: null });
  await assert.rejects(
    port.spawn({ command: "", cols: 80, rows: 24 }),
    (error) => error.code === "E_PTY_INVALID",
  );
  await assert.rejects(
    port.spawn({ command: "sh", cols: 0, rows: 24 }),
    (error) => error.code === "E_PTY_INVALID",
  );
});

test("POSIX quoting never lets an argument become shell syntax", () => {
  assert.equal(quotePosixArg("plain"), "'plain'");
  assert.equal(quotePosixArg(""), "''");
  assert.equal(quotePosixArg("a'b"), "'a'\\''b'");
  assert.equal(quotePosixArg("a; echo pwn"), "'a; echo pwn'");
});

test("script fallback runs sh -c without node-pty", async (t) => {
  const port = createPtyPort({
    platform: "linux",
    importer: async () => {
      throw new Error("native addon is not installed");
    },
  });
  if (!(await port.available())) {
    t.skip("POSIX script is not installed in this environment");
    return;
  }

  const handle = await port.spawn({
    command: "sh",
    args: ["-c", "printf hi"],
    cols: 80,
    rows: 24,
  });
  const chunks = [];
  const done = new Promise((resolve) => {
    handle.onExit((code, signal) => resolve({ code, signal }));
  });
  handle.onData((data) => chunks.push(Buffer.from(data)));
  const result = await Promise.race([
    done,
    new Promise((_, reject) => setTimeout(() => reject(new Error("fallback timed out")), 5000)),
  ]);
  assert.deepEqual(result, { code: 0, signal: null });
  assert.equal(Buffer.concat(chunks).toString(), "hi");
});

test("script fallback keeps a shell-looking argument literal", async (t) => {
  const port = createPtyPort({
    platform: "linux",
    importer: async () => {
      throw new Error("native addon is not installed");
    },
  });
  if (!(await port.available())) {
    t.skip("POSIX script is not installed in this environment");
    return;
  }

  const handle = await port.spawn({
    command: "sh",
    args: ["-c", "printf %s \"$1\"", "sh", "a; printf INJECTED"],
    cols: 80,
    rows: 24,
  });
  const chunks = [];
  const done = new Promise((resolve) => handle.onExit((code) => resolve(code)));
  handle.onData((data) => chunks.push(Buffer.from(data)));
  const code = await Promise.race([
    done,
    new Promise((_, reject) => setTimeout(() => reject(new Error("fallback timed out")), 5000)),
  ]);
  assert.equal(code, 0);
  assert.equal(Buffer.concat(chunks).toString(), "a; printf INJECTED");
});

test("Windows without node-pty reports E_PTY_UNAVAILABLE", async () => {
  const port = createPtyPort({
    platform: "win32",
    importer: async () => {
      throw new Error("native addon is not installed");
    },
  });
  assert.equal(await port.available(), false);
  await assert.rejects(
    port.spawn({ command: "cmd.exe", cols: 80, rows: 24 }),
    (error) => error.code === "E_PTY_UNAVAILABLE",
  );
});

test("no backend at all is a capability gap, not a crash", async () => {
  const port = createPtyPort({
    platform: "linux",
    importer: async () => {
      throw new Error("absent");
    },
    scriptPath: null,
  });
  assert.equal(await port.available(), false);
  await assert.rejects(
    port.spawn({ command: "sh", cols: 80, rows: 24 }),
    (error) => error.code === "E_PTY_UNAVAILABLE",
  );
});
