// SPDX-License-Identifier: MIT
// Cold-start gate for the real packaged CLI. Build dist/sure-agent-term with
// `sure-pack` (same config as `npm run package`), run it five times with
// flag-only UI arguments, and require the first HTTP 200 body to be larger
// than 1 KiB with a median at or below 350 ms. The budget is never adjusted
// silently.
//
//   node scripts/bench-cold.mjs [--binary <path>]
//
// Requires `npm run build` first (core.wasm + CLI dist + ui/dist).

import { existsSync, readFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { assertColdStart } from "@shing.wong/sure-wasm-helper/bench-cold";
import { runSurePackCli } from "@shing.wong/sure-wasm-helper/packager";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "..");
const CONFIG = join(ROOT, "sure-pack.json");
const config = JSON.parse(readFileSync(CONFIG, "utf8"));
const uiIndex = resolve(ROOT, config.uiDir, "index.html");
if (!existsSync(uiIndex)) {
  console.error(
    `E_BENCH_FAILED: ${uiIndex} is missing; run npm run build:ui (or npm run build) first`,
  );
  process.exit(1);
}

const flag = process.argv.indexOf("--binary");
if (flag > -1 && (process.argv[flag + 1] === undefined || process.argv[flag + 1].startsWith("-"))) {
  console.error("E_BENCH_FAILED: --binary needs a path");
  process.exit(1);
}
const defaultName = process.platform === "win32" ? `${config.out}.exe` : config.out;
const binary = flag > -1 ? resolve(process.argv[flag + 1]) : resolve(ROOT, defaultName);

// The helper resolves config-relative inputs against the working directory.
process.chdir(ROOT);

await mkdir(dirname(binary), { recursive: true });
const cache = join(ROOT, "dist", "bench-cache");
await rm(cache, { recursive: true, force: true });

if (flag === -1) {
  const code = await runSurePackCli(["--config", CONFIG, "--out", binary]);
  if (code !== 0) {
    console.error(`E_BENCH_FAILED: sure-pack exited ${code}`);
    process.exit(1);
  }
}

try {
  const measurement = await assertColdStart({
    binary,
    args: ["--no-open", "--port", "0", "--relay-port", "0"],
    runs: 5,
    budgetMs: 350,
    timeoutMs: 30000,
    httpPath: "/",
    minBodyBytes: 1024,
    env: { XDG_CACHE_HOME: cache },
  });
  for (const run of measurement.runs) {
    if (run.bodyBytes <= 1024) {
      throw new Error(
        `E_BENCH_FAILED: body was ${run.bodyBytes} bytes, expected more than 1024`,
      );
    }
  }
  console.log(
    `bench:cold: ${measurement.runs.length} runs · median ${measurement.median.toFixed(1)} ms · budget ${measurement.budgetMs} ms · PASS`,
  );
} catch (error) {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  console.error(`${code ? `${code}: ` : ""}${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
