// SPDX-License-Identifier: MIT
// One running host per SURE_TERM_HOME, plus the 0600 runtime file the CLI uses
// to find it. The lock file is the authority; the runtime file carries the
// bearer token and the bound URL. A live PID is never unlinked just because its
// health probe failed.
import { chmodSync, closeSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

import { TermError } from "./errors.js";

export const LOCK_FILE = "host.lock";
export const RUNTIME_FILE = "host.runtime.json";

export interface RuntimeFile {
  readonly pid: number;
  readonly uiUrl: string;
  readonly token: string;
  readonly startedAt: string;
}

export interface HostLock {
  readonly home: string;
  readonly path: string;
  readonly token: string;
  release(): void;
}

function lockPath(home: string): string {
  return join(home, LOCK_FILE);
}

function runtimePath(home: string): string {
  return join(home, RUNTIME_FILE);
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const text = readFileSync(path, "utf8");
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function numericPid(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ESRCH") {
      return false;
    }
    // EPERM means the PID exists under another user; treat it as live.
    return true;
  }
}

function unlinkQuiet(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone.
  }
}

/** Read the runtime file without probing. Returns null when missing/corrupt. */
export function readRuntimeFile(home: string): RuntimeFile | null {
  const raw = readJson(runtimePath(home));
  if (raw === null) return null;
  const pid = numericPid(raw["pid"]);
  const uiUrl = raw["uiUrl"];
  const token = raw["token"];
  const startedAt = raw["startedAt"];
  if (
    pid === null ||
    typeof uiUrl !== "string" ||
    typeof token !== "string" ||
    typeof startedAt !== "string"
  ) {
    return null;
  }
  return { pid, uiUrl, token, startedAt };
}

export function clearRuntimeFile(home: string, pid: number, token: string): void {
  const current = readRuntimeFile(home);
  if (current !== null && current.pid === pid && current.token === token) {
    unlinkQuiet(runtimePath(home));
  }
}

export function clearLockFile(home: string, pid: number, token: string): void {
  const raw = readJson(lockPath(home));
  if (raw === null) return;
  if (numericPid(raw["pid"]) === pid && raw["token"] === token) unlinkQuiet(lockPath(home));
}

/**
 * Acquire the per-home host lock. A malformed or dead-PID lock is removed and
 * retried once; a live PID always fails with E_HOST_ALREADY_RUNNING.
 */
export function acquireHostLock(home: string, token: string): HostLock {
  const path = lockPath(home);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(path, "wx", 0o600);
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, token, startedAt: new Date().toISOString() }));
      } finally {
        closeSync(fd);
      }
      try {
        chmodSync(path, 0o600);
      } catch {
        // Best effort on Windows.
      }
      return {
        home,
        path,
        token,
        release() {
          clearLockFile(home, process.pid, token);
        },
      };
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : null;
      if (code !== "EEXIST") {
        throw new TermError("E_HOST_BIND", "cannot acquire the host lock", { cause: error });
      }
      const lock = readJson(path);
      const runtime = readRuntimeFile(home);
      const pid = numericPid(lock?.["pid"]) ?? runtime?.pid ?? null;
      if (pid === null || !pidAlive(pid)) {
        unlinkQuiet(path);
        clearRuntimeFile(home, runtime?.pid ?? -1, runtime?.token ?? "");
        continue;
      }
      throw new TermError(
        "E_HOST_ALREADY_RUNNING",
        `host process (pid ${pid}) is already running for this SURE_TERM_HOME; stop it or set a separate SURE_TERM_HOME`,
        { status: 409 },
      );
    }
  }
  throw new TermError("E_HOST_ALREADY_RUNNING", "host lock is held", { status: 409 });
}

export function writeRuntimeFile(home: string, runtime: RuntimeFile): void {
  const target = runtimePath(home);
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileAtomic(temporary, JSON.stringify(runtime));
    renameSync(temporary, target);
    try {
      chmodSync(target, 0o600);
    } catch {
      // Best effort on Windows.
    }
  } catch (error) {
    unlinkQuiet(temporary);
    throw new TermError("E_HOST_BIND", "cannot write host.runtime.json", { cause: error });
  }
}

function writeFileAtomic(path: string, text: string): void {
  writeFileSync(path, text, { mode: 0o600, flag: "wx" });
}

export function controlToken(): string {
  return randomBytes(32).toString("hex");
}

/** 250 ms authenticated loopback probe; verifies the returned PID. */
export async function probeRuntime(runtime: RuntimeFile): Promise<boolean> {
  const base = runtime.uiUrl.endsWith("/") ? runtime.uiUrl : `${runtime.uiUrl}/`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 250);
  timer.unref?.();
  try {
    const response = await fetch(`${base}api/health`, {
      headers: { authorization: `Bearer ${runtime.token}` },
      signal: controller.signal,
    });
    if (!response.ok) return false;
    const body = (await response.json()) as { ok?: unknown; pid?: unknown };
    return body.ok === true && body.pid === runtime.pid;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Resolve a running host for CLI control, throwing the CLI-facing errors. */
export async function runtimeForCli(home: string): Promise<RuntimeFile> {
  const runtime = readRuntimeFile(home);
  if (runtime === null) {
    throw new TermError(
      "E_HOST_NOT_RUNNING",
      "no running sure-agent-term host found; start one with 'sure-agent-term serve --ui'",
      { status: 400 },
    );
  }
  if (!pidAlive(runtime.pid)) {
    unlinkQuiet(runtimePath(home));
    clearLockFile(home, runtime.pid, runtime.token);
    throw new TermError(
      "E_HOST_NOT_RUNNING",
      "no running sure-agent-term host found; start one with 'sure-agent-term serve --ui'",
      { status: 400 },
    );
  }
  if (!(await probeRuntime(runtime))) {
    throw new TermError(
      "E_HOST_UNRESPONSIVE",
      `host pid ${runtime.pid} is alive but did not answer the control probe`,
      { status: 503 },
    );
  }
  return runtime;
}
