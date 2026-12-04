// SPDX-License-Identifier: MIT
// Pre-publish smoke: install the built Linux payload through dist/install.sh
// from a local loopback manifest, then run the installed binary.
//
//   node scripts/smoke-installers.mjs
//
// Runs in the release publish job after `npm run release:installers`.

import { spawn } from "node:child_process";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "..");
const DIST = resolve(ROOT, "dist");
const manifestPath = join(DIST, "latest.json");
const installer = join(DIST, "install.sh");

const platform = process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";
const arch = process.arch === "arm64" ? "arm64" : "x64";
const key = `${platform}-${arch}`;

const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const asset = manifest.assets[key];
if (asset === undefined) {
  console.error(`smoke-installers: ${key} is absent from ${manifestPath}`);
  process.exit(1);
}
const assetName = basename(new URL(asset.url).pathname);
const assetPath = join(DIST, assetName);
if (!existsSync(assetPath)) {
  console.error(`smoke-installers: missing ${assetPath}`);
  process.exit(1);
}

let port = 0;
const server = createServer((request, response) => {
  if (request.url === "/latest.json") {
    const body = {
      ...manifest,
      assets: {
        [key]: {
          ...asset,
          url: `http://127.0.0.1:${port}/${assetName}`,
        },
      },
    };
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
    return;
  }
  if (request.url === `/${assetName}`) {
    response.writeHead(200, { "content-type": "application/octet-stream" });
    createReadStream(assetPath).pipe(response);
    return;
  }
  response.writeHead(404);
  response.end("not found");
});

function run(command, args, env = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolvePromise({ status, stdout, stderr }));
  });
}

const work = await mkdtemp(join(tmpdir(), "sure-term-installer-"));
try {
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  port = server.address().port;

  const installed = await run("sh", [
    installer,
    "--manifest-url",
    `http://127.0.0.1:${port}/latest.json`,
    "--dir",
    work,
  ]);
  if (installed.status !== 0) {
    console.error(installed.stdout);
    console.error(installed.stderr);
    throw new Error(`install.sh exited ${installed.status}`);
  }

  const version = await run(join(work, "sure-agent-term"), ["--version"]);
  if (version.status !== 0) {
    console.error(version.stdout);
    console.error(version.stderr);
    throw new Error(`installed binary --version exited ${version.status}`);
  }
  console.log(`smoke-installers: ${version.stdout.trim()}`);
} finally {
  server.close();
  await rm(work, { recursive: true, force: true });
}
