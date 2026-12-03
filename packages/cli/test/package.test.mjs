// SPDX-License-Identifier: MIT
// SEA packaging smoke: build the real single-file CLI once with sure-pack,
// copy it outside the checkout (no node_modules), and prove --version/doctor,
// the console shell, the /__update auth gate and the cold-start budget.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { assertColdStart } from "@shing.wong/sure-wasm-helper/bench-cold";
import { runSurePackCli } from "@shing.wong/sure-wasm-helper/packager";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "..", "..", "..");
const CONFIG = join(ROOT, "sure-pack.json");
const VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
const EXE = process.platform === "win32" ? "sure-agent-term.exe" : "sure-agent-term";

let work = "";
let isolated = "";
let binary = "";

before(async () => {
  work = mkdtempSync(join(tmpdir(), "sure-term-package-"));
  const out = join(work, "bundle", EXE);
  const previous = process.cwd();
  process.chdir(ROOT);
  try {
    const code = await runSurePackCli(["--config", CONFIG, "--out", out]);
    assert.equal(code, 0, "sure-pack must succeed");
  } finally {
    process.chdir(previous);
  }
  isolated = join(work, "standalone");
  mkdirSync(isolated, { recursive: true });
  binary = join(isolated, EXE);
  copyFileSync(out, binary);
  if (process.platform !== "win32") chmodSync(binary, 0o755);
}, { timeout: 180000 });

after(() => {
  if (work.length > 0) rmSync(work, { recursive: true, force: true });
});

function envFor(extra = {}) {
  const home = mkdtempSync(join(work, "home-"));
  return {
    ...process.env,
    SURE_TERM_HOME: join(home, "store"),
    XDG_CACHE_HOME: join(home, "cache"),
    SURE_TERM_UPDATE_URL: "",
    ...extra,
  };
}

test("the standalone binary answers --version without a checkout", () => {
  const result = spawnSync(binary, ["--version"], { cwd: isolated, encoding: "utf8", env: envFor() });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    result.stdout.trim().startsWith(VERSION),
    `${result.stdout.trim()} does not start with ${VERSION}`,
  );
});

test("the standalone binary embeds the SSH client and a fixed default port", () => {
  const bytes = readFileSync(binary);
  assert.equal(
    bytes.includes(Buffer.from("ssh2/lib/client")),
    true,
    "ssh2 must be bundled, not left as a runtime import",
  );
  const config = readFileSync(CONFIG, "utf8");
  assert.match(config, /"noArgsArgs":\s*"serve --ui --port 8798/);
});

test("the standalone binary runs doctor with the script PTY fallback", () => {
  const result = spawnSync(binary, ["doctor"], { cwd: isolated, encoding: "utf8", env: envFor() });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ok {3}core\.wasm: ABI v1/);
  assert.match(result.stdout, /pty: (node-pty|script fallback|E_PTY_UNAVAILABLE)/);
  assert.doesNotMatch(result.stdout, /FAIL/);
});

test("a flag-only launch serves the console shell and protects /__update", async (t) => {
  const env = envFor();
  const child = spawn(binary, ["--no-open", "--port", "0", "--relay-port", "0"], {
    cwd: isolated,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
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
  const url = await new Promise((resolvePromise, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`no UI URL. stdout=${stdout} stderr=${stderr}`)),
      20000,
    );
    child.stdout.on("data", () => {
      const match = /UI on (http:\/\/127\.0\.0\.1:\d+)\//.exec(stdout);
      if (match) {
        clearTimeout(timer);
        resolvePromise(match[1]);
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`standalone binary exited early with ${code}: ${stderr}`));
    });
  });

  const page = await fetch(`${url}/`);
  const body = await page.text();
  assert.equal(page.status, 200);
  assert.ok(Buffer.byteLength(body) > 1024, `console page was ${Buffer.byteLength(body)} bytes`);
  assert.match(body, /sure-console/);

  const health = await fetch(`${url}/api/health`);
  assert.equal(health.status, 200);

  const update = await fetch(`${url}/__update`);
  assert.equal(update.status, 401);
  assert.equal((await update.json()).code, "E_AUTH_DENIED");

  const exited = new Promise((resolvePromise) => child.once("exit", (code) => resolvePromise(code)));
  child.kill("SIGTERM");
  assert.equal(await exited, 0);
});

test("the standalone binary meets the cold-start budget", async () => {
  const measurement = await assertColdStart({
    binary,
    args: ["--no-open", "--port", "0", "--relay-port", "0"],
    runs: 3,
    budgetMs: 350,
    timeoutMs: 30000,
    httpPath: "/",
    minBodyBytes: 1024,
    env: envFor(),
  });
  assert.ok(measurement.median <= 350, `median ${measurement.median} ms`);
  for (const run of measurement.runs) {
    assert.ok(run.bodyBytes > 1024, `body was ${run.bodyBytes} bytes`);
  }
});
