// SPDX-License-Identifier: MIT
// sure-agent-term CLI: the Node host (packages/host-node) with a stable verb
// surface for M2. It serves the M3a console shell and the binary relay,
// manages hosts/groups/keys/scriptlets in the local store, exports a bounded
// core buffer and delegates `apply-update` to the shared updater helper.
//
// Secrets never travel through argv: vault passphrases come from
// SURE_TERM_VAULT_PASSPHRASE or --passphrase-stdin, and key/scriptlet bodies
// come from stdin or a file. Nothing sensitive is echoed or logged.

import {
  existsSync,
  readFileSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";

import {
  CoreBridge,
  TERM_VERSION,
  TermError,
  TermStore,
  Vault,
  StoreHostKeyStore,
  createPtyPort,
  createSshPort,
  currentBuild,
  describeSettings,
  defaultCoreWasmPath,
  getHostSettings,
  loadNodePty,
  resolveUpdateManifestUrl,
  runtimeForCli,
  startHostServer,
  updateHostSettings,
  versionLine,
  type HostRecord,
  type HostServerHandle,
  type PtyHandle,
  type SessionSummary,
  type SshSession,
  type TermUpdateOptions,
} from "@shing.wong/sure-agent-term-host-node";
import { runApplyUpdateCli } from "@shing.wong/sure-wasm-helper/updater";

const USAGE = `sure-agent-term ${TERM_VERSION} — headless terminal core host, CLI and relay

usage: sure-agent-term <command> [options]

commands:
  doctor                                   check node, core ABI, store, PTY,
                                           vault and update configuration
  serve --ui [--port <n>] [--relay-port <n>] [--host <addr>]
             [--ui-dir <path>] [--no-open]
                                           serve the M3a console shell and the
                                           binary WebSocket relay (loopback).
                                           The relay shares --port by default;
                                           --relay-port <n> opts into a
                                           separate relay port.
  host add <name> [--kind local|ssh] [--address <addr>]
                  [--port <n>] [--username <user>]
  host list                                list configured hosts
  host remove <id|name>                    remove a host
  host connect <id|name>                   open an interactive local/SSH shell
                                           (SSH credentials come from the vault)
  host test <id|name>                      connect once and report reachability
  group add <name>
  group list                               list groups and members
  group add-host <group> <host>            add a host to a group
  group remove-host <group> <host>         remove a host from a group
  key set <name>                           store a vault value from stdin,
                                           passphrase from env or stdin
  key list                                 list key names and masked values
  key remove <name>                        delete a vault value
  scriptlet add <name> [--mode <mode>] [--body-file <path>]
  scriptlet list
  scriptlet remove <id>
  buffer list [--in <path>]                show the bounded core buffer of a
                                           captured output file
  buffer export [--format txt|json] [--out <path>] [--in <path>]
  buffer clear [--in <path>]               truncate the capture file
  session list                             list live/detached sessions
  session create [--host <id|name>] [--title <label>]
                 [--cols <n>] [--rows <n>] [--fixed]
                 [--font-scale none|fit-floor]
  session screen <id> [--view screen|scrollback] [--lines <n>]
                 [--history-only] [--ansi]
  session send <id> [--text <str> | --stdin] [--enter]
                 [--bracketed-paste]
  session wait <id> --match <str> [--regex] [--timeout <ms>]
                 [--view screen|scrollback]
  session detach <id>
  session kill <id>
  vault unlock --passphrase-stdin          unlock the running host vault
  vault lock                               lock the running host vault
  config list                              show live host settings
  config get <key>
  config set <key> <value>
  apply-update <pid> <target> [--relaunch ...]
                                           internal: swap a verified build
  --version                                print the version
  --help                                   print this help

Environment:
  SURE_TERM_HOME              store directory (~/.sure-agent-term)
  SURE_TERM_ADMIN_EMAIL       local admin bootstrap (dev/test)
  SURE_TERM_ADMIN_PASSWORD    local admin password (dev/test)
  SURE_TERM_VAULT_PASSPHRASE  vault passphrase (never logged)
  SURE_TERM_CORE_WASM         core.wasm path (packaged launcher sets it)
  SURE_TERM_UI_DIR            UI directory (packaged launcher sets it)
  SURE_TERM_UPDATE_URL        update manifest URL (default: GitHub latest
                              release; set empty to disable updates)
  SURE_TERM_BUILD             packaged build stamp

--agent '<json>' runs one command from a JSON envelope, e.g.
  --agent '{"command":"doctor"}'
  --agent '{"command":"host.list"}'
It prints JSON only and exits non-zero on error. There are no prompts.
`;

const VALUE_FLAGS = new Set([
  "port",
  "relay-port",
  "host",
  "ui-dir",
  "kind",
  "address",
  "username",
  "mode",
  "body-file",
  "format",
  "out",
  "in",
  "title",
  "cols",
  "rows",
  "font-scale",
  "view",
  "lines",
  "match",
  "timeout",
  "text",
]);
const BOOL_FLAGS = new Set([
  "ui",
  "no-open",
  "passphrase-stdin",
  "stdin",
  "help",
  "version",
  "fixed",
  "enter",
  "bracketed-paste",
  "regex",
  "history-only",
  "ansi",
]);

const FIRST_ARG_PASSTHROUGH = new Set([
  "--help",
  "-h",
  "--version",
  "-v",
  "-V",
  "--agent",
  "--agent-stdin",
]);

interface Flags {
  positional: string[];
  values: Map<string, string | true>;
}

interface Context {
  /** --agent mode: stdout is one JSON value, and nothing prompts. */
  json: boolean;
  env: NodeJS.ProcessEnv;
  /** Non-argv inputs from a JSON envelope (body/value/passphrase). */
  inputs: Record<string, unknown>;
}

class CliError extends Error {
  readonly code: string;
  readonly exitCode: number;

  constructor(code: string, message: string, exitCode = 1) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

function failUsage(message: string): never {
  throw new CliError("E_CLI_USAGE", message, 2);
}

function parseArgs(argv: string[]): Flags {
  const positional: string[] = [];
  const values = new Map<string, string | true>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (BOOL_FLAGS.has(name)) {
      values.set(name, true);
      continue;
    }
    if (!VALUE_FLAGS.has(name)) failUsage(`unknown option '${arg}'`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      failUsage(`${arg} needs a value`);
    }
    values.set(name, value);
    index += 1;
  }
  return { positional, values };
}

function str(flags: Flags, name: string): string | undefined {
  const value = flags.values.get(name);
  return typeof value === "string" ? value : undefined;
}

function bool(flags: Flags, name: string): boolean {
  return flags.values.get(name) === true;
}

function integer(flags: Flags, name: string, fallback: number): number {
  const raw = str(flags, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value)) failUsage(`--${name} must be an integer`);
  return value;
}

function portOf(flags: Flags, name: string, fallback: number): number {
  const value = integer(flags, name, fallback);
  if (value < 0 || value > 65535) failUsage(`--${name} must be 0-65535`);
  return value;
}

function termHome(env: NodeJS.ProcessEnv): string {
  const home = env.SURE_TERM_HOME;
  return typeof home === "string" && home.length > 0 ? home : join(homedir(), ".sure-agent-term");
}

function coreWasmPath(env: NodeJS.ProcessEnv): string {
  const configured = env.SURE_TERM_CORE_WASM;
  return typeof configured === "string" && configured.length > 0 ? configured : defaultCoreWasmPath;
}

function openStore(env: NodeJS.ProcessEnv): TermStore {
  return new TermStore({ home: termHome(env) });
}

function readStdin(): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolvePromise(data));
    process.stdin.on("error", reject);
  });
}

function stripOneNewline(value: string): string {
  return value.replace(/\r?\n$/, "");
}

function requireStdin(label: string): void {
  if (process.stdin.isTTY === true) {
    throw new CliError("E_CLI_INPUT", `${label} must be piped on stdin (there are no prompts)`);
  }
}

async function readInputText(env: NodeJS.ProcessEnv, flags: Flags): Promise<string> {
  if (bool(flags, "stdin")) {
    requireStdin("input");
    return readStdin();
  }
  const file = str(flags, "body-file") ?? str(flags, "in");
  if (file !== undefined) {
    try {
      return readFileSync(resolve(file), "utf8");
    } catch (error) {
      throw new CliError("E_CLI_IO", `cannot read ${resolve(file)}: ${messageOf(error)}`);
    }
  }
  requireStdin("input");
  return readStdin();
}

async function readStdinText(): Promise<string> {
  requireStdin("input");
  return readStdin();
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveHost(store: TermStore, token: string | undefined): HostRecord {
  if (token === undefined || token.length === 0) failUsage("a host id or name is required");
  if (/^\d+$/.test(token)) {
    const host = store.hosts.get(Number(token));
    if (host === null) throw new TermError("E_HOST_NOT_FOUND", `host ${token} does not exist`);
    return host;
  }
  const host = store.hosts.list().find((row) => row.name === token);
  if (host === undefined) throw new TermError("E_HOST_NOT_FOUND", `host '${token}' does not exist`);
  return host;
}

function resolveGroupId(store: TermStore, token: string | undefined): number {
  if (token === undefined || token.length === 0) failUsage("a group id or name is required");
  if (/^\d+$/.test(token)) {
    if (!store.groups.list().some((row) => row.id === Number(token))) {
      throw new TermError("E_STORE_INVALID", `group ${token} does not exist`);
    }
    return Number(token);
  }
  const group = store.groups.list().find((row) => row.name === token);
  if (group === undefined) throw new TermError("E_STORE_INVALID", `group '${token}' does not exist`);
  return group.id;
}

// -- doctor ---------------------------------------------------------------

interface DoctorCheck {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
}

async function findOnPath(name: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const path = env.PATH ?? "";
  for (const dir of path.split(delimiter)) {
    if (dir.length === 0) continue;
    const candidate = join(dir, name);
    try {
      const stat = statSync(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      // Keep looking.
    }
  }
  return null;
}

async function ptyCheck(env: NodeJS.ProcessEnv): Promise<DoctorCheck> {
  try {
    const loaded = await loadNodePty();
    const candidate = loaded as { spawn?: unknown; default?: { spawn?: unknown } };
    if (typeof candidate.spawn === "function" || typeof candidate.default?.spawn === "function") {
      return { name: "pty", status: "ok", detail: "node-pty" };
    }
  } catch {
    // A missing native addon is a capability report, not a doctor failure.
  }
  if (process.platform === "win32") {
    return { name: "pty", status: "warn", detail: "E_PTY_UNAVAILABLE (no node-pty on win32)" };
  }
  const script = await findOnPath("script", env);
  if (script !== null) return { name: "pty", status: "ok", detail: `script fallback (${script})` };
  return { name: "pty", status: "warn", detail: "E_PTY_UNAVAILABLE (no node-pty, no script)" };
}

async function doctor(env: NodeJS.ProcessEnv): Promise<{ ok: boolean; checks: DoctorCheck[]; failures: number }> {
  const checks: DoctorCheck[] = [];
  const [major] = process.versions.node.split(".").map(Number);
  checks.push({
    name: "node",
    status: major >= 22 ? "ok" : "fail",
    detail: `${process.version}${major >= 22 ? "" : " (>=22 required)"}`,
  });

  const wasm = coreWasmPath(env);
  try {
    const bridge = await CoreBridge.open({ wasm });
    try {
      const abi = bridge.abiVersion;
      checks.push({
        name: "core.wasm",
        status: abi === 1 ? "ok" : "fail",
        detail: `ABI v${String(abi)} · ${wasm}`,
      });
    } finally {
      bridge.close();
    }
  } catch (error) {
    checks.push({ name: "core.wasm", status: "fail", detail: `${wasm}: ${messageOf(error)}` });
  }

  let store: TermStore | null = null;
  try {
    store = openStore(env);
    checks.push({ name: "store", status: "ok", detail: store.path });
  } catch (error) {
    checks.push({ name: "store", status: "fail", detail: messageOf(error) });
  }

  if (store !== null) {
    try {
      const salt = store.settings.get("vault.kdf.salt");
      const passphraseSet =
        typeof env.SURE_TERM_VAULT_PASSPHRASE === "string" &&
        env.SURE_TERM_VAULT_PASSPHRASE.length > 0;
      checks.push({
        name: "vault",
        status: salt === null ? "warn" : "ok",
        detail:
          salt === null
            ? "not configured yet; the first unlock creates the salt and verifier"
            : `configured, locked${passphraseSet ? " (passphrase env set)" : " (no passphrase env)"}`,
      });
    } finally {
      store.close();
    }
  } else {
    checks.push({ name: "vault", status: "warn", detail: "skipped: the store did not open" });
  }

  checks.push(await ptyCheck(env));

  const updateUrl = resolveUpdateManifestUrl({ env });
  checks.push({
    name: "update",
    status: updateUrl === null ? "warn" : "ok",
    detail:
      updateUrl === null
        ? "updates are disabled by an empty SURE_TERM_UPDATE_URL"
        : updateUrl,
  });

  const adminEmail = env.SURE_TERM_ADMIN_EMAIL;
  checks.push({
    name: "auth",
    status: typeof adminEmail === "string" && adminEmail.length > 0 ? "ok" : "warn",
    detail:
      typeof adminEmail === "string" && adminEmail.length > 0
        ? "local admin bootstrap configured"
        : "no SURE_TERM_ADMIN_EMAIL; serve has no local account until one is configured",
  });

  return {
    ok: checks.every((check) => check.status !== "fail"),
    checks,
    failures: checks.filter((check) => check.status === "fail").length,
  };
}

function printDoctor(result: { checks: DoctorCheck[]; failures: number }): void {
  for (const check of result.checks) {
    const label = check.status === "ok" ? "ok  " : check.status === "warn" ? "warn" : "FAIL";
    console.log(`${label} ${check.name}: ${check.detail}`);
  }
  console.log(
    result.failures === 0
      ? "doctor: all hard checks passed"
      : `doctor: ${result.failures} hard check(s) failed`,
  );
}

// -- serve ----------------------------------------------------------------

function candidateUiDirs(env: NodeJS.ProcessEnv): string[] {
  const dirs: string[] = [];
  dirs.push(resolve(process.cwd(), "ui", "dist"));
  const here = dirname(fileURLToPath(import.meta.url));
  // packages/cli/src or packages/cli/dist -> repository root.
  dirs.push(resolve(here, "..", "..", "..", "ui", "dist"));
  const configured = env.SURE_TERM_UI_DIR;
  if (typeof configured === "string" && configured.length > 0) dirs.push(resolve(configured));
  return dirs;
}

function resolveUiDir(flags: Flags, env: NodeJS.ProcessEnv): string {
  const explicit = str(flags, "ui-dir");
  if (explicit !== undefined) return resolve(explicit);
  const configured = env.SURE_TERM_UI_DIR;
  if (typeof configured === "string" && configured.length > 0) return resolve(configured);
  for (const candidate of candidateUiDirs(env)) {
    if (existsSync(join(candidate, "index.html"))) return candidate;
  }
  return resolve(process.cwd(), "ui", "dist");
}

function updateOptions(env: NodeJS.ProcessEnv): TermUpdateOptions {
  const builtAt = env.SURE_TERM_BUILD_DATE;
  return {
    currentVersion: TERM_VERSION,
    currentBuild: currentBuild(env),
    ...(typeof builtAt === "string" && builtAt.length > 0 ? { currentBuiltAt: builtAt } : {}),
    env,
    launchEnv: "SURE_TERM_LAUNCH_ARGS",
  };
}

async function serve(flags: Flags, ctx: Context): Promise<void> {
  if (ctx.json) {
    throw new CliError(
      "E_CLI_UNSUPPORTED",
      "serve is long-running and is not part of the one-shot --agent envelope",
      2,
    );
  }
  if (!bool(flags, "ui")) failUsage("serve needs --ui (the M3a console shell and relay)");
  const port = portOf(flags, "port", 8798);
  const relayPort =
    str(flags, "relay-port") === undefined ? false : portOf(flags, "relay-port", 0);
  if (relayPort !== false && relayPort !== 0 && relayPort === port) {
    failUsage("--relay-port must differ from --port (omit --relay-port for single-port mode)");
  }
  const host = str(flags, "host") ?? "127.0.0.1";
  const uiDir = resolveUiDir(flags, ctx.env);
  if (!existsSync(join(uiDir, "index.html"))) {
    throw new CliError(
      "E_CLI_UI",
      `no ui/dist/index.html at ${uiDir}; run npm run build:ui, pass --ui-dir <path> or set SURE_TERM_UI_DIR`,
    );
  }

  let handle: HostServerHandle;
  try {
    handle = await startHostServer({
      uiDir,
      port,
      relayPort,
      host,
      noOpen: bool(flags, "no-open"),
      coreWasm: coreWasmPath(ctx.env),
      update: updateOptions(ctx.env),
    });
  } catch (error) {
    if (error instanceof TermError) throw error;
    throw new CliError("E_HOST_BIND", messageOf(error));
  }

  console.log(`UI on ${handle.uiUrl}`);
  console.log(`relay on ${handle.relayUrl}`);
  console.log(`sure-agent-term ${versionLine(ctx.env)} — loopback only`);

  await new Promise<void>((resolvePromise) => {
    let stopping = false;
    const stop = (): void => {
      if (stopping) return;
      stopping = true;
      void handle
        .close()
        .then(() => resolvePromise())
        .catch(() => resolvePromise());
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}

// -- hosts and groups -----------------------------------------------------

async function hostAdd(flags: Flags, ctx: Context): Promise<unknown> {
  const name = flags.positional[0];
  if (name === undefined) failUsage("host add needs a name");
  const kind = str(flags, "kind") ?? "local";
  if (kind !== "local" && kind !== "ssh") failUsage("--kind must be 'local' or 'ssh'");
  const address = str(flags, "address") ?? (kind === "ssh" ? undefined : "127.0.0.1");
  if (address === undefined) failUsage("host add --kind ssh needs --address");
  const store = openStore(ctx.env);
  try {
    const port = portOf(flags, "port", 22);
    if (port === 0) failUsage("--port must be 1-65535 for a host");
    const host = store.hosts.add({
      name,
      kind,
      address,
      port,
      username: str(flags, "username") ?? ctx.env.USER ?? "local",
    });
    if (!ctx.json) {
      console.log(`added host ${host.id}: ${host.name} (${host.kind} ${host.address}:${host.port})`);
    }
    return { host };
  } finally {
    store.close();
  }
}

async function hostList(_flags: Flags, ctx: Context): Promise<unknown> {
  const store = openStore(ctx.env);
  try {
    const hosts = store.hosts.list();
    if (!ctx.json) {
      if (hosts.length === 0) console.log("no hosts");
      for (const host of hosts) {
        console.log(
          `${host.id}\t${host.name}\t${host.kind}\t${host.address}:${host.port}\t${host.username}`,
        );
      }
    }
    return { hosts };
  } finally {
    store.close();
  }
}

async function hostRemove(flags: Flags, ctx: Context): Promise<unknown> {
  const store = openStore(ctx.env);
  try {
    const host = resolveHost(store, flags.positional[0]);
    if (!store.hosts.remove(host.id)) {
      throw new TermError("E_HOST_NOT_FOUND", `host ${host.id} does not exist`);
    }
    if (!ctx.json) console.log(`removed host ${host.id}: ${host.name}`);
    return { removed: { id: host.id, name: host.name } };
  } finally {
    store.close();
  }
}

// -- interactive connections ----------------------------------------------

function terminalSize(): { cols: number; rows: number } {
  const cols = Number.isInteger(process.stdout.columns) ? process.stdout.columns : 80;
  const rows = Number.isInteger(process.stdout.rows) ? process.stdout.rows : 24;
  return { cols: Math.max(1, cols), rows: Math.max(1, rows) };
}

/**
 * Read `host:<id>:password` / `host:<id>:privateKey` when the vault passphrase
 * is available. A missing passphrase is not fatal: the SSH client then tries
 * without vault credentials and reports E_SSH_AUTH if the server needs them.
 */
async function hostCredentials(
  store: TermStore,
  host: HostRecord,
  ctx: Context,
): Promise<{ password?: string; privateKey?: string }> {
  const passphrase = envPassphrase(ctx);
  if (passphrase === undefined) return {};
  const vault = new Vault(store);
  try {
    await vault.unlock(passphrase);
    const read = async (field: "password" | "privateKey"): Promise<string | undefined> => {
      const value = await vault.get(`host:${host.id}:${field}`);
      return value === null ? undefined : Buffer.from(value).toString("utf8");
    };
    return { password: await read("password"), privateKey: await read("privateKey") };
  } finally {
    await vault.lock();
  }
}

interface InteractiveSession {
  write(data: Uint8Array): void;
  resize(cols: number, rows: number): void;
  close(): Promise<void> | void;
  onData(listener: (data: Uint8Array) => void): () => void;
  onExit(listener: (reason: string) => void): () => void;
}

function asSshSession(session: SshSession): InteractiveSession {
  return {
    write: (data) => session.write(data),
    resize: (cols, rows) => session.resize(cols, rows),
    close: () => session.close(),
    onData: (listener) => session.onData(listener),
    onExit: (listener) => session.onExit(listener),
  };
}

function asPtyHandle(handle: PtyHandle): InteractiveSession {
  return {
    write: (data) => handle.write(data),
    resize: (cols, rows) => handle.resize(cols, rows),
    close: () => {
      handle.kill("SIGTERM");
    },
    onData: (listener) => handle.onData(listener),
    onExit: (listener) => handle.onExit((code, signal) => listener(signal ?? String(code))),
  };
}

/** Bridge this terminal to a PTY/SSH session until either side closes. */
async function runInteractiveSession(session: InteractiveSession): Promise<void> {
  const stdin = process.stdin;
  const stdout = process.stdout;
  const isTTY = stdin.isTTY === true;
  let finished = false;
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const close = (): void => {
    if (finished) return;
    finished = true;
    try {
      void session.close();
    } catch {
      // The remote side may already be gone.
    }
    resolveDone();
  };
  const onData = (chunk: Buffer): void => {
    try {
      session.write(chunk);
    } catch {
      close();
    }
  };
  const onResize = (): void => {
    const { cols, rows } = terminalSize();
    try {
      session.resize(cols, rows);
    } catch {
      close();
    }
  };
  session.onData((data) => {
    stdout.write(Buffer.from(data));
  });
  session.onExit(() => close());
  stdin.on("data", onData);
  stdin.once("end", close);
  process.on("SIGWINCH", onResize);
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  if (isTTY) stdin.setRawMode(true);
  stdin.resume();
  onResize();
  try {
    await done;
  } finally {
    if (isTTY) stdin.setRawMode(false);
    stdin.off("data", onData);
    stdin.off("end", close);
    process.off("SIGWINCH", onResize);
    process.off("SIGINT", close);
    process.off("SIGTERM", close);
    stdin.pause();
    try {
      await session.close();
    } catch {
      // The remote side may already be gone.
    }
  }
}

async function openHostSession(
  store: TermStore,
  host: HostRecord,
  ctx: Context,
  cols: number,
  rows: number,
): Promise<InteractiveSession> {
  if (host.kind === "local") {
    const handle = await createPtyPort().spawn({
      command: ctx.env.SURE_TERM_SHELL ?? ctx.env.SHELL ?? "/bin/sh",
      cwd: process.cwd(),
      env: Object.fromEntries(
        Object.entries(ctx.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
      ),
      cols,
      rows,
    });
    return asPtyHandle(handle);
  }
  const credentials = await hostCredentials(store, host, ctx);
  const session = await createSshPort({ hostKeyStore: new StoreHostKeyStore(store.settings) }).connect({
    host: host.address,
    port: host.port,
    username: host.username,
    hostKey: "accept-new",
    cols,
    rows,
    ...credentials,
  });
  return asSshSession(session);
}

async function hostConnect(flags: Flags, ctx: Context): Promise<unknown> {
  if (ctx.json) {
    throw new CliError(
      "E_CLI_UNSUPPORTED",
      "host connect is interactive; run it without --agent",
      2,
    );
  }
  const store = openStore(ctx.env);
  try {
    const host = resolveHost(store, flags.positional[0]);
    const { cols, rows } = terminalSize();
    const session = await openHostSession(store, host, ctx, cols, rows);
    await runInteractiveSession(session);
    process.stderr.write(`\r\nconnection to ${host.name} closed\r\n`);
    return { ok: true, host: { id: host.id, name: host.name, kind: host.kind } };
  } finally {
    store.close();
  }
}

async function hostTest(flags: Flags, ctx: Context): Promise<unknown> {
  const store = openStore(ctx.env);
  try {
    const host = resolveHost(store, flags.positional[0]);
    const { cols, rows } = terminalSize();
    const session = await openHostSession(store, host, ctx, cols, rows);
    await session.close();
    if (!ctx.json) console.log(`connection to ${host.name} succeeded`);
    return { ok: true, host: { id: host.id, name: host.name, kind: host.kind } };
  } finally {
    store.close();
  }
}

async function groupAdd(flags: Flags, ctx: Context): Promise<unknown> {
  const name = flags.positional[0];
  if (name === undefined) failUsage("group add needs a name");
  const store = openStore(ctx.env);
  try {
    const group = store.groups.add(name);
    if (!ctx.json) console.log(`added group ${group.id}: ${group.name}`);
    return { group };
  } finally {
    store.close();
  }
}

async function groupList(_flags: Flags, ctx: Context): Promise<unknown> {
  const store = openStore(ctx.env);
  try {
    const groups = store.groups.list().map((group) => ({
      ...group,
      hosts: store.groups.listHosts(group.id),
    }));
    if (!ctx.json) {
      if (groups.length === 0) console.log("no groups");
      for (const group of groups) {
        const members = group.hosts.map((host) => `${host.id}:${host.name}`).join(", ");
        console.log(`${group.id}\t${group.name}${members.length > 0 ? `\t${members}` : ""}`);
      }
    }
    return { groups };
  } finally {
    store.close();
  }
}

async function groupAddHost(flags: Flags, ctx: Context): Promise<unknown> {
  const store = openStore(ctx.env);
  try {
    const groupId = resolveGroupId(store, flags.positional[0]);
    const host = resolveHost(store, flags.positional[1]);
    store.groups.addHost(groupId, host.id);
    if (!ctx.json) console.log(`added host ${host.id}:${host.name} to group ${groupId}`);
    return { group: groupId, host: { id: host.id, name: host.name } };
  } finally {
    store.close();
  }
}

async function groupRemoveHost(flags: Flags, ctx: Context): Promise<unknown> {
  const store = openStore(ctx.env);
  try {
    const groupId = resolveGroupId(store, flags.positional[0]);
    const host = resolveHost(store, flags.positional[1]);
    if (!store.groups.removeHost(groupId, host.id)) {
      throw new TermError("E_STORE_INVALID", "group membership does not exist");
    }
    if (!ctx.json) console.log(`removed host ${host.id}:${host.name} from group ${groupId}`);
    return { group: groupId, host: { id: host.id, name: host.name } };
  } finally {
    store.close();
  }
}

// -- vault keys -----------------------------------------------------------

function envPassphrase(ctx: Context): string | undefined {
  const injected = ctx.inputs.passphrase;
  if (typeof injected === "string" && injected.length > 0) return injected;
  const value = ctx.env.SURE_TERM_VAULT_PASSPHRASE;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

async function vaultPassphrase(flags: Flags, ctx: Context): Promise<string> {
  const fromEnv = envPassphrase(ctx);
  if (bool(flags, "passphrase-stdin")) {
    requireStdin("vault passphrase");
    const text = await readStdin();
    const line = text.split(/\r?\n/)[0] ?? "";
    if (line.length === 0) throw new CliError("E_CLI_INPUT", "no passphrase on stdin");
    return line;
  }
  if (fromEnv !== undefined) return fromEnv;
  throw new CliError(
    "E_CLI_INPUT",
    "set SURE_TERM_VAULT_PASSPHRASE or pass --passphrase-stdin (there are no prompts)",
  );
}

async function keySet(flags: Flags, ctx: Context): Promise<unknown> {
  const name = flags.positional[0];
  if (name === undefined) failUsage("key set needs a name");
  let passphrase: string;
  let value: string;
  const injectedValue = ctx.inputs.value;
  if (bool(flags, "passphrase-stdin") && injectedValue === undefined) {
    requireStdin("passphrase and value");
    const text = await readStdin();
    const newline = text.indexOf("\n");
    if (newline === -1) {
      throw new CliError("E_CLI_INPUT", "stdin must contain the passphrase line, then the value");
    }
    passphrase = stripOneNewline(text.slice(0, newline)).replace(/\r$/, "");
    value = text.slice(newline + 1).replace(/\r?\n$/, "");
    if (passphrase.length === 0) throw new CliError("E_CLI_INPUT", "no passphrase on stdin");
  } else {
    passphrase = await vaultPassphrase(flags, ctx);
    if (typeof injectedValue === "string") value = injectedValue;
    else value = stripOneNewline(await readStdinText());
  }
  const store = openStore(ctx.env);
  let vault: Vault | null = null;
  try {
    vault = new Vault(store);
    await vault.unlock(passphrase);
    await vault.set(name, Buffer.from(value, "utf8"));
    if (!ctx.json) console.log(`stored key ${name} (masked; the value is never printed)`);
    return { ok: true, name, masked: "••••••" };
  } finally {
    await vault?.lock();
    store.close();
  }
}

async function keyList(flags: Flags, ctx: Context): Promise<unknown> {
  const passphrase = await vaultPassphrase(flags, ctx);
  const store = openStore(ctx.env);
  let vault: Vault | null = null;
  try {
    vault = new Vault(store);
    await vault.unlock(passphrase);
    const keys = (await vault.list()).map((name) => ({ name, masked: "••••••" }));
    if (!ctx.json) {
      if (keys.length === 0) console.log("no keys");
      for (const key of keys) console.log(`${key.name}\t${key.masked}`);
    }
    return { keys };
  } finally {
    await vault?.lock();
    store.close();
  }
}

async function keyRemove(flags: Flags, ctx: Context): Promise<unknown> {
  const name = flags.positional[0];
  if (name === undefined) failUsage("key remove needs a name");
  const passphrase = await vaultPassphrase(flags, ctx);
  const store = openStore(ctx.env);
  let vault: Vault | null = null;
  try {
    vault = new Vault(store);
    await vault.unlock(passphrase);
    const removed = await vault.delete(name);
    if (!removed) throw new TermError("E_VAULT_DECRYPT", `key '${name}' does not exist`);
    if (!ctx.json) console.log(`removed key ${name}`);
    return { removed: name };
  } finally {
    await vault?.lock();
    store.close();
  }
}

// -- scriptlets -----------------------------------------------------------

async function scriptletBody(flags: Flags, ctx: Context): Promise<string> {
  if (typeof ctx.inputs.body === "string") return ctx.inputs.body;
  const inline = str(flags, "body");
  if (inline !== undefined) return inline;
  return readInputText(ctx.env, flags);
}

async function scriptletAdd(flags: Flags, ctx: Context): Promise<unknown> {
  const name = flags.positional[0];
  if (name === undefined) failUsage("scriptlet add needs a name");
  const body = await scriptletBody(flags, ctx);
  const mode = str(flags, "mode") ?? "semi-auto";
  if (mode !== "semi-auto" && mode !== "auto") {
    failUsage("scriptlet --mode must be 'semi-auto' or 'auto'");
  }
  const store = openStore(ctx.env);
  try {
    const scriptlet = store.scriptlets.add({
      name,
      mode,
      body,
    });
    if (!ctx.json) console.log(`added scriptlet ${scriptlet.id}: ${scriptlet.name} (${scriptlet.mode})`);
    return { scriptlet };
  } finally {
    store.close();
  }
}

async function scriptletList(_flags: Flags, ctx: Context): Promise<unknown> {
  const store = openStore(ctx.env);
  try {
    const scriptlets = store.scriptlets.list();
    if (!ctx.json) {
      if (scriptlets.length === 0) console.log("no scriptlets");
      for (const scriptlet of scriptlets) {
        console.log(`${scriptlet.id}\t${scriptlet.name}\t${scriptlet.mode}\t${scriptlet.body.length} bytes`);
      }
    }
    return { scriptlets };
  } finally {
    store.close();
  }
}

async function scriptletRemove(flags: Flags, ctx: Context): Promise<unknown> {
  const token = flags.positional[0];
  if (token === undefined || !/^\d+$/.test(token)) failUsage("scriptlet remove needs an integer id");
  const store = openStore(ctx.env);
  try {
    if (!store.scriptlets.remove(Number(token))) {
      throw new TermError("E_SCRIPTLET_NOT_FOUND", `scriptlet ${token} does not exist`);
    }
    if (!ctx.json) console.log(`removed scriptlet ${token}`);
    return { removed: Number(token) };
  } finally {
    store.close();
  }
}

// -- bounded core buffer --------------------------------------------------

/** The capture file is the offline buffer source in M2; M3 wires live panes. */
function bufferSource(flags: Flags, env: NodeJS.ProcessEnv): string {
  return resolve(str(flags, "in") ?? join(termHome(env), "buffer.txt"));
}

async function loadBoundedBuffer(
  flags: Flags,
  ctx: Context,
): Promise<{ lines: string[]; source: string }> {
  const source = bufferSource(flags, ctx.env);
  let text = "";
  if (bool(flags, "stdin")) text = await readStdinText();
  else if (existsSync(source)) text = readFileSync(source, "utf8");

  const bridge = await CoreBridge.open({ wasm: coreWasmPath(ctx.env) });
  try {
    bridge.clearBuffer();
    const parts = text.split(/\r?\n/);
    if (text.length > 0 && text.endsWith("\n")) parts.pop();
    for (const line of parts) {
      try {
        bridge.appendLine(Buffer.from(line, "utf8"));
      } catch (error) {
        if (error instanceof TermError && error.code === "E_BUFFER_LIMIT") break;
        throw error;
      }
    }
    return { lines: bridge.bufferLines().map((line) => line.toString("utf8")), source };
  } finally {
    bridge.close();
  }
}

async function bufferList(flags: Flags, ctx: Context): Promise<unknown> {
  const { lines, source } = await loadBoundedBuffer(flags, ctx);
  if (!ctx.json) {
    console.log(`${lines.length} line(s) in the bounded core buffer (2000 max)`);
    console.log(`source: ${source}`);
    for (const line of lines) console.log(line);
  }
  return { count: lines.length, source, lines };
}

async function bufferExport(flags: Flags, ctx: Context): Promise<unknown> {
  const { lines, source } = await loadBoundedBuffer(flags, ctx);
  const format = str(flags, "format") ?? "txt";
  if (format !== "txt" && format !== "json") failUsage("--format must be 'txt' or 'json'");
  const data =
    format === "json"
      ? `${JSON.stringify({ count: lines.length, source, lines }, null, 2)}\n`
      : lines.length > 0
        ? `${lines.join("\n")}\n`
        : "";
  const out = str(flags, "out");
  if (out !== undefined) {
    const path = resolve(out);
    try {
      writeFileSync(path, data);
    } catch (error) {
      throw new CliError("E_CLI_IO", `cannot write ${path}: ${messageOf(error)}`);
    }
    if (!ctx.json) console.log(`wrote ${lines.length} line(s) to ${path}`);
    return { ok: true, count: lines.length, format, source, path, lines };
  }
  if (!ctx.json) process.stdout.write(data);
  return { ok: true, count: lines.length, format, source, lines };
}

async function bufferClear(flags: Flags, ctx: Context): Promise<unknown> {
  const source = bufferSource(flags, ctx.env);
  let cleared = 0;
  if (existsSync(source)) {
    const before = readFileSync(source, "utf8");
    cleared = before.length === 0 ? 0 : before.split(/\r?\n/).filter((line) => line.length > 0).length;
    try {
      truncateSync(source, 0);
    } catch (error) {
      throw new CliError("E_CLI_IO", `cannot clear ${source}: ${messageOf(error)}`);
    }
  }
  if (!ctx.json) console.log(`cleared ${cleared} line(s) from ${source}`);
  return { ok: true, cleared, source };
}

// -- control-channel commands ---------------------------------------------

async function controlRequest(
  ctx: Context,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<Record<string, unknown>> {
  const runtime = await runtimeForCli(termHome(ctx.env));
  const url = new URL(path, runtime.uiUrl).toString();
  const headers: Record<string, string> = {
    authorization: `Bearer ${runtime.token}`,
    accept: "application/json",
    connection: "close",
  };
  let body: string | undefined;
  if (init.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  let response: Response;
  try {
    response = await fetch(url, {
      method: init.method ?? "GET",
      headers,
      ...(body === undefined ? {} : { body }),
    });
  } catch (error) {
    throw new CliError("E_HOST_UNRESPONSIVE", messageOf(error), 1);
  }
  const raw = await response.text();
  let parsed: Record<string, unknown> = {};
  if (raw.length > 0) {
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      parsed = { message: raw };
    }
  }
  if (!response.ok) {
    throw new CliError(
      typeof parsed.code === "string" ? parsed.code : "E_CLI_FAILED",
      typeof parsed.message === "string" ? parsed.message : `host returned ${response.status}`,
      1,
    );
  }
  return parsed;
}

function sessionTarget(flags: Flags): string {
  const id = flags.positional[0];
  if (id === undefined) failUsage("session command needs a session id");
  return id;
}

async function sessionList(_flags: Flags, ctx: Context): Promise<unknown> {
  const body = await controlRequest(ctx, "/api/sessions");
  const sessions = Array.isArray(body.sessions) ? (body.sessions as SessionSummary[]) : [];
  if (!ctx.json) {
    for (const session of sessions) {
      console.log(
        `${session.id}\t${session.state}\t${session.paneId ?? "-"}\t${session.hostName}\t${session.title}`,
      );
    }
    if (sessions.length === 0) console.log("no sessions");
  }
  return { sessions };
}

async function sessionCreate(flags: Flags, ctx: Context): Promise<unknown> {
  const store = openStore(ctx.env);
  let hostId: number | undefined;
  try {
    const requested = str(flags, "host");
    if (requested !== undefined) hostId = resolveHost(store, requested).id;
  } finally {
    store.close();
  }
  const cols = flags.values.has("cols") ? Number(str(flags, "cols")) : undefined;
  const rows = flags.values.has("rows") ? Number(str(flags, "rows")) : undefined;
  const geometry: Record<string, unknown> = {};
  if (bool(flags, "fixed")) geometry.mode = "fixed";
  const fontScale = str(flags, "font-scale");
  if (fontScale !== undefined) geometry.fontScale = fontScale;
  const body = await controlRequest(ctx, "/api/sessions", {
    method: "POST",
    body: {
      kind: hostId === undefined ? "local" : "ssh",
      ...(hostId === undefined ? {} : { hostId }),
      ...(str(flags, "title") === undefined ? {} : { title: str(flags, "title") }),
      ...(cols === undefined ? {} : { cols }),
      ...(rows === undefined ? {} : { rows }),
      ...(Object.keys(geometry).length === 0 ? {} : { geometry }),
    },
  });
  if (!ctx.json) {
    const session = body.session as SessionSummary;
    console.log(`${session.id}\t${session.state}\t${session.title}`);
  }
  return body;
}

async function sessionScreen(flags: Flags, ctx: Context): Promise<unknown> {
  const id = sessionTarget(flags);
  const query = new URLSearchParams();
  const view = str(flags, "view");
  if (view !== undefined) query.set("view", view);
  const lines = str(flags, "lines");
  if (lines !== undefined) query.set("lines", lines);
  if (bool(flags, "history-only")) query.set("historyOnly", "1");
  if (bool(flags, "ansi")) query.set("ansi", "1");
  const suffix = query.size === 0 ? "" : `?${query.toString()}`;
  const body = await controlRequest(ctx, `/api/sessions/${encodeURIComponent(id)}/screen${suffix}`);
  if (!ctx.json) {
    if (typeof body.ansi === "string") process.stdout.write(body.ansi);
    else {
      for (const line of (body.lines as string[] | undefined) ?? []) console.log(line);
    }
  }
  return body;
}

async function sessionSend(flags: Flags, ctx: Context): Promise<unknown> {
  const id = sessionTarget(flags);
  let text = str(flags, "text");
  if (text === undefined && (bool(flags, "stdin") || !process.stdin.isTTY)) {
    text = await readStdin();
  }
  if (text === undefined) failUsage("session send needs --text or --stdin");
  const body = await controlRequest(ctx, `/api/sessions/${encodeURIComponent(id)}/send`, {
    method: "POST",
    body: {
      text,
      ...(bool(flags, "enter") ? { enter: true } : {}),
      ...(bool(flags, "bracketed-paste") ? { bracketedPaste: true } : {}),
    },
  });
  if (!ctx.json) console.log("sent");
  return body;
}

async function sessionWait(flags: Flags, ctx: Context): Promise<unknown> {
  const id = sessionTarget(flags);
  const match = str(flags, "match");
  if (match === undefined) failUsage("session wait needs --match");
  const body = await controlRequest(ctx, `/api/sessions/${encodeURIComponent(id)}/wait`, {
    method: "POST",
    body: {
      match,
      ...(bool(flags, "regex") ? { regex: true } : {}),
      ...(str(flags, "timeout") === undefined ? {} : { timeoutMs: Number(str(flags, "timeout")) }),
      ...(str(flags, "view") === undefined ? {} : { view: str(flags, "view") }),
    },
  });
  if (!ctx.json) console.log(typeof body.line === "string" ? body.line : "matched");
  return body;
}

async function sessionDetach(flags: Flags, ctx: Context): Promise<unknown> {
  const id = sessionTarget(flags);
  const body = await controlRequest(ctx, `/api/sessions/${encodeURIComponent(id)}/detach`, {
    method: "POST",
    body: {},
  });
  if (!ctx.json) console.log(`detached ${id}`);
  return body;
}

async function sessionKill(flags: Flags, ctx: Context): Promise<unknown> {
  const id = sessionTarget(flags);
  const body = await controlRequest(ctx, `/api/sessions/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  if (!ctx.json) console.log(`killed ${id}`);
  return body;
}

async function vaultUnlock(flags: Flags, ctx: Context): Promise<unknown> {
  let passphrase =
    typeof ctx.inputs.passphrase === "string" ? ctx.inputs.passphrase : undefined;
  if (passphrase === undefined && bool(flags, "passphrase-stdin")) {
    passphrase = (await readStdin()).replace(/\r?\n$/, "");
  }
  if (passphrase === undefined) {
    passphrase = ctx.env.SURE_TERM_VAULT_PASSPHRASE;
  }
  if (passphrase === undefined || passphrase.length === 0) {
    failUsage("vault unlock needs --passphrase-stdin or SURE_TERM_VAULT_PASSPHRASE");
  }
  const body = await controlRequest(ctx, "/api/vault/unlock", {
    method: "POST",
    body: { passphrase },
  });
  if (!ctx.json) console.log("vault unlocked");
  return body;
}

async function vaultLock(_flags: Flags, ctx: Context): Promise<unknown> {
  const body = await controlRequest(ctx, "/api/vault/lock", { method: "POST", body: {} });
  if (!ctx.json) console.log("vault locked");
  return body;
}

function parseConfigValue(key: string, value: string): string | number {
  if (
    key.endsWith("Seconds") ||
    key.endsWith("Sessions") ||
    key.endsWith("cols") ||
    key.endsWith("rows") ||
    key.endsWith("minFontPx")
  ) {
    return Number(value);
  }
  return value;
}

async function configList(_flags: Flags, ctx: Context): Promise<unknown> {
  const store = openStore(ctx.env);
  try {
    const entries = describeSettings(store);
    if (!ctx.json) {
      for (const entry of entries) console.log(`${entry.key}\t${entry.value}`);
    }
    return { settings: getHostSettings(store), entries };
  } finally {
    store.close();
  }
}

async function configGet(flags: Flags, ctx: Context): Promise<unknown> {
  const key = flags.positional[0];
  if (key === undefined) failUsage("config get needs a key");
  const store = openStore(ctx.env);
  try {
    const entry = describeSettings(store).find((candidate) => candidate.key === key);
    if (entry === undefined) {
      throw new CliError("E_SETTING_INVALID", `unknown setting '${key}'`, 1);
    }
    if (!ctx.json) console.log(String(entry.value));
    return { key: entry.key, value: entry.value };
  } finally {
    store.close();
  }
}

async function configSet(flags: Flags, ctx: Context): Promise<unknown> {
  const key = flags.positional[0];
  const raw =
    flags.positional[1] ??
    (ctx.inputs.value === undefined ? undefined : String(ctx.inputs.value));
  if (key === undefined || raw === undefined) failUsage("config set needs <key> <value>");
  const store = openStore(ctx.env);
  try {
    const settings = updateHostSettings(store, {
      [key]: parseConfigValue(key, raw),
    });
    const entry = describeSettings(store).find((candidate) => candidate.key === key);
    if (!ctx.json) console.log(`${key}\t${String(entry?.value ?? raw)}`);
    return { settings, key, value: entry?.value ?? raw };
  } finally {
    store.close();
  }
}

// -- apply-update ---------------------------------------------------------

async function applyUpdate(flags: Flags, ctx: Context): Promise<void> {
  if (ctx.json) {
    throw new CliError("E_CLI_UNSUPPORTED", "apply-update is an internal process verb", 2);
  }
  const argv = flags.positional;
  const code = await runApplyUpdateCli(argv);
  if (code !== 0) throw new CliError("E_CLI_FAILED", "apply-update did not complete", code);
}

// -- dispatch -------------------------------------------------------------

interface Command {
  run(flags: Flags, ctx: Context): Promise<unknown>;
}

const COMMANDS = new Map<string, Command>([
  [
    "doctor",
    {
      run: async (_flags, ctx) => {
        const result = await doctor(ctx.env);
        if (!ctx.json) printDoctor(result);
        return result;
      },
    },
  ],
  [
    "serve",
    {
      run: async (flags, ctx) => {
        await serve(flags, ctx);
        return { ok: true };
      },
    },
  ],
  ["host.add", { run: hostAdd }],
  ["host.list", { run: hostList }],
  ["host.remove", { run: hostRemove }],
  ["host.connect", { run: hostConnect }],
  ["host.test", { run: hostTest }],
  ["group.add", { run: groupAdd }],
  ["group.list", { run: groupList }],
  ["group.add-host", { run: groupAddHost }],
  ["group.remove-host", { run: groupRemoveHost }],
  ["key.set", { run: keySet }],
  ["key.list", { run: keyList }],
  ["key.remove", { run: keyRemove }],
  ["scriptlet.add", { run: scriptletAdd }],
  ["scriptlet.list", { run: scriptletList }],
  ["scriptlet.remove", { run: scriptletRemove }],
  ["buffer.list", { run: bufferList }],
  ["buffer.export", { run: bufferExport }],
  ["buffer.clear", { run: bufferClear }],
  ["session.list", { run: sessionList }],
  ["session.create", { run: sessionCreate }],
  ["session.screen", { run: sessionScreen }],
  ["session.send", { run: sessionSend }],
  ["session.wait", { run: sessionWait }],
  ["session.detach", { run: sessionDetach }],
  ["session.kill", { run: sessionKill }],
  ["vault.unlock", { run: vaultUnlock }],
  ["vault.lock", { run: vaultLock }],
  ["config.list", { run: configList }],
  ["config.get", { run: configGet }],
  ["config.set", { run: configSet }],
  [
    "apply-update",
    {
      run: async (flags, ctx) => {
        await applyUpdate(flags, ctx);
        return { ok: true };
      },
    },
  ],
]);

const NAMESPACE_COMMANDS = new Set([
  "host",
  "group",
  "key",
  "scriptlet",
  "buffer",
  "session",
  "vault",
  "config",
]);

function commandName(argv: string[]): { name: string; rest: string[] } | null {
  const [first, second, ...tail] = argv;
  if (first === undefined) return null;
  if (NAMESPACE_COMMANDS.has(first) && second !== undefined) {
    return { name: `${first}.${second}`, rest: tail };
  }
  return { name: first, rest: argv.slice(1) };
}

/** Conventional positional names accepted by an `--agent` envelope. */
const AGENT_POSITIONALS: Record<string, string[]> = {
  "host.add": ["name"],
  "host.remove": ["host"],
  "host.connect": ["host"],
  "host.test": ["host"],
  "group.add": ["name"],
  "group.add-host": ["group", "host"],
  "group.remove-host": ["group", "host"],
  "key.set": ["name"],
  "key.remove": ["name"],
  "scriptlet.add": ["name"],
  "scriptlet.remove": ["id"],
  "session.screen": ["id"],
  "session.send": ["id"],
  "session.wait": ["id"],
  "session.detach": ["id"],
  "session.kill": ["id"],
  "config.get": ["key"],
  "config.set": ["key"],
};

/** Map an `--agent` envelope's args to the same argv a person would type. */
function agentArgv(args: unknown, command: string): string[] {
  if (Array.isArray(args)) return args.map((item) => String(item));
  if (typeof args !== "object" || args === null) return [];
  const record = args as Record<string, unknown>;
  const positionalRaw = record.positional ?? record._;
  const mapped = Object.prototype.hasOwnProperty.call(AGENT_POSITIONALS, command)
    ? AGENT_POSITIONALS[command]
    : [];
  const consumed = new Set<string>(["positional", "_", "value", "passphrase", "body"]);
  const positional = Array.isArray(positionalRaw)
    ? positionalRaw.map((item) => String(item))
    : positionalRaw === undefined
      ? []
      : [String(positionalRaw)];
  if (positionalRaw === undefined) {
    for (const key of mapped) {
      if (record[key] === undefined || record[key] === null) continue;
      positional.push(String(record[key]));
      consumed.add(key);
    }
  }
  const flags: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (consumed.has(key)) continue;
    if (value === true) flags.push(`--${key}`);
    else if (value === false || value === null || value === undefined) continue;
    else if (Array.isArray(value)) {
      for (const item of value) flags.push(`--${key}`, String(item));
    } else flags.push(`--${key}`, String(value));
  }
  return [...positional, ...flags];
}

function applyAgentEnvelope(raw: string): { command: string; argv: string[]; inputs: Record<string, unknown> } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CliError("E_CLI_AGENT", `--agent is not valid JSON: ${messageOf(error)}`, 2);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CliError("E_CLI_AGENT", "--agent must be a JSON object", 2);
  }
  const envelope = parsed as Record<string, unknown>;
  if (typeof envelope.command !== "string" || envelope.command.length === 0) {
    throw new CliError("E_CLI_AGENT", '--agent needs a string "command"', 2);
  }
  const args = envelope.args;
  const argsRecord =
    typeof args === "object" && args !== null && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : {};
  const inputs: Record<string, unknown> = {};
  for (const key of ["value", "passphrase", "body"]) {
    if (Object.prototype.hasOwnProperty.call(envelope, key)) inputs[key] = envelope[key];
    else if (Object.prototype.hasOwnProperty.call(argsRecord, key)) inputs[key] = argsRecord[key];
  }
  return { command: envelope.command, argv: agentArgv(args, envelope.command), inputs };
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function errorCode(error: unknown): string {
  if (error instanceof TermError || error instanceof CliError) return error.code;
  return "E_CLI_FAILED";
}

async function main(argv: string[]): Promise<number> {
  const env = process.env;
  const agentAt = argv.indexOf("--agent");
  const agentStdin = argv.includes("--agent-stdin");
  if (agentAt !== -1 || agentStdin) {
    let raw: string | undefined;
    let fromStdin = false;
    if (agentStdin) {
      if (argv.length !== 1) {
        writeJson({ ok: false, code: "E_CLI_AGENT", error: "--agent-stdin does not take other arguments" });
        return 2;
      }
      try {
        requireStdin("agent envelope");
        raw = await readStdin();
      } catch (error) {
        writeJson({ ok: false, code: errorCode(error), error: messageOf(error) });
        return 2;
      }
      fromStdin = true;
    } else {
      raw = argv[agentAt + 1];
      if (raw === undefined) {
        writeJson({ ok: false, code: "E_CLI_AGENT", error: "--agent needs a JSON envelope" });
        return 2;
      }
      if (raw === "-") {
        try {
          requireStdin("agent envelope");
          raw = await readStdin();
        } catch (error) {
          writeJson({ ok: false, code: errorCode(error), error: messageOf(error) });
          return 2;
        }
        fromStdin = true;
      }
      const extras = argv.filter((_arg, index) => index !== agentAt && index !== agentAt + 1);
      if (extras.length > 0) {
        writeJson({ ok: false, code: "E_CLI_AGENT", error: "--agent does not take other arguments" });
        return 2;
      }
    }
    let envelope: { command: string; argv: string[]; inputs: Record<string, unknown> };
    try {
      if (!fromStdin) {
        let probe: Record<string, unknown>;
        try {
          probe = JSON.parse(raw) as Record<string, unknown>;
        } catch (error) {
          throw new CliError("E_CLI_AGENT", `--agent is not valid JSON: ${messageOf(error)}`, 2);
        }
        if (typeof probe !== "object" || probe === null || Array.isArray(probe)) {
          throw new CliError("E_CLI_AGENT", "--agent must be a JSON object", 2);
        }
        const argsProbe =
          typeof probe.args === "object" && probe.args !== null && !Array.isArray(probe.args)
            ? (probe.args as Record<string, unknown>)
            : {};
        for (const key of ["passphrase", "value", "body"]) {
          if (
            Object.prototype.hasOwnProperty.call(probe, key) ||
            Object.prototype.hasOwnProperty.call(argsProbe, key)
          ) {
            throw new CliError(
              "E_CLI_AGENT",
              `${key} must not travel in argv; use --agent - and pipe the envelope on stdin`,
              2,
            );
          }
        }
      }
      envelope = applyAgentEnvelope(raw);
    } catch (error) {
      writeJson({ ok: false, code: errorCode(error), error: messageOf(error) });
      return 2;
    }
    const resolved = commandName([envelope.command, ...envelope.argv]);
    const command = resolved === null ? undefined : COMMANDS.get(resolved.name);
    if (resolved === null || command === undefined) {
      writeJson({
        ok: false,
        code: "E_CLI_UNSUPPORTED",
        error: `unknown command '${envelope.command}'`,
      });
      return 2;
    }
    const ctx: Context = { json: true, env, inputs: envelope.inputs };
    try {
      const flags =
        resolved.name === "apply-update"
          ? { positional: resolved.rest, values: new Map<string, string | true>() }
          : parseArgs(resolved.rest);
      const result = await command.run(flags, ctx);
      const payload: Record<string, unknown> = isRecord(result)
        ? { command: resolved.name, ...result }
        : { command: resolved.name, result };
      if (!Object.prototype.hasOwnProperty.call(payload, "ok")) payload.ok = true;
      writeJson(payload);
      return payload.ok === false ? 1 : 0;
    } catch (error) {
      writeJson({ ok: false, code: errorCode(error), error: messageOf(error) });
      return error instanceof CliError ? error.exitCode : 1;
    }
  }

  const [first] = argv;
  if (first === undefined || first === "help" || first === "--help" || first === "-h") {
    process.stdout.write(USAGE);
    return first === undefined ? 2 : 0;
  }
  if (first === "--version" || first === "-v" || first === "-V") {
    console.log(versionLine(env));
    return 0;
  }
  // A packaged launch with flags but no verb (`--no-open --port 0 …`) means
  // `serve --ui`. The shared packager only rewrites the zero-argument case, so
  // the CLI owns this mapping.
  if (first.startsWith("-") && !FIRST_ARG_PASSTHROUGH.has(first)) {
    const serveFlags = new Set(["--port", "--relay-port", "--host", "--ui-dir", "--no-open"]);
    if (!serveFlags.has(first)) {
      console.error(`E_CLI_USAGE: unknown option '${first}'`);
      return 2;
    }
    return main(["serve", "--ui", ...argv]);
  }

  const resolved = commandName(argv);
  const command = resolved === null ? undefined : COMMANDS.get(resolved.name);
  if (resolved === null || command === undefined) {
    console.error(`E_CLI_UNSUPPORTED: '${argv.join(" ")}' is not a command`);
    process.stderr.write(USAGE);
    return 2;
  }
  const ctx: Context = { json: false, env, inputs: {} };
  try {
    // apply-update forwards the helper's own argv verbatim, including
    // `--relaunch ...`, so it must not go through the product flag parser.
    const flags =
      resolved.name === "apply-update"
        ? { positional: resolved.rest, values: new Map<string, string | true>() }
        : parseArgs(resolved.rest);
    if (bool(flags, "help")) {
      process.stdout.write(USAGE);
      return 0;
    }
    if (bool(flags, "version")) {
      console.log(versionLine(env));
      return 0;
    }
    const result = await command.run(flags, ctx);
    if (isRecord(result) && result.ok === false) return 1;
    return 0;
  } catch (error) {
    const code = errorCode(error);
    console.error(`${code}: ${messageOf(error)}`);
    return error instanceof CliError ? error.exitCode : 1;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A double-clicked binary should not open on Node-internal warnings. */
function quietExperimentalWarnings(): void {
  if (!isSea()) return;
  process.removeAllListeners("warning");
  process.on("warning", (warning) => {
    if (warning.name === "ExperimentalWarning" && /SQLite|single executable/i.test(String(warning.message))) return;
    console.error(`${warning.name || "Warning"}: ${warning.message}`);
  });
}

/**
 * The packager records SURE_TERM_BUILD but not a build date. A packaged
 * binary's own mtime is the honest proxy, and the updater needs a date to
 * refuse downgrading a newer local build. Source runs are untouched.
 */
function applyPackagedBuildDate(): void {
  if ((process.env.SURE_TERM_BUILD_DATE ?? "").length > 0) return;
  try {
    if (isSea()) {
      process.env.SURE_TERM_BUILD_DATE = statSync(process.execPath).mtime.toISOString();
    }
  } catch {
    // The updater falls back to build inequality without a date.
  }
}

quietExperimentalWarnings();
applyPackagedBuildDate();

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(`${errorCode(error)}: ${messageOf(error)}`);
    process.exitCode = 1;
  });
