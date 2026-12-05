// SPDX-License-Identifier: MIT
// Host port interfaces for sure-agent-term. M2a implements PTY, SSH, vault and
// the deterministic fake brain in packages/host-node/src; the real Positronic
// adapter stays M4. Interfaces are dependency injection points, never a second
// implementation of the core.

/** Options used to start a local terminal process. */
export interface PtySpawnOptions {
  /** Executable to run, for example a shell chosen by the user. */
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: Readonly<Record<string, string>>;
  cols: number;
  rows: number;
}

/** A live terminal child. All methods are host-side and may allocate. */
export interface PtyHandle {
  readonly pid: number;
  /** False when the backend cannot resize the child (POSIX `script`). */
  readonly resizable?: boolean;
  /** False when pause()/resume() are no-ops on this backend (ConPTY). */
  readonly pausable?: boolean;
  /** Write user keystrokes to the child. The core never sees this call. */
  write(data: Uint8Array): void;
  resize(cols: number, rows: number): void;
  /** Pause the source under backpressure, when the backend supports it. */
  pause?(): void;
  /** Resume the source after backpressure clears. */
  resume?(): void;
  kill(signal?: string): void;
  /** Subscribe to child output. Returns an unsubscribe function. */
  onData(listener: (data: Uint8Array) => void): () => void;
  /** Subscribe to exit. Returns an unsubscribe function. */
  onExit(listener: (exitCode: number | null, signal: string | null) => void): () => void;
}

/**
 * PTY boundary. M2 tries `node-pty` first, then a POSIX `script` fallback.
 * Windows without ConPTY support reports `E_PTY_UNAVAILABLE`; it must not
 * emulate a terminal that cannot resize or report a status.
 */
export interface PtyPort {
  /** False when neither implementation can be loaded. */
  available(): Promise<boolean>;
  spawn(options: PtySpawnOptions): Promise<PtyHandle>;
}

/** SSH connection settings. Credentials are supplied by a vault, never logged. */
export interface SshConnectOptions {
  host: string;
  port?: number;
  username: string;
  /** Host key policy. Unknown or changed keys require explicit trust. */
  hostKey: "strict" | "accept-new";
  cols: number;
  rows: number;
  /** Optional password from the vault. Never logged. */
  password?: string;
  /** Optional private key from the vault. Never logged. */
  privateKey?: string | Uint8Array;
}

/** A live SSH shell channel. */
export interface SshSession {
  readonly id: string;
  write(data: Uint8Array): void;
  resize(cols: number, rows: number): void;
  /** Pause the source under backpressure, when the backend supports it. */
  pause?(): void;
  /** Resume the source after backpressure clears. */
  resume?(): void;
  /** False when pause()/resume() are unavailable or no-ops. */
  readonly pausable?: boolean;
  close(): Promise<void>;
  onData(listener: (data: Uint8Array) => void): () => void;
  onExit(listener: (reason: string) => void): () => void;
}

/** SSH boundary, implemented with `ssh2` in M2. */
export interface SshPort {
  connect(options: SshConnectOptions): Promise<SshSession>;
}

/**
 * Vault boundary. A locked vault raises `E_VAULT_LOCKED`; a failed
 * authentication raises `E_VAULT_DECRYPT`. There is no plaintext fallback.
 * Values are opaque bytes: encryption belongs to the vault, not the store.
 */
export interface VaultPort {
  unlock(passphrase: string): Promise<void>;
  lock(): Promise<void>;
  get(name: string): Promise<Uint8Array | null>;
  set(name: string, value: Uint8Array): Promise<void>;
  delete(name: string): Promise<boolean>;
  list(): Promise<readonly string[]>;
}

/** One turn offered to the brain. Bytes stay opaque to the terminal core. */
export interface BrainTurn {
  readonly id: string;
  readonly paneId: number;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly at: string;
}

/** A sibling query. Results are advisory; a missing brain is not fatal. */
export interface BrainQuery {
  readonly text: string;
  readonly limit?: number;
}

/** A sibling result, already normalised by the adapter. */
export interface BrainSibling {
  readonly id: string;
  readonly text: string;
  readonly score?: number;
}

/**
 * Brain boundary. M2 provides a CLI adapter and a deterministic fake; a real
 * Positronic CLI/HTTP adapter is M4. The terminal core never calls this port.
 */
export interface BrainPort {
  ingestTurn(turn: BrainTurn): Promise<void>;
  querySiblings(query: BrainQuery): Promise<readonly BrainSibling[]>;
}

/**
 * A deterministic `BrainPort` for tests and offline use. `FakeBrain` in
 * `brain.ts` implements this: stable ordering, bounded results, no network and
 * no clock.
 */
export interface FakeBrainPort extends BrainPort {
  readonly deterministic: true;
}
