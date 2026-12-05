// SPDX-License-Identifier: MIT
// CLI surface: version/help, doctor, the JSON agent envelope, host/group/key/
// scriptlet CRUD against a temporary home, the bounded buffer and serve.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { TERM_VERSION } from "@shing.wong/sure-agent-term-host-node";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "..", "..", "..");
const CLI = join(ROOT, "packages", "cli", "dist", "index.js");
const VAULT_PASSPHRASE = ["vault", "pass", "phrase", "9"].join("-");

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(t, args, options = {}) {
  const home = options.home ?? tempDir(t, "sure-term-cli-");
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    input: options.input ?? undefined,
    env: {
      ...process.env,
      SURE_TERM_HOME: home,
      SURE_TERM_UPDATE_URL: "",
      SURE_TERM_BUILD: "",
      SURE_TERM_CORE_WASM: "",
      SURE_TERM_UI_DIR: "",
      ...(options.env ?? {}),
    },
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, home };
}

test("version and help match the manifest version", (t) => {
  const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.equal(manifest.version, TERM_VERSION);
  const version = run(t, ["--version"]);
  assert.equal(version.code, 0);
  assert.equal(version.stdout.trim(), manifest.version);
  const help = run(t, ["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /serve --ui/);
  assert.match(help.stdout, /--agent/);
});

test("doctor reports ok and warn lines and exits zero", (t) => {
  const result = run(t, ["doctor"]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /ok {3}node:/);
  assert.match(result.stdout, /ok {3}core\.wasm: ABI v1/);
  assert.match(result.stdout, /warn (vault|update|auth):/);
  assert.match(result.stdout, /all hard checks passed/);
});

test("doctor exits non-zero only on a hard failure", (t) => {
  const home = tempDir(t, "sure-term-cli-");
  const result = run(t, ["doctor"], {
    home,
    env: { SURE_TERM_CORE_WASM: join(home, "missing-core.wasm") },
  });
  assert.equal(result.code, 1);
  assert.match(result.stdout, /FAIL core\.wasm:/);
  assert.match(result.stdout, /hard check\(s\) failed/);
});

test("--agent doctor returns JSON only", (t) => {
  const result = run(t, ["--agent", JSON.stringify({ command: "doctor" })]);
  assert.equal(result.code, 0, result.stderr);
  const body = JSON.parse(result.stdout);
  assert.equal(body.command, "doctor");
  assert.equal(body.ok, true);
  assert.ok(Array.isArray(body.checks));
  assert.ok(body.checks.some((check) => check.name === "core.wasm"));
});

test("--agent host CRUD returns JSON and never a password field", (t) => {
  const home = tempDir(t, "sure-term-cli-");
  const empty = run(t, ["--agent", JSON.stringify({ command: "host.list" })], { home });
  assert.equal(empty.code, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout).hosts, []);

  const added = run(
    t,
    [
      "--agent",
      JSON.stringify({
        command: "host.add",
        args: {
          name: "edge",
          kind: "ssh",
          address: "example.com",
          port: 2222,
          username: "deploy",
        },
      }),
    ],
    { home },
  );
  assert.equal(added.code, 0, added.stderr);
  const addedBody = JSON.parse(added.stdout);
  assert.equal(addedBody.ok, true);
  assert.equal(addedBody.host.name, "edge");
  assert.equal(addedBody.host.address, "example.com");
  assert.equal(addedBody.host.port, 2222);

  const listed = run(t, ["--agent", JSON.stringify({ command: "host.list" })], { home });
  const hosts = JSON.parse(listed.stdout).hosts;
  assert.equal(hosts.length, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(hosts[0], "password"), false);

  const removed = run(
    t,
    ["--agent", JSON.stringify({ command: "host.remove", args: ["edge"] })],
    { home },
  );
  assert.equal(removed.code, 0, removed.stderr);
  assert.equal(JSON.parse(removed.stdout).removed.name, "edge");
});

test("host test and connect expose connection management without argv secrets", (t) => {
  const home = tempDir(t, "sure-term-cli-");
  assert.equal(run(t, ["host", "add", "local", "--kind", "local"], { home }).code, 0);

  const tested = run(t, ["host", "test", "local"], { home });
  assert.equal(tested.code, 0, tested.stderr);
  assert.match(tested.stdout, /connection to local succeeded/);

  const unknown = run(t, ["host", "connect", "missing"], { home });
  assert.notEqual(unknown.code, 0);
  assert.match(unknown.stderr, /E_HOST_NOT_FOUND/);

  const agent = run(
    t,
    ["--agent", JSON.stringify({ command: "host.connect", args: ["local"] })],
    { home },
  );
  assert.notEqual(agent.code, 0);
  assert.equal(JSON.parse(agent.stdout).code, "E_CLI_UNSUPPORTED");
});

test("host, group and scriptlet CRUD work against a temporary home", (t) => {
  const home = tempDir(t, "sure-term-cli-");
  const local = run(t, ["host", "add", "local", "--kind", "local"], { home });
  assert.equal(local.code, 0, local.stderr);
  assert.match(local.stdout, /added host 1: local/);

  const remote = run(
    t,
    ["host", "add", "edge", "--kind", "ssh", "--address", "example.com", "--port", "2222", "--username", "deploy"],
    { home },
  );
  assert.equal(remote.code, 0, remote.stderr);

  const hosts = run(t, ["host", "list"], { home });
  assert.match(hosts.stdout, /1\tlocal\tlocal\t127\.0\.0\.1:22/);
  assert.match(hosts.stdout, /2\tedge\tssh\texample\.com:2222\tdeploy/);

  assert.equal(run(t, ["group", "add", "prod"], { home }).code, 0);
  const membership = run(t, ["group", "add-host", "prod", "edge"], { home });
  assert.equal(membership.code, 0, membership.stderr);
  const groups = run(t, ["group", "list"], { home });
  assert.match(groups.stdout, /prod\t2:edge/);
  assert.equal(run(t, ["group", "remove-host", "1", "2"], { home }).code, 0);

  const badMode = run(t, ["scriptlet", "add", "manual", "--mode", "manual"], {
    home,
    input: "true\n",
  });
  assert.equal(badMode.code, 2);
  assert.match(badMode.stderr, /semi-auto.*auto/);

  const added = run(t, ["scriptlet", "add", "deploy", "--mode", "semi-auto"], {
    home,
    input: "kubectl apply -f deploy.yaml\n",
  });
  assert.equal(added.code, 0, added.stderr);
  const list = run(t, ["scriptlet", "list"], { home });
  assert.match(list.stdout, /1\tdeploy\tsemi-auto/);
  assert.equal(run(t, ["scriptlet", "remove", "1"], { home }).code, 0);
});

test("vault keys are stored with a passphrase env and listed masked only", (t) => {
  const home = tempDir(t, "sure-term-cli-");
  const secretValue = ["key", "value", "42"].join("-");
  const set = run(t, ["key", "set", "deploy-key"], {
    home,
    env: { SURE_TERM_VAULT_PASSPHRASE: VAULT_PASSPHRASE },
    input: `${secretValue}\n`,
  });
  assert.equal(set.code, 0, set.stderr);
  assert.match(set.stdout, /stored key deploy-key/);
  assert.doesNotMatch(`${set.stdout}${set.stderr}`, new RegExp(secretValue));

  const list = run(t, ["key", "list"], {
    home,
    env: { SURE_TERM_VAULT_PASSPHRASE: VAULT_PASSPHRASE },
  });
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /deploy-key/);
  assert.doesNotMatch(`${list.stdout}${list.stderr}`, new RegExp(secretValue));

  const wrong = run(t, ["key", "list"], {
    home,
    env: { SURE_TERM_VAULT_PASSPHRASE: `${VAULT_PASSPHRASE}-wrong` },
  });
  assert.notEqual(wrong.code, 0);

  const removed = run(t, ["key", "remove", "deploy-key"], {
    home,
    env: { SURE_TERM_VAULT_PASSPHRASE: VAULT_PASSPHRASE },
  });
  assert.equal(removed.code, 0, removed.stderr);
  const after = run(t, ["key", "list"], {
    home,
    env: { SURE_TERM_VAULT_PASSPHRASE: VAULT_PASSPHRASE },
  });
  assert.match(after.stdout, /no keys/);
});

test("buffer export stays inside the 2000-line core bound and clears", (t) => {
  const home = tempDir(t, "sure-term-cli-");
  const capture = join(home, "capture.txt");
  const lines = Array.from({ length: 2005 }, (_value, index) => `line ${index + 1}`);
  writeFileSync(capture, `${lines.join("\n")}\n`);

  const list = run(t, ["buffer", "list", "--in", capture], { home });
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /2000 line\(s\) in the bounded core buffer/);

  const json = run(t, ["buffer", "export", "--in", capture, "--format", "json"], { home });
  assert.equal(json.code, 0, json.stderr);
  const exported = JSON.parse(json.stdout);
  assert.equal(exported.count, 2000);
  assert.equal(exported.lines[0], "line 1");
  assert.equal(exported.lines[1999], "line 2000");

  const outFile = join(home, "export.txt");
  const txt = run(t, ["buffer", "export", "--in", capture, "--out", outFile], { home });
  assert.equal(txt.code, 0, txt.stderr);
  const written = readFileSync(outFile, "utf8").trimEnd().split("\n");
  assert.equal(written.length, 2000);

  const cleared = run(t, ["buffer", "clear", "--in", capture], { home });
  assert.equal(cleared.code, 0, cleared.stderr);
  assert.equal(readFileSync(capture, "utf8"), "");
});

test("serve --ui publishes the M3a console shell and the relay URL", async (t) => {
  const home = tempDir(t, "sure-term-cli-");
  const child = spawn(
    process.execPath,
    [CLI, "serve", "--ui", "--port", "0", "--no-open"],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        SURE_TERM_HOME: home,
        SURE_TERM_UPDATE_URL: "",
        SURE_TERM_BUILD: "",
        SURE_TERM_CORE_WASM: "",
        SURE_TERM_UI_DIR: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const urls = await new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(`no UI/relay URL. stdout=${stdout} stderr=${stderr}`)), 15000);
    const check = () => {
      const ui = /UI on (http:\/\/127\.0\.0\.1:\d+)\//.exec(stdout);
      const relay = /relay on (ws:\/\/127\.0\.0\.1:\d+)\//.exec(stdout);
      if (ui && relay) {
        clearTimeout(timer);
        resolvePromise({ ui: ui[1], relay: relay[1] });
      }
    };
    child.stdout.on("data", check);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`serve exited early with ${code}: ${stderr}`));
    });
  });
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGTERM");
  });
  assert.equal(new URL(urls.ui).port, new URL(urls.relay).port);
  const url = urls.ui;
  const page = await fetch(`${url}/`);
  const body = await page.text();
  assert.equal(page.status, 200);
  assert.ok(Buffer.byteLength(body) > 1024, `console page was ${Buffer.byteLength(body)} bytes`);
  assert.match(body, /sure-console/);
  assert.match(body, /id="login-form"/);
  assert.match(body, /\/api\/health/);
  const health = await fetch(`${url}/api/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).name, "sure-agent-term");

  const exited = new Promise((resolvePromise) => child.once("exit", (code) => resolvePromise(code)));
  child.kill("SIGTERM");
  assert.equal(await exited, 0);
});

test("serve --ui --relay-port 0 opts into a separate relay port", async (t) => {
  const home = tempDir(t, "sure-term-cli-");
  const child = spawn(
    process.execPath,
    [CLI, "serve", "--ui", "--port", "0", "--relay-port", "0", "--no-open"],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        SURE_TERM_HOME: home,
        SURE_TERM_UPDATE_URL: "",
        SURE_TERM_BUILD: "",
        SURE_TERM_CORE_WASM: "",
        SURE_TERM_UI_DIR: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const urls = await new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(`no UI/relay URL. stdout=${stdout} stderr=${stderr}`)), 15000);
    const check = () => {
      const ui = /UI on (http:\/\/127\.0\.0\.1:\d+)\//.exec(stdout);
      const relay = /relay on (ws:\/\/127\.0\.0\.1:\d+)\//.exec(stdout);
      if (ui && relay) {
        clearTimeout(timer);
        resolvePromise({ ui: ui[1], relay: relay[1] });
      }
    };
    child.stdout.on("data", check);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`serve exited early with ${code}: ${stderr}`));
    });
  });
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGTERM");
  });
  assert.notEqual(new URL(urls.ui).port, new URL(urls.relay).port);

  const exited = new Promise((resolvePromise) => child.once("exit", (code) => resolvePromise(code)));
  child.kill("SIGTERM");
  assert.equal(await exited, 0);
});

test("serve rejects a colliding --relay-port", (t) => {
  const result = run(t, [
    "serve",
    "--ui",
    "--port",
    "8798",
    "--relay-port",
    "8798",
    "--no-open",
  ]);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /--relay-port.*must differ/i);
});

test("--agent rejects unknown commands and malformed envelopes as JSON", (t) => {
  const unknown = run(t, ["--agent", JSON.stringify({ command: "nope" })]);
  assert.equal(unknown.code, 2);
  const unknownBody = JSON.parse(unknown.stdout);
  assert.equal(unknownBody.ok, false);
  assert.equal(unknownBody.code, "E_CLI_UNSUPPORTED");

  const malformed = run(t, ["--agent", "{"]);
  assert.equal(malformed.code, 2);
  assert.equal(JSON.parse(malformed.stdout).code, "E_CLI_AGENT");
});

test("--agent - reads secrets from stdin and rejects secrets in argv", (t) => {
  const piped = run(t, ["--agent", "-"], {
    input: JSON.stringify({ command: "doctor" }),
  });
  assert.equal(piped.code, 0, piped.stderr);
  assert.equal(JSON.parse(piped.stdout).command, "doctor");

  const argSecret = run(
    t,
    ["--agent", JSON.stringify({ command: "key.set", args: { name: "x" }, passphrase: "pw" })],
  );
  assert.equal(argSecret.code, 2);
  assert.equal(JSON.parse(argSecret.stdout).code, "E_CLI_AGENT");

  const nullEnvelope = run(t, ["--agent", "null"]);
  assert.equal(nullEnvelope.code, 2);
  assert.equal(JSON.parse(nullEnvelope.stdout).code, "E_CLI_AGENT");
});

test("apply-update without a pid is a usage error and changes nothing", (t) => {
  const result = run(t, ["apply-update"]);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /apply-update: usage/);
});

test("session, vault and config verbs drive the running host", async (t) => {
  const home = tempDir(t, "sure-term-cli-");
  const child = spawn(
    process.execPath,
    [CLI, "serve", "--ui", "--port", "0", "--no-open"],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        SURE_TERM_HOME: home,
        SURE_TERM_UPDATE_URL: "",
        SURE_TERM_BUILD: "",
        SURE_TERM_CORE_WASM: "",
        SURE_TERM_UI_DIR: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });
  let stdout = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  await new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(`serve did not start: ${stdout}`)), 15000);
    const check = () => {
      if (/UI on http:\/\/127\.0\.0\.1:\d+\//.test(stdout)) {
        clearTimeout(timer);
        resolvePromise();
      }
    };
    child.stdout.on("data", check);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`serve exited early with ${code}`));
    });
  });

  const agent = (command, args = {}) =>
    run(t, ["--agent", JSON.stringify({ command, args })], { home });
  const created = agent("session.create", { title: "cli", cols: 80, rows: 24 });
  assert.equal(created.code, 0, created.stderr);
  const session = JSON.parse(created.stdout).session;
  assert.match(session.id, /^ses_/);
  assert.equal(session.state, "detached");

  const listed = agent("session.list");
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(JSON.parse(listed.stdout).sessions[0].id, session.id);

  const sent = agent("session.send", { id: session.id, text: "echo CLI_OK", enter: true });
  assert.equal(sent.code, 0, sent.stderr);
  const waited = agent("session.wait", { id: session.id, match: "CLI_OK", timeout: 5000 });
  assert.equal(waited.code, 0, waited.stderr);
  assert.equal(JSON.parse(waited.stdout).matched, true);

  const screen = agent("session.screen", { id: session.id, view: "scrollback" });
  assert.equal(screen.code, 0, screen.stderr);
  assert.equal(JSON.parse(screen.stdout).lines.includes("CLI_OK"), true);

  const detached = agent("session.detach", { id: session.id });
  assert.equal(detached.code, 0, detached.stderr);
  assert.equal(JSON.parse(agent("session.list").stdout).sessions[0].state, "detached");
  const killed = agent("session.kill", { id: session.id });
  assert.equal(killed.code, 0, killed.stderr);

  const unlocked = run(t, ["vault", "unlock", "--passphrase-stdin"], {
    home,
    input: `${VAULT_PASSPHRASE}\n`,
  });
  assert.equal(unlocked.code, 0, unlocked.stderr);
  const locked = run(t, ["vault", "lock"], { home });
  assert.equal(locked.code, 0, locked.stderr);

  const listedConfig = run(t, ["config", "list"], { home });
  assert.equal(listedConfig.code, 0, listedConfig.stderr);
  assert.match(listedConfig.stdout, /session\.maxDetachedSessions\t16/);
  const set = run(t, ["config", "set", "session.maxDetachedSessions", "5"], { home });
  assert.equal(set.code, 0, set.stderr);
  const get = run(t, ["config", "get", "session.maxDetachedSessions"], { home });
  assert.equal(get.code, 0, get.stderr);
  assert.equal(get.stdout.trim(), "5");
});
