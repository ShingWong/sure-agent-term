// SPDX-License-Identifier: MIT
// Windows/ConPTY compatibility paths that are easy to regress from Linux:
// default shell resolution and the non-pausable output queue. The lock/runtime
// recovery suite is shared and runs in the same Windows CI job.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ApprovalStore, SessionManager, TermStore } from "../dist/index.js";

class FakeHandle {
  constructor(pausable = true) {
    this.pid = 42;
    this.resizable = true;
    this.pausable = pausable;
    this.data = new Set();
    this.exit = new Set();
    this.writes = [];
    this.kills = [];
  }
  write(bytes) {
    this.writes.push(Buffer.from(bytes));
  }
  resize() {}
  pause() {}
  resume() {}
  kill(signal = "SIGTERM") {
    this.kills.push(signal);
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
    const bytes = Buffer.from(value, "utf8");
    for (const listener of [...this.data]) listener(bytes);
  }
}

class FakePty {
  constructor(pausable = true) {
    this.pausable = pausable;
    this.spawned = [];
    this.handles = [];
  }
  async available() {
    return true;
  }
  async spawn(options) {
    this.spawned.push(options);
    const handle = new FakeHandle(this.pausable);
    this.handles.push(handle);
    return handle;
  }
}

const vault = {
  async unlock() {},
  async lock() {},
  async get() {
    return null;
  },
  async set() {},
  async delete() {
    return false;
  },
  async list() {
    return [];
  },
};

const ssh = {
  async connect() {
    throw new Error("not used");
  },
};

function setup(t, pty, options = {}) {
  const home = mkdtempSync(join(tmpdir(), "sure-win-compat-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = new TermStore({ home });
  const messages = [];
  const manager = new SessionManager({
    store,
    vault,
    pty,
    ssh,
    approvals: new ApprovalStore(),
    hooks: {
      send(_socketId, payload) {
        messages.push(payload);
      },
      sendBinary() {},
      bind() {},
      unbind() {},
      hostWrite() {
        return 1;
      },
    },
    home,
    reaper: false,
    ...options,
  });
  t.after(async () => {
    await manager.closeAll();
    store.close();
  });
  return { manager, messages };
}

function expectedShell() {
  if (process.platform === "win32") {
    return process.env.SURE_TERM_SHELL || process.env.COMSPEC || "powershell.exe";
  }
  return process.env.SURE_TERM_SHELL || process.env.SHELL || "/bin/sh";
}

test("local sessions use the platform default shell", async (t) => {
  const pty = new FakePty();
  const { manager } = setup(t, pty);
  await manager.create({ kind: "local", cols: 80, rows: 24 });
  assert.equal(pty.spawned[0].command, expectedShell());
});

test("a non-pausable source drops the oldest queued chunks and reports truncation", async (t) => {
  const pty = new FakePty(false);
  const { manager, messages } = setup(t, pty, { pendingCapBytes: 100 });
  const session = await manager.create({ kind: "local", cols: 80, rows: 24 });
  await manager.attach(session.id, "sock");
  const handle = pty.handles[0];
  handle.emitData("x".repeat(300 * 1024));
  handle.emitData("y".repeat(300));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(handle.pausable, false);
  const truncated = messages.find((message) => message.state === "output-truncated");
  assert.ok(truncated, "output-truncated status was not emitted");
  assert.ok(truncated.droppedBytes > 0);
});
