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

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runSurePackCli } from "@shing.wong/sure-wasm-helper/packager";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "..");
const CONFIG = join(ROOT, "sure-pack.json");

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

const code = await runSurePackCli(["--config", CONFIG, "--out", out]);
if (code !== 0) process.exitCode = code;
