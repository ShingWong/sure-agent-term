// SPDX-License-Identifier: MIT
// createSshPort: ssh2 Client wrapper with PTY shell sessions and an explicit
// host-key policy. Credentials come from the vault; this module never logs a
// password, private key or token.
//
// Policy:
//   strict      - the host key must already be known and match; unknown keys
//                 are rejected before a connection is attempted.
//   accept-new  - an unknown key is accepted and stored on first use; a changed
//                 key is still rejected (this is trust-on-first-use, not trust
//                 every time).
//
// The default host-key store is in memory. M2b wires a persistent store, so a
// restart re-runs first-use acceptance unless the caller injects one.

import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";

import { TermError } from "./errors.js";
import type { SshConnectOptions, SshPort, SshSession } from "./ports.js";

export interface SshStreamLike extends EventEmitter {
  write(data: string | Uint8Array): unknown;
  setWindow(rows: number, cols: number, height: number, width: number): void;
  pause?(): void;
  resume?(): void;
  end(): void;
}

export interface SshClientConfig {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string | Uint8Array;
  readyTimeout: number;
  hostVerifier: (key: Uint8Array, callback?: (valid: boolean) => void) => boolean;
}

export interface SshClientLike extends EventEmitter {
  connect(config: SshClientConfig): void;
  end(): void;
  shell(
    options: { term: string; cols: number; rows: number },
    callback: (error: Error | null, stream?: SshStreamLike) => void,
  ): void;
}

export type SshClientFactory = () => SshClientLike | Promise<SshClientLike>;

/** Host-key fingerprint store. Keys are `sha256:<base64>` strings. */
export interface HostKeyStore {
  get(host: string, port: number): Promise<string | null>;
  set(host: string, port: number, fingerprint: string): Promise<void>;
  /** Atomically record a first-use key; false means another writer won. */
  setIfAbsent(host: string, port: number, fingerprint: string): Promise<boolean>;
}

export class MemoryHostKeyStore implements HostKeyStore {
  readonly #keys = new Map<string, string>();

  #id(host: string, port: number): string {
    return `${host.toLowerCase()}:${port}`;
  }

  async get(host: string, port: number): Promise<string | null> {
    return this.#keys.get(this.#id(host, port)) ?? null;
  }

  async set(host: string, port: number, fingerprint: string): Promise<void> {
    this.#keys.set(this.#id(host, port), fingerprint);
  }

  async setIfAbsent(host: string, port: number, fingerprint: string): Promise<boolean> {
    const id = this.#id(host, port);
    if (this.#keys.has(id)) return false;
    this.#keys.set(id, fingerprint);
    return true;
  }
}

/**
 * Persist host-key fingerprints in the store's settings table. M2b wires this
 * into the server and CLI so a restart does not silently re-run first-use trust.
 */
export class StoreHostKeyStore implements HostKeyStore {
  readonly #settings: {
    get(key: string): string | null;
    set(key: string, value: string): void;
    setIfAbsent(key: string, value: string): boolean;
  };

  constructor(settings: {
    get(key: string): string | null;
    set(key: string, value: string): void;
    setIfAbsent(key: string, value: string): boolean;
  }) {
    this.#settings = settings;
  }

  #id(host: string, port: number): string {
    return `hostkey:${host.toLowerCase()}:${port}`;
  }

  async get(host: string, port: number): Promise<string | null> {
    return this.#settings.get(this.#id(host, port));
  }

  async set(host: string, port: number, fingerprint: string): Promise<void> {
    this.#settings.set(this.#id(host, port), fingerprint);
  }

  async setIfAbsent(host: string, port: number, fingerprint: string): Promise<boolean> {
    return this.#settings.setIfAbsent(this.#id(host, port), fingerprint);
  }
}

export function hostKeyFingerprint(key: Uint8Array): string {
  return `sha256:${createHash("sha256").update(key).digest("base64")}`;
}

export interface CreateSshPortOptions {
  clientFactory?: SshClientFactory;
  hostKeyStore?: HostKeyStore;
  readyTimeoutMs?: number;
}

function positiveSize(cols: number, rows: number): void {
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) {
    throw new TermError("E_SSH_CONNECT", "cols and rows must be positive integers");
  }
}

function portNumber(value: number | undefined): number {
  if (value === undefined) return 22;
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new TermError("E_SSH_CONNECT", "port must be an integer in 1..65535");
  }
  return value;
}

function toBytes(data: Uint8Array): Uint8Array {
  return new Uint8Array(data);
}

class SshSessionImpl implements SshSession {
  readonly id: string;
  readonly pausable = true;
  readonly #client: SshClientLike;
  #stream: SshStreamLike | null = null;
  #finished = false;
  #reason = "closed";
  #detach: (() => void) | null = null;
  readonly #data = new Set<(data: Uint8Array) => void>();
  readonly #exit = new Set<(reason: string) => void>();
  readonly #pending: Uint8Array[] = [];
  #pendingBytes = 0;

  constructor(client: SshClientLike, id: string) {
    this.#client = client;
    this.id = id;
    // Keep one no-op error listener for the whole client lifetime. Teardown
    // removes the stateful listener; a late socket error after end() must not
    // become an uncaught EventEmitter 'error'.
    this.#client.on("error", () => {});
  }

  attach(stream: SshStreamLike): void {
    this.#stream = stream;
    const onData = (data: Buffer | Uint8Array): void => {
      if (this.#finished) return;
      const chunk = toBytes(data);
      if (this.#data.size === 0) {
        // The SSH banner/MOTD can arrive before the caller attaches onData.
        // Hold a bounded prefix rather than dropping the first prompt.
        if (this.#pendingBytes < 64 * 1024) {
          this.#pending.push(chunk);
          this.#pendingBytes += chunk.length;
        }
        return;
      }
      for (const listener of [...this.#data]) listener(chunk);
    };
    const onClose = (code?: number | null, signal?: string | null): void => {
      const reason =
        typeof code === "number" ? `exit:${code}` : signal ? `signal:${signal}` : "closed";
      this.#finish(reason);
    };
    const onStreamError = (): void => this.#finish("error");
    const onClientClose = (): void => this.#finish("closed");
    const onClientError = (): void => this.#finish("error");

    stream.on("data", onData);
    stream.on("close", onClose);
    stream.on("error", onStreamError);
    this.#client.on("close", onClientClose);
    this.#client.on("error", onClientError);

    this.#detach = () => {
      stream.removeListener("data", onData);
      stream.removeListener("close", onClose);
      stream.removeListener("error", onStreamError);
      this.#client.removeListener("close", onClientClose);
      this.#client.removeListener("error", onClientError);
    };
  }

  write(data: Uint8Array): void {
    if (this.#finished || this.#stream === null) {
      throw new TermError("E_SSH_CLOSED", "the SSH session is closed");
    }
    this.#stream.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  }

  resize(cols: number, rows: number): void {
    positiveSize(cols, rows);
    if (this.#finished || this.#stream === null) return;
    this.#stream.setWindow(rows, cols, 0, 0);
  }

  pause(): void {
    this.#stream?.pause?.();
  }

  resume(): void {
    this.#stream?.resume?.();
  }

  async close(): Promise<void> {
    if (this.#finished) return;
    const stream = this.#stream;
    try {
      stream?.end();
    } catch {
      // The remote may already be gone.
    }
    try {
      this.#client.end();
    } catch {
      // Idempotent close.
    }
    this.#finish("closed");
  }

  onData(listener: (data: Uint8Array) => void): () => void {
    if (this.#finished) return () => {};
    this.#data.add(listener);
    if (this.#pending.length > 0) {
      const pending = this.#pending.splice(0);
      this.#pendingBytes = 0;
      for (const chunk of pending) listener(chunk);
    }
    return () => this.#data.delete(listener);
  }

  onExit(listener: (reason: string) => void): () => void {
    if (this.#finished) {
      listener(this.#reason);
      return () => {};
    }
    this.#exit.add(listener);
    return () => this.#exit.delete(listener);
  }

  #finish(reason: string): void {
    if (this.#finished) return;
    this.#finished = true;
    this.#reason = reason;
    this.#detach?.();
    this.#detach = null;
    this.#stream = null;
    this.#data.clear();
    this.#pending.length = 0;
    this.#pendingBytes = 0;
    const listeners = [...this.#exit];
    this.#exit.clear();
    for (const listener of listeners) listener(reason);
  }
}

class HostSshPort implements SshPort {
  readonly #store: HostKeyStore;
  readonly #clientFactory: SshClientFactory;
  readonly #readyTimeout: number;

  constructor(options: CreateSshPortOptions) {
    this.#store = options.hostKeyStore ?? new MemoryHostKeyStore();
    this.#clientFactory = options.clientFactory ?? defaultClientFactory;
    this.#readyTimeout = options.readyTimeoutMs ?? 20_000;
  }

  async connect(options: SshConnectOptions): Promise<SshSession> {
    if (typeof options.host !== "string" || options.host.trim().length === 0) {
      throw new TermError("E_SSH_CONNECT", "host must be a non-empty string");
    }
    if (typeof options.username !== "string" || options.username.length === 0) {
      throw new TermError("E_SSH_CONNECT", "username must be a non-empty string");
    }
    positiveSize(options.cols, options.rows);
    const port = portNumber(options.port);
    const known = await this.#store.get(options.host, port);

    if (options.hostKey === "strict" && known === null) {
      throw new TermError("E_SSH_HOST_KEY", "the SSH host key is not known", {
        status: 403,
        details: { host: options.host, port, reason: "unknown" },
      });
    }

    let client: SshClientLike;
    try {
      client = await this.#clientFactory();
    } catch (error) {
      if (error instanceof TermError) throw error;
      throw new TermError("E_SSH_UNAVAILABLE", "ssh2 is not available", { cause: error });
    }
    // A failed connect removes the stateful listeners then calls end(); keep
    // a permanent no-op so a late socket error is not uncaught.
    client.on("error", () => {});

    let pendingFingerprint: string | null = null;
    // Pin the first accepted key for the whole connection, including a rekey.
    let expected = known;
    let hostKeyRejected = false;
    let settled = false;

    return await new Promise<SshSession>((resolve, reject) => {
      const cleanup = (): void => {
        client.removeListener("ready", onReady);
        client.removeListener("error", onError);
        client.removeListener("close", onClose);
      };

      const fail = (code: string, message: string, details?: Record<string, unknown>): void => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          client.end();
        } catch {
          // The connection never completed.
        }
        reject(new TermError(code, message, {
          status: code === "E_SSH_AUTH" ? 401 : code === "E_SSH_HOST_KEY" ? 403 : 502,
          details,
        }));
      };

      const onError = (error: unknown): void => {
        if (hostKeyRejected) {
          fail("E_SSH_HOST_KEY", "the SSH host key was rejected", {
            host: options.host,
            port,
            reason: "mismatch",
          });
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        if (/authentication|permission denied|all configured/i.test(message)) {
          fail("E_SSH_AUTH", "SSH authentication failed", {
            host: options.host,
            port,
          });
          return;
        }
        fail("E_SSH_CONNECT", "SSH connection failed", { host: options.host, port });
      };

      const onClose = (): void => {
        if (!settled) {
          fail(
            hostKeyRejected ? "E_SSH_HOST_KEY" : "E_SSH_CONNECT",
            hostKeyRejected
              ? "the SSH host key was rejected"
              : "SSH connection closed before the shell opened",
          );
        }
      };

      const openShell = (): void => {
        client.shell(
          { term: "xterm-256color", cols: options.cols, rows: options.rows },
          (error, stream) => {
            if (error || !stream) {
              fail("E_SSH_CONNECT", "SSH shell could not be opened");
              return;
            }
            if (settled) return;
            settled = true;
            cleanup();
            const session = new SshSessionImpl(
              client,
              `${options.host}:${port}:${randomUUID()}`,
            );
            session.attach(stream);
            resolve(session);
          },
        );
      };

      const afterReady = async (): Promise<void> => {
        if (settled) return;
        if (pendingFingerprint !== null && known === null) {
          try {
            const inserted = await this.#store.setIfAbsent(
              options.host,
              port,
              pendingFingerprint,
            );
            if (!inserted) {
              const stored = await this.#store.get(options.host, port);
              if (stored !== pendingFingerprint) {
                fail("E_SSH_HOST_KEY", "the SSH host key changed during first use", {
                  host: options.host,
                  port,
                  reason: "race",
                });
                return;
              }
            }
          } catch {
            fail("E_SSH_HOST_KEY", "the SSH host key could not be recorded", {
              host: options.host,
              port,
              reason: "store-failed",
            });
            return;
          }
          if (settled) return;
        }
        openShell();
      };

      const onReady = (): void => {
        void afterReady();
      };

      const hostVerifier = (
        key: Uint8Array,
        callback?: (valid: boolean) => void,
      ): boolean => {
        const fingerprint = hostKeyFingerprint(key);
        let valid: boolean;
        if (expected !== null) {
          valid = expected === fingerprint;
        } else if (options.hostKey === "accept-new") {
          valid = true;
          pendingFingerprint = fingerprint;
          expected = fingerprint;
        } else {
          valid = false;
        }
        if (!valid) hostKeyRejected = true;
        callback?.(valid);
        return valid;
      };

      client.on("ready", onReady);
      client.on("error", onError);
      client.on("close", onClose);

      const privateKey =
        options.privateKey instanceof Uint8Array
          ? Buffer.from(options.privateKey.buffer, options.privateKey.byteOffset, options.privateKey.byteLength)
          : options.privateKey;

      try {
        client.connect({
          host: options.host,
          port,
          username: options.username,
          password: options.password,
          privateKey,
          readyTimeout: this.#readyTimeout,
          hostVerifier,
        });
      } catch {
        fail("E_SSH_CONNECT", "SSH connection could not start", { host: options.host, port });
      }
    });
  }
}

let ssh2Module: Promise<{ Client: new () => SshClientLike }> | null = null;

async function defaultClientFactory(): Promise<SshClientLike> {
  if (ssh2Module === null) {
    // Keep the specifier a literal: a variable makes esbuild leave a runtime
    // import behind, so the SEA cannot bundle ssh2.
    ssh2Module = import("ssh2").then(
      (module) => module as { Client: new () => SshClientLike },
      (error) => {
        ssh2Module = null;
        throw new TermError("E_SSH_UNAVAILABLE", "ssh2 could not be loaded", { cause: error });
      },
    );
  }
  const module = await ssh2Module;
  if (typeof module.Client !== "function") {
    throw new TermError("E_SSH_UNAVAILABLE", "ssh2 does not export Client");
  }
  return new module.Client();
}

/** Create an SSH port. The client factory is injectable for tests. */
export function createSshPort(options: CreateSshPortOptions = {}): SshPort {
  return new HostSshPort(options);
}
