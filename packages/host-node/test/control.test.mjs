// SPDX-License-Identifier: MIT
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  acquireHostLock,
  clearRuntimeFile,
  readRuntimeFile,
  runtimeForCli,
  writeRuntimeFile,
} from "../dist/index.js";

function home(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-control-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the host lock is exclusive and releasable", (t) => {
  const dir = home(t);
  const lock = acquireHostLock(dir, "token-a");
  assert.match(readFileSync(join(dir, "host.lock"), "utf8"), /"pid"/);
  assert.throws(
    () => acquireHostLock(dir, "token-b"),
    (error) => error.code === "E_HOST_ALREADY_RUNNING" && error.status === 409,
  );
  lock.release();
  const second = acquireHostLock(dir, "token-b");
  second.release();
});

test("malformed and dead-PID locks are replaced", (t) => {
  const dir = home(t);
  writeFileSync(join(dir, "host.lock"), "not json");
  const lock = acquireHostLock(dir, "token-a");
  lock.release();

  writeFileSync(
    join(dir, "host.lock"),
    JSON.stringify({ pid: 999999, token: "dead", startedAt: new Date().toISOString() }),
  );
  const replacement = acquireHostLock(dir, "token-b");
  replacement.release();
});

test("runtime files round-trip and only the owner clears them", (t) => {
  const dir = home(t);
  const runtime = {
    pid: process.pid,
    uiUrl: "http://127.0.0.1:8798/",
    token: "token",
    startedAt: new Date().toISOString(),
  };
  writeRuntimeFile(dir, runtime);
  assert.deepEqual(readRuntimeFile(dir), runtime);
  clearRuntimeFile(dir, process.pid, "wrong");
  assert.notEqual(readRuntimeFile(dir), null);
  clearRuntimeFile(dir, process.pid, "token");
  assert.equal(readRuntimeFile(dir), null);
});

test("CLI discovery distinguishes missing, dead and malformed runtime files", async (t) => {
  const dir = home(t);
  await assert.rejects(runtimeForCli(dir), (error) => error.code === "E_HOST_NOT_RUNNING");
  writeFileSync(join(dir, "host.runtime.json"), "not json");
  await assert.rejects(runtimeForCli(dir), (error) => error.code === "E_HOST_NOT_RUNNING");
  writeRuntimeFile(dir, {
    pid: 999999,
    uiUrl: "http://127.0.0.1:8798/",
    token: "token",
    startedAt: new Date().toISOString(),
  });
  await assert.rejects(runtimeForCli(dir), (error) => error.code === "E_HOST_NOT_RUNNING");
});

test("a live PID with a failed probe is unresponsive and its files are kept", async (t) => {
  const dir = home(t);
  writeRuntimeFile(dir, {
    pid: process.pid,
    uiUrl: "http://127.0.0.1:1/",
    token: "token",
    startedAt: new Date().toISOString(),
  });
  await assert.rejects(
    runtimeForCli(dir),
    (error) => error.code === "E_HOST_UNRESPONSIVE",
  );
  assert.notEqual(readRuntimeFile(dir), null);
});
