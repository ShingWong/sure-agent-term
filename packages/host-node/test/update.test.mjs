// SPDX-License-Identifier: MIT
// Update boundary: loopback-only mock manifest/payload, verified download,
// checksum cleanup, source-checkout refusal, and /__update auth + CSRF rules.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  TermAuth,
  TermStore,
  Vault,
  DEFAULT_UPDATE_URL,
  applyTermUpdate,
  checkTermUpdate,
  downloadTermUpdate,
  resolveUpdateManifestUrl,
  startHostServer,
} from "../dist/index.js";

const ADMIN_EMAIL = "admin@example.com";
const ADMIN_SECRET = ["Local", "Admin", "1"].join("");
const PAYLOAD = Buffer.from("mock packaged payload for the update tests\n", "utf8");

function archKey() {
  return `${process.platform}-${process.arch === "arm64" ? "arm64" : "x64"}`;
}

async function releaseServer(t, { sha256 } = {}) {
  const digest = sha256 ?? createHash("sha256").update(PAYLOAD).digest("hex");
  const server = createServer((req, res) => {
    const host = req.headers.host ?? "127.0.0.1";
    if (req.url === "/latest.json") {
      const body = JSON.stringify({
        version: "0.2.1",
        assets: {
          [archKey()]: {
            build: "release-2",
            url: `http://${host}/payload`,
            sha256: digest,
            size: PAYLOAD.length,
          },
        },
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(body);
      return;
    }
    if (req.url === "/payload") {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(PAYLOAD);
      return;
    }
    res.writeHead(404).end("not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const port = server.address().port;
  return {
    manifestUrl: `http://127.0.0.1:${port}/latest.json`,
    payloadUrl: `http://127.0.0.1:${port}/payload`,
    sha256: digest,
  };
}

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("checkTermUpdate reports an available loopback build without downloading", async (t) => {
  const release = await releaseServer(t);
  const info = await checkTermUpdate({
    manifestUrl: release.manifestUrl,
    currentVersion: "0.3.0",
    currentBuild: "release-1",
    downloadsDir: tempDir(t, "sure-term-downloads-"),
  });
  assert.equal(info.ok, true);
  assert.equal(info.updateAvailable, true);
  assert.equal(info.latest, "release-2");
  assert.equal(info.asset.sha256, release.sha256);
  assert.equal(info.selfUpdate, false, "the test runner is node, not the packed app");
});

test("downloadTermUpdate verifies the sha256 and keeps the payload", async (t) => {
  const release = await releaseServer(t);
  const downloads = tempDir(t, "sure-term-downloads-");
  const result = await downloadTermUpdate({
    manifestUrl: release.manifestUrl,
    currentVersion: "0.3.0",
    currentBuild: "release-1",
    downloadsDir: downloads,
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.sha256, release.sha256);
  assert.equal(result.bytes, PAYLOAD.length);
  assert.equal(existsSync(result.path), true);
  assert.deepEqual(readFileSync(result.path), PAYLOAD);
  assert.deepEqual(readdirSync(downloads), [result.name]);
});

test("downloadTermUpdate removes the partial file when the sha256 does not match", async (t) => {
  const release = await releaseServer(t, { sha256: "0".repeat(64) });
  const downloads = tempDir(t, "sure-term-downloads-");
  const result = await downloadTermUpdate({
    manifestUrl: release.manifestUrl,
    currentVersion: "0.3.0",
    currentBuild: "release-1",
    downloadsDir: downloads,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "E_UPDATE_CHECKSUM");
  assert.deepEqual(readdirSync(downloads), []);
});

test("applyTermUpdate refuses a source checkout before fetching or downloading", async (t) => {
  const release = await releaseServer(t);
  const downloads = tempDir(t, "sure-term-downloads-");
  const result = await applyTermUpdate({
    manifestUrl: release.manifestUrl,
    currentVersion: "0.3.0",
    currentBuild: "release-1",
    downloadsDir: downloads,
    execPath: join(downloads, "node"),
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "E_UPDATE_SOURCE_CHECKOUT");
  assert.equal(result.restarting, undefined);
  assert.deepEqual(readdirSync(downloads), []);
});

test("the default channel is the GitHub latest release and empty disables it", async () => {
  assert.equal(resolveUpdateManifestUrl({ env: {} }), DEFAULT_UPDATE_URL);
  assert.equal(
    resolveUpdateManifestUrl({ env: { SURE_TERM_UPDATE_URL: "https://updates.example/latest.json" } }),
    "https://updates.example/latest.json",
  );
  assert.equal(resolveUpdateManifestUrl({ env: { SURE_TERM_UPDATE_URL: "" } }), null);
  assert.equal(resolveUpdateManifestUrl({ manifestUrl: "", env: {} }), null);

  const info = await checkTermUpdate({ manifestUrl: "", env: {} });
  assert.equal(info.ok, false);
  assert.equal(info.code, "E_UPDATE_CONFIG");
  assert.match(info.error, /disabled/);
});

function endpointsFixture(t) {
  const home = tempDir(t, "sure-term-update-home-");
  const uiDir = join(home, "ui");
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>M2 status</title>");
  const store = new TermStore({ home });
  const vault = new Vault(store);
  t.after(() => {
    store.close();
  });
  return { home, uiDir, store, vault };
}

test("/__update needs a session cookie and POST needs the CSRF header and origin", async (t) => {
  const release = await releaseServer(t);
  const parts = endpointsFixture(t);
  const downloads = tempDir(t, "sure-term-downloads-");
  const auth = await TermAuth.create({
    env: { SURE_TERM_ADMIN_EMAIL: ADMIN_EMAIL, SURE_TERM_ADMIN_PASSWORD: ADMIN_SECRET },
  });
  const server = await startHostServer({
    uiDir: parts.uiDir,
    home: parts.home,
    store: parts.store,
    vault: parts.vault,
    auth,
    port: 0,
    relayPort: 0,
    noOpen: true,
    update: {
      manifestUrl: release.manifestUrl,
      currentVersion: "0.3.0",
      currentBuild: "release-1",
      downloadsDir: downloads,
      env: {},
    },
  });
  t.after(() => server.close());

  const base = server.uiUrl.replace(/\/$/, "");
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200, "the UI is public static content");

  const anonymous = await fetch(`${base}/__update`);
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json()).code, "E_AUTH_DENIED");

  const login = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-sure-term": "1" },
    body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_SECRET }),
  });
  assert.equal(login.status, 200);
  const cookie = (login.headers.getSetCookie?.() ?? [])[0].split(";")[0];

  const check = await fetch(`${base}/__update`, { headers: { cookie } });
  assert.equal(check.status, 200);
  const checkBody = await check.json();
  assert.equal(checkBody.ok, true);
  assert.equal(checkBody.updateAvailable, true);
  assert.equal(checkBody.asset.sha256, release.sha256);

  const noHeader = await fetch(`${base}/__update/download`, { method: "POST", headers: { cookie } });
  assert.equal(noHeader.status, 403);

  const badOrigin = await fetch(`${base}/__update/download`, {
    method: "POST",
    headers: { cookie, "x-sure-term": "1", origin: "http://evil.example:9999" },
  });
  assert.equal(badOrigin.status, 403);

  const download = await fetch(`${base}/__update/download`, {
    method: "POST",
    headers: {
      cookie,
      "x-sure-term": "1",
      origin: `http://127.0.0.1:${server.uiPort}`,
    },
  });
  assert.equal(download.status, 200);
  const downloadBody = await download.json();
  assert.equal(downloadBody.ok, true, downloadBody.error);
  assert.equal(existsSync(downloadBody.path), true);

  const apply = await fetch(`${base}/__update/apply`, {
    method: "POST",
    headers: { cookie, "x-sure-term": "1" },
  });
  assert.equal(apply.status, 500);
  const applyBody = await apply.json();
  assert.equal(applyBody.ok, false);
  assert.equal(applyBody.code, "E_UPDATE_SOURCE_CHECKOUT");
});
