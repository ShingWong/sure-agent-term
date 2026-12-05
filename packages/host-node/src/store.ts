// SPDX-License-Identifier: MIT
// TermStore: the host's single SQLite database. It uses node:sqlite's
// DatabaseSync and follows the SQLite dialect described by sure-store
// (contracts/engines.json). There is deliberately no second storage engine.
//
// The schema is forward-only and idempotent: every statement is IF NOT EXISTS
// and PRAGMA user_version records the applied version. Migrations add columns or
// tables; they never drop or rename one in place.

import { chmodSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { TermError } from "./errors.js";

export interface HostRecord {
  readonly id: number;
  readonly name: string;
  readonly kind: string;
  readonly address: string;
  readonly port: number;
  readonly username: string;
  readonly geometry: HostGeometry | null;
  readonly created_at: string;
}

export interface HostGeometry {
  readonly mode: "adaptive" | "fixed";
  readonly cols: number;
  readonly rows: number;
  readonly fontScale: "none" | "fit-floor";
  readonly minFontPx: number;
}

export interface HostInput {
  name: string;
  kind: string;
  address: string;
  port: number;
  username: string;
  geometry?: HostGeometry | null;
}

export interface GroupRecord {
  readonly id: number;
  readonly name: string;
  readonly created_at: string;
}

export interface SecretRecord {
  readonly name: string;
  readonly ciphertext: string;
  readonly iv: string;
  readonly tag: string;
  readonly created_at: string;
}

export interface SecretInput {
  readonly name: string;
  readonly ciphertext: string;
  readonly iv: string;
  readonly tag: string;
}

export interface ScriptletRecord {
  readonly id: number;
  readonly name: string;
  readonly mode: string;
  readonly body: string;
  readonly created_at: string;
}

export interface ScriptletInput {
  readonly name: string;
  readonly mode: string;
  readonly body: string;
}

export interface TermStoreOptions {
  /** Override SURE_TERM_HOME, mainly for tests and embedding. */
  home?: string;
  /** Database file name inside the home directory. */
  filename?: string;
}

const SCHEMA_VERSION = 2;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS hosts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  address TEXT NOT NULL,
  port INTEGER NOT NULL,
  username TEXT NOT NULL,
  geometry_json TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS group_hosts (
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  host_id INTEGER NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, host_id)
) STRICT;

CREATE TABLE IF NOT EXISTS secrets (
  name TEXT PRIMARY KEY,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  tag TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS scriptlets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  mode TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
`;

function now(): string {
  return new Date().toISOString();
}

function number(value: number | bigint): number {
  return typeof value === "bigint" ? Number(value) : value;
}

function required(value: string, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TermError("E_STORE_INVALID", `${field} must be a non-empty string`);
  }
  return value;
}

function text(value: string, field: string): string {
  if (typeof value !== "string") {
    throw new TermError("E_STORE_INVALID", `${field} must be a string`);
  }
  return value;
}

function port(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new TermError("E_STORE_INVALID", "port must be an integer in 1..65535");
  }
  return value;
}

function asHost(row: Record<string, unknown>): HostRecord {
  return {
    id: number(row.id as number | bigint),
    name: String(row.name),
    kind: String(row.kind),
    address: String(row.address),
    port: number(row.port as number | bigint),
    username: String(row.username),
    geometry: parseGeometry(row.geometry_json),
    created_at: String(row.created_at),
  };
}

function parseGeometry(value: unknown): HostGeometry | null {
  if (typeof value !== "string" || value.length === 0) return null;
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      (parsed.mode !== "adaptive" && parsed.mode !== "fixed") ||
      typeof parsed.cols !== "number" ||
      typeof parsed.rows !== "number" ||
      (parsed.fontScale !== "none" && parsed.fontScale !== "fit-floor") ||
      typeof parsed.minFontPx !== "number"
    ) {
      return null;
    }
    return {
      mode: parsed.mode,
      cols: parsed.cols,
      rows: parsed.rows,
      fontScale: parsed.fontScale,
      minFontPx: parsed.minFontPx,
    };
  } catch {
    return null;
  }
}

function asGroup(row: Record<string, unknown>): GroupRecord {
  return {
    id: number(row.id as number | bigint),
    name: String(row.name),
    created_at: String(row.created_at),
  };
}

function asSecret(row: Record<string, unknown>): SecretRecord {
  return {
    name: String(row.name),
    ciphertext: String(row.ciphertext),
    iv: String(row.iv),
    tag: String(row.tag),
    created_at: String(row.created_at),
  };
}

function asScriptlet(row: Record<string, unknown>): ScriptletRecord {
  return {
    id: number(row.id as number | bigint),
    name: String(row.name),
    mode: String(row.mode),
    body: String(row.body),
    created_at: String(row.created_at),
  };
}

function conflict(error: unknown, what: string): TermError {
  const message = error instanceof Error ? error.message : String(error);
  if (/UNIQUE constraint failed/i.test(message)) {
    return new TermError("E_STORE_CONFLICT", `${what} already exists`, { cause: error });
  }
  return new TermError("E_STORE_INVALID", `invalid ${what}`, { cause: error });
}

/**
 * Local SQLite store. `sure.db` lives under SURE_TERM_HOME
 * (`~/.sure-agent-term` by default). The directory is created 0700 and the
 * database file is set to 0600 where the platform allows it.
 *
 * Secrets are ciphertext only: `secrets.put` rejects nothing but stores opaque
 * strings. Encryption belongs to Vault; TermStore never sees a plaintext value.
 */
export class TermStore {
  readonly home: string;
  readonly path: string;
  #db: DatabaseSync;
  #closed = false;

  constructor(options: TermStoreOptions = {}) {
    const configuredHome = process.env.SURE_TERM_HOME;
    this.home =
      options.home ??
      (typeof configuredHome === "string" && configuredHome.length > 0
        ? configuredHome
        : join(homedir(), ".sure-agent-term"));
    this.path = join(this.home, options.filename ?? "sure.db");

    try {
      mkdirSync(this.home, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new TermError("E_STORE_OPEN", "cannot prepare the store directory", { cause: error });
    }
    try {
      chmodSync(this.home, 0o700);
    } catch {
      // Best effort: Windows and some filesystems do not expose POSIX modes.
    }

    let opened = false;
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(this.path);
      this.#db = db;
      opened = true;
      try {
        chmodSync(this.path, 0o600);
      } catch {
        // Best effort: some filesystems (and Windows) do not expose POSIX modes.
      }
      // busy_timeout must be in force before the WAL switch, which can block.
      this.#db.exec("PRAGMA busy_timeout = 5000");
      this.#db.exec("PRAGMA journal_mode = WAL");
      this.#db.exec("PRAGMA foreign_keys = ON");
      for (const sidecar of [`${this.path}-wal`, `${this.path}-shm`]) {
        try {
          chmodSync(sidecar, 0o600);
        } catch {
          // The sidecar may not exist yet, or the platform has no POSIX modes.
        }
      }

      const version = Number(
        (this.#db.prepare("PRAGMA user_version").get() as { user_version?: number | bigint })
          .user_version ?? 0,
      );
      if (version > SCHEMA_VERSION) {
        throw new TermError(
          "E_STORE_OPEN",
          `database schema version ${version} is newer than this host`,
        );
      }

      this.#db.exec(SCHEMA);
      // Forward-only v1 -> v2: existing databases keep their rows and gain the
      // nullable per-host geometry profile.
      const hostColumns = this.#db.prepare("PRAGMA table_info(hosts)").all() as Array<{
        name?: string;
      }>;
      if (!hostColumns.some((column) => column.name === "geometry_json")) {
        this.#db.exec("ALTER TABLE hosts ADD COLUMN geometry_json TEXT");
      }
      this.#db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      this.#db.exec("PRAGMA synchronous = NORMAL");
    } catch (error) {
      if (opened && db !== null) {
        try {
          db.close();
        } catch {
          // Preserve the original open error.
        }
      }
      if (error instanceof TermError) throw error;
      throw new TermError("E_STORE_OPEN", "cannot open the store", { cause: error });
    }
  }

  /** Fail fast if a caller uses the store after close(). */
  #live(): DatabaseSync {
    if (this.#closed) throw new TermError("E_STORE_CLOSED", "the store is closed");
    return this.#db;
  }

  readonly hosts = {
    add: (input: HostInput): HostRecord => {
      const name = required(input.name, "name");
      const kind = required(input.kind, "kind");
      const address = required(input.address, "address");
      const username = required(input.username, "username");
      const database = this.#live();
      try {
        const result = database
          .prepare(
            "INSERT INTO hosts (name, kind, address, port, username, geometry_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            name,
            kind,
            address,
            port(input.port),
            username,
            input.geometry === undefined || input.geometry === null
              ? null
              : JSON.stringify(input.geometry),
            now(),
          );
        const row = database
          .prepare("SELECT * FROM hosts WHERE id = ?")
          .get(number(result.lastInsertRowid));
        if (!row) throw new Error("inserted host is missing");
        return asHost(row);
      } catch (error) {
        if (error instanceof TermError) throw error;
        throw conflict(error, `host '${name}'`);
      }
    },

    list: (): HostRecord[] => {
      const rows = this.#live().prepare("SELECT * FROM hosts ORDER BY id").all();
      return rows.map(asHost);
    },

    get: (id: number): HostRecord | null => {
      if (!Number.isInteger(id)) throw new TermError("E_STORE_INVALID", "host id must be an integer");
      const row = this.#live().prepare("SELECT * FROM hosts WHERE id = ?").get(id);
      return row ? asHost(row) : null;
    },

    remove: (id: number): boolean => {
      if (!Number.isInteger(id)) throw new TermError("E_STORE_INVALID", "host id must be an integer");
      const result = this.#live().prepare("DELETE FROM hosts WHERE id = ?").run(id);
      return number(result.changes) > 0;
    },
  };

  readonly groups = {
    add: (name: string): GroupRecord => {
      const group = required(name, "group name");
      const database = this.#live();
      try {
        const result = database
          .prepare("INSERT INTO groups (name, created_at) VALUES (?, ?)")
          .run(group, now());
        const row = database
          .prepare("SELECT * FROM groups WHERE id = ?")
          .get(number(result.lastInsertRowid));
        if (!row) throw new Error("inserted group is missing");
        return asGroup(row);
      } catch (error) {
        if (error instanceof TermError) throw error;
        throw conflict(error, `group '${group}'`);
      }
    },

    list: (): GroupRecord[] => {
      const rows = this.#live().prepare("SELECT * FROM groups ORDER BY id").all();
      return rows.map(asGroup);
    },

    addHost: (groupId: number, hostId: number): void => {
      if (!Number.isInteger(groupId) || !Number.isInteger(hostId)) {
        throw new TermError("E_STORE_INVALID", "group and host ids must be integers");
      }
      try {
        this.#live()
          .prepare("INSERT INTO group_hosts (group_id, host_id) VALUES (?, ?)")
          .run(groupId, hostId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/FOREIGN KEY constraint failed/i.test(message)) {
          throw new TermError("E_STORE_INVALID", "group or host does not exist", { cause: error });
        }
        throw conflict(error, "group membership");
      }
    },

    removeHost: (groupId: number, hostId: number): boolean => {
      if (!Number.isInteger(groupId) || !Number.isInteger(hostId)) {
        throw new TermError("E_STORE_INVALID", "group and host ids must be integers");
      }
      const result = this.#live()
        .prepare("DELETE FROM group_hosts WHERE group_id = ? AND host_id = ?")
        .run(groupId, hostId);
      return number(result.changes) > 0;
    },

    listHosts: (groupId: number): HostRecord[] => {
      if (!Number.isInteger(groupId)) {
        throw new TermError("E_STORE_INVALID", "group id must be an integer");
      }
      const rows = this.#live()
        .prepare(
          `SELECT hosts.* FROM hosts
           JOIN group_hosts ON group_hosts.host_id = hosts.id
           WHERE group_hosts.group_id = ?
           ORDER BY hosts.name, hosts.id`,
        )
        .all(groupId);
      return rows.map(asHost);
    },
  };

  readonly secrets = {
    put: ((nameOrRecord: string | SecretInput, ciphertext?: string, iv?: string, tag?: string): SecretRecord => {
      const input: SecretInput =
        typeof nameOrRecord === "string"
          ? {
              name: nameOrRecord,
              ciphertext: ciphertext ?? "",
              iv: iv ?? "",
              tag: tag ?? "",
            }
          : nameOrRecord;
      const secretName = required(input.name, "secret name");
      const database = this.#live();
      try {
        database
          .prepare(
            `INSERT INTO secrets (name, ciphertext, iv, tag, created_at) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(name) DO UPDATE SET
               ciphertext = excluded.ciphertext,
               iv = excluded.iv,
               tag = excluded.tag`,
          )
          .run(
            secretName,
            text(input.ciphertext, "ciphertext"),
            required(input.iv, "iv"),
            required(input.tag, "tag"),
            now(),
          );
        const row = database.prepare("SELECT * FROM secrets WHERE name = ?").get(secretName);
        if (!row) throw new Error("inserted secret is missing");
        return asSecret(row);
      } catch (error) {
        if (error instanceof TermError) throw error;
        throw conflict(error, `secret '${secretName}'`);
      }
    }) as {
      (name: string, ciphertext: string, iv: string, tag: string): SecretRecord;
      (record: SecretInput): SecretRecord;
    },

    get: (name: string): SecretRecord | null => {
      const secretName = required(name, "secret name");
      const row = this.#live().prepare("SELECT * FROM secrets WHERE name = ?").get(secretName);
      return row ? asSecret(row) : null;
    },

    delete: (name: string): boolean => {
      const secretName = required(name, "secret name");
      const result = this.#live().prepare("DELETE FROM secrets WHERE name = ?").run(secretName);
      return number(result.changes) > 0;
    },

    list: (): SecretRecord[] => {
      const rows = this.#live().prepare("SELECT * FROM secrets ORDER BY name").all();
      return rows.map(asSecret);
    },
  };

  readonly scriptlets = {
    add: ((nameOrInput: string | ScriptletInput, mode?: string, body?: string): ScriptletRecord => {
      const input: ScriptletInput =
        typeof nameOrInput === "string"
          ? { name: nameOrInput, mode: mode ?? "", body: body ?? "" }
          : nameOrInput;
      const scriptletName = required(input.name, "scriptlet name");
      const scriptletMode = required(input.mode, "scriptlet mode");
      if (typeof input.body !== "string") {
        throw new TermError("E_STORE_INVALID", "scriptlet body must be a string");
      }
      const database = this.#live();
      try {
        const result = database
          .prepare("INSERT INTO scriptlets (name, mode, body, created_at) VALUES (?, ?, ?, ?)")
          .run(scriptletName, scriptletMode, input.body, now());
        const row = database
          .prepare("SELECT * FROM scriptlets WHERE id = ?")
          .get(number(result.lastInsertRowid));
        if (!row) throw new Error("inserted scriptlet is missing");
        return asScriptlet(row);
      } catch (error) {
        if (error instanceof TermError) throw error;
        throw conflict(error, `scriptlet '${scriptletName}'`);
      }
    }) as {
      (name: string, mode: string, body: string): ScriptletRecord;
      (input: ScriptletInput): ScriptletRecord;
    },

    list: (): ScriptletRecord[] => {
      const rows = this.#live().prepare("SELECT * FROM scriptlets ORDER BY id").all();
      return rows.map(asScriptlet);
    },

    get: (id: number): ScriptletRecord | null => {
      if (!Number.isInteger(id)) {
        throw new TermError("E_STORE_INVALID", "scriptlet id must be an integer");
      }
      const row = this.#live().prepare("SELECT * FROM scriptlets WHERE id = ?").get(id);
      return row ? asScriptlet(row) : null;
    },

    remove: (id: number): boolean => {
      if (!Number.isInteger(id)) {
        throw new TermError("E_STORE_INVALID", "scriptlet id must be an integer");
      }
      const result = this.#live().prepare("DELETE FROM scriptlets WHERE id = ?").run(id);
      return number(result.changes) > 0;
    },
  };

  readonly settings = {
    get: (key: string): string | null => {
      const settingKey = required(key, "setting key");
      const row = this.#live()
        .prepare("SELECT value FROM settings WHERE key = ?")
        .get(settingKey) as { value?: string } | undefined;
      return row?.value ?? null;
    },

    set: (key: string, value: string): void => {
      const settingKey = required(key, "setting key");
      if (typeof value !== "string") {
        throw new TermError("E_STORE_INVALID", "setting value must be a string");
      }
      this.#live()
        .prepare(
          `INSERT INTO settings (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(settingKey, value);
    },

    /** Insert only when absent; returns false when the key already existed. */
    setIfAbsent: (key: string, value: string): boolean => {
      const settingKey = required(key, "setting key");
      if (typeof value !== "string") {
        throw new TermError("E_STORE_INVALID", "setting value must be a string");
      }
      const result = this.#live()
        .prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)")
        .run(settingKey, value);
      return number(result.changes) > 0;
    },
  };

  /** Close the database. Idempotent; a closed store rejects later calls. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }
}
