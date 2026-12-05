// SPDX-License-Identifier: MIT
// SessionManager: persistent screen, attach/detach, snapshot barrier shape,
// buffers, geometry, limits, wait/send and approvals. Fake PTY/SSH only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ApprovalStore,
  SETTING_KEYS,
  SessionManager,
  TermStore,
} from "../dist/index.js";

class FakeHandle {
  constructor() {
    this.pid = 100;
    this.resizable = true;
    this.data = new Set();
    this.exit = new Set();
    this.writes = [];
    this.resizes = [];
    this.pauses = 0;
    this.resumes = 0;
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
  pause() {
    this.pauses += 1;
  }
  resume() {
    this.resumes += 1;
  }
  kill(signal = "SIGTERM") {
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
    const bytes = Buffer.from(value, "utf8");
    for (const listener of [...this.data]) listener(bytes);
  }
  emitExit(code, signal) {
    if (this.exited) return;
    this.exited = true;
    for (const listener of [...this.exit]) listener(code, signal);
  }
}

class FakePtyPort {
  constructor() {
    this.handles = [];
    this.spawned = [];
  }
  async available() {
    return true;
  }
  async spawn(options) {
    this.spawned.push(options);
    const handle = new FakeHandle();
    this.handles.push(handle);
    return handle;
  }
}

const fakeVault = {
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

const fakeSsh = {
  async connect() {
    throw new Error("ssh not used in this test");
  },
};

function setup(t, options = {}) {
  const home = mkdtempSync(join(tmpdir(), "sure-sessions-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = new TermStore({ home });
  const pty = new FakePtyPort();
  const approvals = new ApprovalStore();
  const messages = [];
  const binary = [];
  const bindings = [];
  const unbinds = [];
  const hooks = {
    send(socketId, payload) {
      messages.push({ socketId, payload });
    },
    sendBinary(socketId, data) {
      binary.push({ socketId, data: Buffer.from(data) });
    },
    bind(socketId, paneId, sessionId, generation) {
      bindings.push({ socketId, paneId, sessionId, generation });
    },
    unbind(socketId, paneId) {
      unbinds.push({ socketId, paneId });
    },
    hostWrite() {
      return 1;
    },
  };
  const manager = new SessionManager({
    store,
    vault: fakeVault,
    pty,
    ssh: fakeSsh,
    approvals,
    hooks,
    home,
    reaper: false,
    ...options,
  });
  t.after(async () => {
    await manager.closeAll();
    store.close();
  });
  return { home, store, pty, approvals, manager, messages, binary, bindings, unbinds };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForLine(manager, sessionId, needle, timeoutMs = 5000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (manager.bufferLines(sessionId).some((line) => line.includes(needle))) return;
    await wait(25);
  }
  throw new Error(`timed out waiting for ${needle}`);
}

function snapshotText(messages) {
  const chunks = messages
    .filter((entry) => entry.payload?.type === "snapshot-chunk")
    .sort((left, right) => left.payload.index - right.payload.index)
    .map((entry) => Buffer.from(entry.payload.b64, "base64"));
  return Buffer.concat(chunks).toString("utf8");
}

test("persistent screen keeps output while detached and serves both views", async (t) => {
  const { manager, pty } = setup(t);
  const session = await manager.create({ kind: "local", cols: 80, rows: 24 });
  assert.equal(session.state, "detached");
  assert.equal(session.paneId, null);
  const handle = pty.handles[0];
  handle.emitData("HELLO\r\nWORLD\r\n");
  await wait(30);

  assert.deepEqual(manager.bufferLines(session.id), ["HELLO", "WORLD"]);
  const screen = manager.screen(session.id, { view: "screen" });
  assert.equal(screen.lines.includes("WORLD"), true);
  const scrollback = manager.screen(session.id, { view: "scrollback" });
  assert.deepEqual(scrollback.lines, ["HELLO", "WORLD"]);
  const ansi = manager.screen(session.id, { view: "scrollback", ansi: true });
  assert.match(ansi.ansi, /HELLO/);
  assert.equal(ansi.truncated, false);
});

test("attach sends a complete snapshot barrier and reattach invalidates the old pane", async (t) => {
  const { manager, pty, messages, bindings, unbinds } = setup(t);
  const session = await manager.create({ kind: "local", cols: 80, rows: 24 });
  const handle = pty.handles[0];
  handle.emitData("BEFORE_ATTACH\r\n");
  await wait(30);

  const first = await manager.attach(session.id, "sockA");
  const start = messages.find((entry) => entry.payload?.type === "snapshot-start");
  const end = messages.find((entry) => entry.payload?.type === "snapshot-end");
  assert.equal(start.payload.sessionId, session.id);
  assert.equal(start.payload.pane, first.paneId);
  assert.equal(start.payload.seq, end.payload.seq);
  assert.match(snapshotText(messages), /BEFORE_ATTACH/);
  assert.equal(bindings.at(-1).socketId, "sockA");

  const second = await manager.attach(session.id, "sockB");
  assert.notEqual(second.paneId, first.paneId);
  assert.equal(unbinds.at(-1).socketId, "sockA");
  assert.equal(bindings.at(-1).socketId, "sockB");
  assert.equal(messages.some((entry) => entry.payload?.type === "status" && entry.payload.state === "detached" && entry.socketId === "sockA"), true);

  handle.emitData("AFTER_ATTACH\r\n");
  await wait(30);
  assert.match(snapshotText(messages), /BEFORE_ATTACH/);
  assert.deepEqual(manager.bufferLines(session.id), ["BEFORE_ATTACH", "AFTER_ATTACH"]);
});

test("send appends CR and brackets only when the emulator enables paste", async (t) => {
  const { manager, pty } = setup(t);
  const session = await manager.create({ kind: "local", cols: 80, rows: 24 });
  const handle = pty.handles[0];
  manager.send(session.id, { text: "echo hi", enter: true });
  assert.equal(handle.writes.at(-1).toString(), "echo hi\r");
  handle.emitData("\x1b[?2004h");
  await wait(20);
  manager.send(session.id, { text: "paste", bracketedPaste: true, enter: true });
  assert.equal(handle.writes.at(-1).toString(), "\x1b[200~paste\x1b[201~\r");
  assert.throws(
    () => manager.send(session.id, { text: "a", b64: "YQ==" }),
    (error) => error.code === "E_HTTP_BODY",
  );
});

test("wait matches literal and regex output and times out with a screen", async (t) => {
  const { manager, pty } = setup(t);
  const session = await manager.create({ kind: "local", cols: 80, rows: 24 });
  const handle = pty.handles[0];
  const pending = manager.wait(session.id, { match: "READY", timeoutMs: 1000 });
  setTimeout(() => handle.emitData("booting\r\nREADY\r\n"), 30);
  const hit = await pending;
  assert.equal(hit.matched, true);
  assert.equal(hit.line, "READY");

  const regex = manager.wait(session.id, { match: "^DONE:\\s+\\d+$", regex: true, timeoutMs: 1000 });
  setTimeout(() => handle.emitData("\r\nDONE: 42\r\n"), 30);
  const regexHit = await regex;
  assert.equal(regexHit.line, "DONE: 42");

  await assert.rejects(
    manager.wait(session.id, { match: "NEVER", timeoutMs: 100 }),
    (error) => error.code === "E_SESSION_TIMEOUT" && Array.isArray(error.details.screen.lines),
  );
});

test("explicit detach enforces maxDetachedSessions while disconnect does not", async (t) => {
  const { manager, store } = setup(t);
  const first = await manager.create({ kind: "local", cols: 80, rows: 24 });
  const second = await manager.create({ kind: "local", cols: 80, rows: 24 });
  store.settings.set(SETTING_KEYS.maxDetachedSessions, "1");
  await manager.attach(first.id, "sockA");
  await manager.attach(second.id, "sockB");
  await manager.detach(first.id);
  await assert.rejects(
    manager.detach(second.id),
    (error) => error.code === "E_SESSION_LIMIT" && error.status === 429,
  );
  await manager.detachSocket("sockB");
  assert.equal(manager.get(second.id).state, "detached");
});

test("geometry is adaptive, fixed-locked and honest for non-resizable PTYs", async (t) => {
  const { manager, pty } = setup(t);
  const session = await manager.create({ kind: "local", cols: 80, rows: 24 });
  const handle = pty.handles[0];
  manager.resize(session.id, 100, 40);
  assert.deepEqual(handle.resizes.at(-1), [100, 40]);
  manager.setGeometry(session.id, { mode: "fixed", cols: 90, rows: 30 });
  assert.equal(manager.get(session.id).geometry.mode, "fixed");
  assert.deepEqual(handle.resizes.at(-1), [90, 30]);
  manager.resize(session.id, 120, 50);
  assert.deepEqual(handle.resizes.at(-1), [90, 30]);

  const scripted = await manager.create({ kind: "local", cols: 80, rows: 24 });
  pty.handles.at(-1).resizable = false;
  // create() already captured the fake's default; re-read via a dedicated session
  const record = manager.resolve(scripted.id);
  record.geometry = { ...record.geometry, resizable: false };
  assert.throws(
    () => manager.setGeometry(scripted.id, { cols: 90 }),
    (error) => error.code === "E_PTY_NOT_RESIZABLE",
  );
});

test("idle TTL sweep removes a detached session", async (t) => {
  let clock = 0;
  const { manager, store } = setup(t, { now: () => clock });
  store.settings.set(SETTING_KEYS.detachedIdleTtlSeconds, "60");
  const session = await manager.create({ kind: "local", cols: 80, rows: 24 });
  clock = 61_000;
  manager.sweep();
  await wait(20);
  assert.equal(manager.get(session.id), null);
});

test("approvalOnDetach keeps or cancels pending approvals", async (t) => {
  const { manager, store, approvals } = setup(t);
  const session = await manager.create({ kind: "local", cols: 80, rows: 24 });
  await manager.attach(session.id, "sockA");
  const kept = approvals.create({
    scriptletId: 1,
    sessionId: session.id,
    pane: manager.get(session.id).paneId,
    name: "keep",
    body: "echo keep",
  });
  await manager.detach(session.id);
  assert.equal(approvals.list().some((entry) => entry.id === kept.id), true);

  store.settings.set(SETTING_KEYS.approvalOnDetach, "cancel");
  await manager.attach(session.id, "sockB");
  approvals.create({
    scriptletId: 2,
    sessionId: session.id,
    pane: manager.get(session.id).paneId,
    name: "cancel",
    body: "echo cancel",
  });
  await manager.detach(session.id);
  assert.equal(approvals.list().length, 0);
});

test("snapshot chunks by wire size and restores hidden-cursor state", async (t) => {
  const { manager, pty, messages } = setup(t);
  const session = await manager.create({ kind: "local", cols: 80, rows: 24 });
  const handle = pty.handles[0];
  let colored = "";
  for (let index = 0; index < 2000; index += 1) {
    const red = (index * 37) % 256;
    const green = (index * 59) % 256;
    const blue = (index * 83) % 256;
    colored += `\x1b[38;2;${red};${green};${blue}m\x1b[48;2;${blue};${red};${green}mLARGE_${String(index).padStart(4, "0")} ${"C".repeat(60)}\x1b[0m\r\n`;
  }
  handle.emitData(colored);
  await waitForLine(manager, session.id, "LARGE_1999");
  handle.emitData("\x1b[?25l");
  await wait(20);
  await manager.attach(session.id, "sock");
  const start = messages.find((entry) => entry.payload?.type === "snapshot-start");
  assert.equal(start.payload.totalChunks >= 2, true);
  assert.equal(start.payload.totalBytes > 192 * 1024, true);
  const text = snapshotText(messages);
  assert.equal(Buffer.byteLength(text, "utf8"), start.payload.totalBytes);
  assert.equal(text.includes("\x1b[?25l"), true);
});

test("an over-cap snapshot reports truncated and falls back", async (t) => {
  const { manager, pty, messages } = setup(t, { maxSnapshotBytes: 1000 });
  const session = await manager.create({ kind: "local", cols: 80, rows: 24 });
  const handle = pty.handles[0];
  let colored = "";
  for (let index = 0; index < 2000; index += 1) {
    const red = (index * 37) % 256;
    const green = (index * 59) % 256;
    const blue = (index * 83) % 256;
    colored += `\x1b[38;2;${red};${green};${blue}m\x1b[48;2;${blue};${red};${green}MBIG_${String(index).padStart(5, "0")} ${"C".repeat(60)}\x1b[0m\r\n`;
  }
  handle.emitData(colored);
  await waitForLine(manager, session.id, "BIG_01999", 5000);
  await manager.attach(session.id, "sock");
  const start = messages.find((entry) => entry.payload?.type === "snapshot-start");
  assert.equal(start.payload.truncated, true);
  assert.equal(start.payload.totalBytes <= 4 * 1024 * 1024, true);
});

test("headless creation is refused at the detached cap", async (t) => {
  const { manager, store } = setup(t);
  store.settings.set(SETTING_KEYS.maxDetachedSessions, "1");
  await manager.create({ kind: "local", cols: 80, rows: 24 });
  await assert.rejects(
    manager.create({ kind: "local", cols: 80, rows: 24 }),
    (error) => error.code === "E_SESSION_LIMIT" && error.status === 429,
  );
});

test("alternate-screen buffers reject clear/ansi but still serve the visible grid", async (t) => {
  const { manager, pty } = setup(t);
  const session = await manager.create({ kind: "local", cols: 80, rows: 24 });
  const handle = pty.handles[0];
  handle.emitData("\x1b[?1049h\x1b[H\x1b[2JALT_LINE");
  await wait(30);
  const screen = manager.screen(session.id, { view: "screen" });
  assert.equal(screen.activeBuffer, "alternate");
  assert.equal(screen.lines.includes("ALT_LINE"), true);
  assert.throws(
    () => manager.screen(session.id, { view: "screen", ansi: true }),
    (error) => error.code === "E_BUFFER_ALT_SCREEN" && error.status === 409,
  );
  assert.throws(
    () => manager.clearBuffer(session.id),
    (error) => error.code === "E_BUFFER_ALT_SCREEN" && error.status === 409,
  );
});

test("residual chunks during the snapshot barrier are replayed exactly once", async (t) => {
  const { manager, pty, messages } = setup(t);
  const session = await manager.create({ kind: "local", cols: 80, rows: 24 });
  const handle = pty.handles[0];
  handle.emitData("BEFORE\r\n");
  await wait(20);
  const attaching = manager.attach(session.id, "sock");
  handle.emitData("DURING\r\n");
  await attaching;
  await wait(30);
  const lines = manager.bufferLines(session.id);
  assert.deepEqual(lines, ["BEFORE", "DURING"]);
  const snapshot = snapshotText(messages);
  assert.match(snapshot, /BEFORE/);
  assert.equal(snapshot.includes("DURING"), false);
});

test("regex wait rejects a catastrophic pattern with E_SESSION_PATTERN", async (t) => {
  const { manager, pty } = setup(t);
  const session = await manager.create({ kind: "local", cols: 80, rows: 24 });
  const handle = pty.handles[0];
  handle.emitData(`${"a".repeat(30)}!\r\n`);
  await wait(30);
  await assert.rejects(
    manager.wait(session.id, { match: "(a+)+$", regex: true, timeoutMs: 1000 }),
    (error) => error.code === "E_SESSION_PATTERN",
  );
});
