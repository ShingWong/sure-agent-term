// SPDX-License-Identifier: MIT
// Generate the GitHub release manifest consumed by the self-updater.
//
//   node scripts/release-manifest.mjs \
//     --binary dist/sure-agent-term-linux-x64 \
//     --out dist/latest.json \
//     --tag v0.3.10
//
// The asset URL is tag-specific so a cached manifest can never point at a
// different release's bytes. `build` is read from the packaged binary's own
// `--version` line, which is the same content stamp the launcher computes at
// startup; `--build` overrides it for a cross-built artifact that cannot run
// on this host.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "..");
const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));

function flag(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  if (at === -1) return fallback;
  const value = process.argv[at + 1];
  if (value === undefined || value.startsWith("--")) {
    console.error(`E_RELEASE_ARG: --${name} needs a value`);
    process.exit(2);
  }
  return value;
}

const binary = resolve(flag("binary", ""));
if (binary === ROOT) {
  console.error("E_RELEASE_ARG: --binary is required");
  process.exit(2);
}

const version = flag("version", pkg.version);
const tag = flag("tag", `v${version}`);
const repo = flag("repo", "ShingWong/sure-agent-term");
const platform = flag("platform", process.platform);
const arch = flag("arch", process.arch);
const out = resolve(flag("out", "dist/latest.json"));
const released = flag("released", new Date().toISOString());
const assetName = flag("asset-name", `${pkg.name}-${platform}-${arch}`);

let build = flag("build", "");
if (build === "") {
  const line = execFileSync(binary, ["--version"], { encoding: "utf8" }).trim();
  const match = /\(build ([0-9a-f]+)\)/i.exec(line);
  if (match === null) {
    console.error(`E_RELEASE_BUILD: '${binary} --version' did not report a build stamp: ${line}`);
    process.exit(1);
  }
  build = match[1];
}

const bytes = readFileSync(binary);
const sha256 = createHash("sha256").update(bytes).digest("hex");
const url = flag(
  "url",
  `https://github.com/${repo}/releases/download/${tag}/${assetName}`,
);

const manifest = {
  version,
  released,
  assets: {
    [`${platform}-${arch}`]: {
      build,
      url,
      sha256,
      size: statSync(binary).size,
      builtAt: released,
    },
  },
};

writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(
  `release-manifest: ${basename(out)} · ${version} · ${platform}-${arch} · ` +
    `build ${build} · ${manifest.assets[`${platform}-${arch}`].size} B · ${sha256.slice(0, 12)}…`,
);
