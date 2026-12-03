// SPDX-License-Identifier: MIT
// Package sure-agent-term as one executable for this platform.
//
// The generic SEA packaging (esbuild bundle, embedded UI/core assets,
// content-addressed cache extraction, launcher prelude and postject injection)
// lives in `@shing.wong/sure-wasm-helper` and is invoked through `sure-pack`.
// This file fixes the product inputs from `sure-pack.json` and lets `--out`
// override the destination.
//
//     ./dist/sure-agent-term
//
// No arguments: the launcher rewrites to `serve --ui --ui-dir <cache>` and
// opens the console shell. Flag-only launches (`--no-open --port 0 ...`) are
// mapped to `serve --ui` by the CLI itself.
//
//   node scripts/package.mjs [--out <path>]
//
// Requires `npm run build` first (core.wasm + CLI dist + ui/dist). The helper
// validates each input and exits non-zero with E_PACKAGE_INPUT when one is
// missing; this wrapper adds a clear UI hint before that call.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { runSurePackCli } from "@shing.wong/sure-wasm-helper/packager";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "..");
const CONFIG = join(ROOT, "sure-pack.json");

function walkFiles(dir, visit) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(path, visit);
    else if (entry.isFile()) visit(path);
  }
}

/**
 * Embed node-pty's runtime JS and this platform's native prebuilds as SEA
 * assets. The launcher extracts them to `$SURE_TERM_UI_DIR/node-pty`, and
 * `createPtyPort` loads that copy first because a SEA cannot resolve a bare
 * `import("node-pty")` from its embedded module map.
 */
function nodePtyAssets(root) {
  const base = join(root, "node_modules", "node-pty");
  if (!existsSync(join(base, "package.json"))) return [];

  const assets = [];
  const add = (file) => {
    const relative = file.slice(base.length + 1).split(sep).join("/");
    assets.push({ name: `node-pty/${relative}`, path: file });
  };

  add(join(base, "package.json"));
  const lib = join(base, "lib");
  if (existsSync(lib)) {
    walkFiles(lib, (file) => {
      if (file.endsWith(".js") && !file.endsWith(".test.js")) add(file);
    });
  }

  for (const dir of ["build/Release", `prebuilds/${process.platform}-${process.arch}`]) {
    const full = join(base, dir);
    if (!existsSync(full)) continue;
    walkFiles(full, (file) => {
      if (/\.(pdb|lib|exp|map)$/i.test(file)) return;
      add(file);
    });
  }
  return assets;
}

const config = JSON.parse(readFileSync(CONFIG, "utf8"));
const uiIndex = resolve(ROOT, config.uiDir, "index.html");
if (!existsSync(uiIndex)) {
  console.error(
    `E_PACKAGE_INPUT: ${uiIndex} is missing; run npm run build:ui (or npm run build) first`,
  );
  process.exit(1);
}
const outFlag = process.argv.indexOf("--out");
if (outFlag > -1 && process.argv[outFlag + 1] === undefined) {
  console.error("E_CLI_USAGE: --out needs a path");
  process.exit(2);
}
const defaultName = process.platform === "win32" ? `${config.out}.exe` : config.out;
const out = outFlag > -1 ? resolve(process.argv[outFlag + 1]) : resolve(ROOT, defaultName);

// The helper resolves config-relative inputs against the working directory.
// Make `node scripts/package.mjs` behave the same from any cwd.
process.chdir(ROOT);

const assets = nodePtyAssets(ROOT);
const assetArgs = assets.flatMap((asset) => ["--asset", `${asset.name}=${asset.path}`]);
if (assets.length > 0) {
  console.log(`node-pty: ${assets.length} asset(s) for ${process.platform}-${process.arch}`);
}

const code = await runSurePackCli(["--config", CONFIG, "--out", out, ...assetArgs]);
if (code !== 0) process.exitCode = code;
