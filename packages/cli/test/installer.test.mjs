// SPDX-License-Identifier: MIT
// The release installers must target this repository, pass POSIX syntax, and
// actually install from a loopback manifest. The release publish job repeats
// the loopback check against the packaged SEA (scripts/smoke-installers.mjs).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "..", "..", "..");
const BINARY = "#!/bin/sh\necho \"0.3.14 (build abc123)\"\n";

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), "sure-term-installer-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function runSh(script, args, env = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn("sh", [script, ...args], {
      env: { ...process.env, SURE_INSTALL_OS: "linux", SURE_INSTALL_ARCH: "x64", ...env },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 30000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolvePromise({ status, stdout, stderr });
    });
  });
}

test("the term installer targets the term release channel", async (t) => {
  const dir = await workspace(t);
  execFileSync(
    process.execPath,
    [join(ROOT, "scripts", "generate-installers.mjs"), "--out-dir", dir],
    { stdio: "pipe" },
  );
  const sh = await readFile(join(dir, "install.sh"), "utf8");
  const ps1 = await readFile(join(dir, "install.ps1"), "utf8");

  assert.match(sh, /^#!\/bin\/sh\n# SPDX-License-Identifier: MIT\n/);
  assert.match(sh, /github\.com\/ShingWong\/sure-agent-term\/releases\/latest\/download\/latest\.json/);
  assert.match(sh, /github\.com\/ShingWong\/sure-agent-term\/releases\/download\/\{tag\}\/latest\.json/);
  assert.match(sh, /main "\$@"\n$/);
  assert.equal((sh.match(/--proto '=https'/g) ?? []).length, 1);
  assert.equal((sh.match(/--proto-redir '=https'/g) ?? []).length, 1);
  assert.match(sh, /if \[ "\$_si_loopback" = 1 \]; then\n\s+curl -fsSL --connect-timeout/);

  assert.match(ps1, /^# SPDX-License-Identifier: MIT\n/);
  assert.ok(ps1.includes("sureDefaultSubdir = 'sure-agent-term\\bin'"));
  assert.doesNotMatch(ps1, /Get-FileHash/);
  assert.match(ps1, /Invoke-SureInstall\s*$/m);

  if (process.platform !== "win32") {
    execFileSync("sh", ["-n", join(dir, "install.sh")], { stdio: "pipe" });
  }
});

test(
  "the term installer installs from a loopback manifest",
  { skip: process.platform === "win32" },
  async (t) => {
    const dir = await workspace(t);
    execFileSync(
      process.execPath,
      [join(ROOT, "scripts", "generate-installers.mjs"), "--out-dir", dir],
      { stdio: "pipe" },
    );

    const files = {};
    const server = createServer((request, response) => {
      const name = (request.url ?? "/").replace(/^\//, "");
      const body = files[name];
      if (body === undefined) {
        response.writeHead(404);
        response.end("not found");
        return;
      }
      response.writeHead(200, {
        "content-type": name.endsWith(".json") ? "application/json" : "application/octet-stream",
      });
      response.end(body);
    });
    await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
    t.after(() => new Promise((resolvePromise) => server.close(resolvePromise)));
    const port = server.address().port;

    Object.assign(files, {
      "sure-agent-term": BINARY,
      "latest.json": JSON.stringify({
        version: "0.3.14",
        assets: {
          "linux-x64": {
            url: `http://127.0.0.1:${port}/sure-agent-term`,
            sha256: createHash("sha256").update(BINARY).digest("hex"),
            size: Buffer.byteLength(BINARY),
            build: "abc123",
          },
        },
      }),
    });

    const out = join(dir, "out");
    const result = await runSh(join(dir, "install.sh"), [
      "--manifest-url",
      `http://127.0.0.1:${port}/latest.json`,
      "--dir",
      out,
    ]);
    assert.equal(result.status, 0, result.stderr);
    const version = execFileSync(join(out, "sure-agent-term"), ["--version"], {
      encoding: "utf8",
    }).trim();
    assert.equal(version, "0.3.14 (build abc123)");
  },
);
