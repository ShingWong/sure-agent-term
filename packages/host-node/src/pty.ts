// SPDX-License-Identifier: MIT
// createPtyPort: node-pty first, POSIX `script` fallback. The fallback is a
// process, not an emulator: resize is best effort because `script` does not
// expose the child's terminal size.
//
// No shell is used to spawn the requested command. On Linux `script -c` needs a
// single command string, so every argv element is POSIX-quoted; macOS takes the
// command and arguments as separate argv entries and nothing is re-quoted.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";

import { TermError } from "./errors.js";
import type { PtyHandle, PtyPort, PtySpawnOptions } from "./ports.js";

/**
 * Host bootstrap secrets must never reach a child shell. `env` in a pane is
 * readable by the user and is captured in the live buffer, so keep the host
 * process's credentials out of it even when the caller passes no explicit env.
 */
const SENSITIVE_CHILD_ENV = new Set([
  "SURE_TERM_ADMIN_PASSWORD",
  "SURE_TERM_VAULT_PASSPHRASE",
  "SURE_TERM_ADMIN_EMAIL",
  "SURE_TERM_UPDATE_URL",
]);

function childEnvironment(extra: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || SENSITIVE_CHILD_ENV.has(key)) continue;
    env[key] = value;
  }
  for (const [key, value] of Object.entries(extra ?? {})) env[key] = value;
  return env;
}

export interface NodePtyDisposable {
  dispose(): void;
}

export interface NodePtyProcess {
  readonly pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  pause?(): void;
  resume?(): void;
  kill(signal?: string): void;
  onData(listener: (data: string) => void): NodePtyDisposable;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): NodePtyDisposable;
}

export interface NodePtyModule {
  spawn(
    file: string,
    args: string[],
    options: {
      name?: string;
      cols: number;
      rows: number;
      cwd?: string;
      env?: Record<string, string>;
    },
  ): NodePtyProcess;
}

export interface CreatePtyPortOptions {
  /** Override for tests; defaults to process.platform. */
  platform?: NodeJS.Platform;
  /** Guarded loader for node-pty; defaults to a dynamic import. */
  importer?: () => Promise<unknown>;
  /** Override script discovery. `null` disables the fallback. */
  scriptPath?: string | null;
}

type Backend =
  | { readonly kind: "node-pty"; readonly module: NodePtyModule }
  | { readonly kind: "script"; readonly path: string }
  | { readonly kind: "none" };

const PRE_LISTENER_LIMIT = 64 * 1024;

/**
 * The packaged SEA extracts node-pty's runtime files under SURE_TERM_UI_DIR
 * (see scripts/package.mjs). Prefer that copy over a bare `import("node-pty")`,
 * which a SEA cannot resolve from its embedded module map.
 */
function packagedNodePtyEntry(): string | null {
  const uiDir = process.env.SURE_TERM_UI_DIR;
  if (typeof uiDir !== "string" || uiDir.length === 0) return null;
  const entry = join(uiDir, "node-pty", "lib", "index.js");
  try {
    return statSync(entry).isFile() ? entry : null;
  } catch {
    return null;
  }
}

/**
 * Load node-pty for both source and packaged runs. A packaged SEA prefers the
 * copy extracted under SURE_TERM_UI_DIR; a source checkout falls back to the
 * bare module specifier.
 */
export async function loadNodePty(): Promise<unknown> {
  const packaged = packagedNodePtyEntry();
  return packaged !== null ? import(pathToFileURL(packaged).href) : import("node-pty");
}

function findExecutable(name: string): string | null {
  const paths = (process.env.PATH ?? "").split(delimiter);
  for (const dir of paths) {
    if (dir.length === 0) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Keep looking.
    }
  }
  return null;
}

/** Quote one argv element for a POSIX shell without allowing substitutions. */
export function quotePosixArg(value: string): string {
  if (value.length === 0) return "''";
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function commandString(command: string, args: readonly string[]): string {
  return [command, ...args].map(quotePosixArg).join(" ");
}

/**
 * util-linux `script -c` executes the command through `$SHELL -c`; if that is
 * fish/csh, POSIX single-quoting can break out. Force `/bin/sh` for the outer
 * invocation. macOS takes the command and argv separately and does not need it.
 */
export function scriptInvocation(
  platform: NodeJS.Platform,
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): { args: string[]; env: Record<string, string> } {
  const childEnv: Record<string, string> = { ...env };
  if (platform === "darwin") {
    return { args: ["-q", "/dev/null", command, ...args], env: childEnv };
  }
  childEnv.SHELL = "/bin/sh";
  return { args: ["-qefc", commandString(command, args), "/dev/null"], env: childEnv };
}

function validSize(cols: number, rows: number): void {
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) {
    throw new TermError("E_PTY_INVALID", "cols and rows must be positive integers");
  }
}

function toBytes(data: string | Buffer): Uint8Array {
  return typeof data === "string" ? Buffer.from(data, "utf8") : new Uint8Array(data);
}

/**
 * Bounded pre-subscription buffer plus listener sets. PTY output can arrive
 * between spawn() and the caller's first onData(), so up to 64 KiB is replayed
 * once. Nothing grows without bound; after the first subscriber bytes flow
 * straight through.
 */
class ListenerHub {
  readonly #data = new Set<(data: Uint8Array) => void>();
  readonly #exit = new Set<(code: number | null, signal: string | null) => void>();
  #pending: Uint8Array[] = [];
  #pendingBytes = 0;
  #exited = false;
  #exitCode: number | null = null;
  #exitSignal: string | null = null;

  get exited(): boolean {
    return this.#exited;
  }

  onData(listener: (data: Uint8Array) => void): () => void {
    if (this.#exited) return () => {};
    this.#data.add(listener);
    if (this.#pending.length > 0) {
      const replay = this.#pending;
      this.#pending = [];
      this.#pendingBytes = 0;
      for (const chunk of replay) listener(chunk);
    }
    return () => this.#data.delete(listener);
  }

  onExit(listener: (code: number | null, signal: string | null) => void): () => void {
    if (this.#exited) {
      listener(this.#exitCode, this.#exitSignal);
      return () => {};
    }
    this.#exit.add(listener);
    return () => this.#exit.delete(listener);
  }

  data(chunk: Uint8Array): void {
    if (this.#exited) return;
    if (this.#data.size > 0) {
      for (const listener of [...this.#data]) listener(chunk);
      return;
    }
    if (this.#pendingBytes + chunk.byteLength > PRE_LISTENER_LIMIT) {
      this.#pending = [];
      this.#pendingBytes = 0;
      return;
    }
    this.#pending.push(chunk);
    this.#pendingBytes += chunk.byteLength;
  }

  finish(code: number | null, signal: string | null): void {
    if (this.#exited) return;
    this.#exited = true;
    this.#exitCode = code;
    this.#exitSignal = signal;
    this.#pending = [];
    this.#pendingBytes = 0;
    this.#data.clear();
    const listeners = [...this.#exit];
    this.#exit.clear();
    for (const listener of listeners) listener(code, signal);
  }
}

class NodePtyHandle implements PtyHandle {
  readonly pid: number;
  readonly resizable = true;
  readonly pausable: boolean;
  readonly #process: NodePtyProcess;
  readonly #hub = new ListenerHub();
  #subscriptions: NodePtyDisposable[] = [];

  constructor(process: NodePtyProcess) {
    this.#process = process;
    this.pid = process.pid;
    this.pausable = typeof process.pause === "function" && typeof process.resume === "function";
    this.#subscriptions.push(
      process.onData((data) => {
        this.#hub.data(toBytes(data));
      }),
    );
    this.#subscriptions.push(
      process.onExit(({ exitCode, signal }) => {
        this.#hub.finish(exitCode, signal === undefined ? null : String(signal));
        this.#unsubscribe();
      }),
    );
  }

  write(data: Uint8Array): void {
    if (this.#hub.exited) throw new TermError("E_PTY_CLOSED", "the PTY has exited");
    this.#process.write(
      Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8"),
    );
  }

  resize(cols: number, rows: number): void {
    validSize(cols, rows);
    if (this.#hub.exited) return;
    this.#process.resize(cols, rows);
  }

  pause(): void {
    this.#process.pause?.();
  }

  resume(): void {
    this.#process.resume?.();
  }

  kill(signal?: string): void {
    if (this.#hub.exited) return;
    this.#process.kill(signal ?? "SIGTERM");
  }

  onData(listener: (data: Uint8Array) => void): () => void {
    return this.#hub.onData(listener);
  }

  onExit(listener: (code: number | null, signal: string | null) => void): () => void {
    return this.#hub.onExit(listener);
  }

  #unsubscribe(): void {
    for (const subscription of this.#subscriptions) {
      try {
        subscription.dispose();
      } catch {
        // The process is already gone; a failed dispose changes nothing.
      }
    }
    this.#subscriptions = [];
  }
}

class ScriptHandle implements PtyHandle {
  readonly pid: number;
  readonly resizable = false;
  readonly pausable = true;
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #hub = new ListenerHub();
  #cleaned = false;

  constructor(child: ChildProcessWithoutNullStreams) {
    this.#child = child;
    this.pid = child.pid ?? -1;

    const onData = (data: Buffer): void => this.#hub.data(toBytes(data));
    const onError = (): void => this.#finish(null, null);
    const onClose = (code: number | null, signal: string | null): void => this.#finish(code, signal);

    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", onError);
    child.on("close", onClose);
    // Writing to a child that is exiting emits EPIPE on stdin; without a
    // listener that is an uncaught event and takes down the host. Keep a
    // permanent no-op after cleanup as well.
    child.stdin.on("error", onError);
    child.stdin.on("error", () => {});

    this.#cleanup = (): void => {
      if (this.#cleaned) return;
      this.#cleaned = true;
      child.stdout.removeListener("data", onData);
      child.stderr.removeListener("data", onData);
      child.removeListener("error", onError);
      child.removeListener("close", onClose);
      child.stdin.removeListener("error", onError);
    };
  }

  #cleanup: () => void;

  write(data: Uint8Array): void {
    if (this.#hub.exited) throw new TermError("E_PTY_CLOSED", "the PTY has exited");
    if (this.#child.stdin.destroyed) {
      throw new TermError("E_PTY_CLOSED", "the PTY stdin is closed");
    }
    try {
      this.#child.stdin.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    } catch (error) {
      this.#finish(null, null);
      throw new TermError("E_PTY_CLOSED", "the PTY stdin is closed", { cause: error });
    }
  }

  resize(cols: number, rows: number): void {
    validSize(cols, rows);
    // `script` owns the child terminal; there is no portable way to resize it.
  }

  pause(): void {
    this.#child.stdout.pause();
    this.#child.stderr.pause();
  }

  resume(): void {
    this.#child.stdout.resume();
    this.#child.stderr.resume();
  }

  kill(signal?: string): void {
    if (this.#hub.exited) return;
    this.#child.kill((signal as NodeJS.Signals | undefined) ?? "SIGTERM");
  }

  onData(listener: (data: Uint8Array) => void): () => void {
    return this.#hub.onData(listener);
  }

  onExit(listener: (code: number | null, signal: string | null) => void): () => void {
    return this.#hub.onExit(listener);
  }

  #finish(code: number | null, signal: string | null): void {
    this.#cleanup();
    this.#hub.finish(code, signal);
  }
}

class HostPtyPort implements PtyPort {
  readonly #platform: NodeJS.Platform;
  readonly #options: CreatePtyPortOptions;
  #backend: Promise<Backend> | null = null;

  constructor(options: CreatePtyPortOptions) {
    this.#options = options;
    this.#platform = options.platform ?? process.platform;
  }

  #resolve(): Promise<Backend> {
    if (this.#backend !== null) return this.#backend;
    this.#backend = this.#load();
    return this.#backend;
  }

  async #load(): Promise<Backend> {
    const importer = this.#options.importer ?? loadNodePty;
    try {
      const loaded = await importer();
      const module = (loaded as { spawn?: unknown; default?: { spawn?: unknown } }).spawn
        ? (loaded as NodePtyModule)
        : ((loaded as { default?: NodePtyModule }).default ?? null);
      if (module && typeof module.spawn === "function") {
        return { kind: "node-pty", module };
      }
    } catch {
      // A missing native addon is a capability gap, not a crash.
    }

    if (this.#platform === "win32") return { kind: "none" };
    if (this.#options.scriptPath === null) return { kind: "none" };
    let scriptPath: string | null = this.#options.scriptPath ?? findExecutable("script");
    if (this.#options.scriptPath !== undefined && scriptPath !== null) {
      try {
        accessSync(scriptPath, constants.X_OK);
      } catch {
        scriptPath = null;
      }
    }
    return scriptPath ? { kind: "script", path: scriptPath } : { kind: "none" };
  }

  async available(): Promise<boolean> {
    return (await this.#resolve()).kind !== "none";
  }

  async spawn(options: PtySpawnOptions): Promise<PtyHandle> {
    validSize(options.cols, options.rows);
    if (typeof options.command !== "string" || options.command.length === 0) {
      throw new TermError("E_PTY_INVALID", "command must be a non-empty string");
    }
    const backend = await this.#resolve();

    if (backend.kind === "node-pty") {
      const env = childEnvironment(options.env);
      try {
        const child = backend.module.spawn(options.command, [...(options.args ?? [])], {
          name: "xterm-256color",
          cols: options.cols,
          rows: options.rows,
          cwd: options.cwd ?? process.cwd(),
          env,
        });
        return new NodePtyHandle(child);
      } catch (error) {
        throw new TermError("E_PTY_UNAVAILABLE", "node-pty could not spawn the command", {
          cause: error,
        });
      }
    }

    if (backend.kind === "script") {
      const env = childEnvironment(options.env);
      const invocation = scriptInvocation(
        this.#platform,
        options.command,
        options.args ?? [],
        env,
      );

      try {
        const child = spawn(backend.path, invocation.args, {
          cwd: options.cwd ?? process.cwd(),
          env: invocation.env,
          stdio: ["pipe", "pipe", "pipe"],
        });
        return new ScriptHandle(child);
      } catch (error) {
        throw new TermError("E_PTY_UNAVAILABLE", "script could not start the command", {
          cause: error,
        });
      }
    }

    throw new TermError("E_PTY_UNAVAILABLE", "no PTY implementation is available");
  }
}

/**
 * Create a PTY port for the current platform. node-pty is attempted through a
 * guarded dynamic import; the fallback is `script`. On Windows, a failed
 * node-pty load reports E_PTY_UNAVAILABLE instead of emulating a terminal.
 */
export function createPtyPort(options: CreatePtyPortOptions = {}): PtyPort {
  return new HostPtyPort(options);
}
