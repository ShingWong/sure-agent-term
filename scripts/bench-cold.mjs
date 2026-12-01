// SPDX-License-Identifier: MIT
// Cold-start gate. Package the tiny fixture, run it five times and require a
// first response over 1 KiB with a median at or below 350 ms.

import { mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertColdStart } from "@shing.wong/sure-wasm-helper/bench-cold";
import { runSurePackCli } from "@shing.wong/sure-wasm-helper/packager";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "dist");
const binary = join(outDir, "bench-agent-term");
const cache = join(outDir, "bench-cache");

await mkdir(outDir, { recursive: true });
await rm(cache, { recursive: true, force: true });
await rm(binary, { force: true });

const code = await runSurePackCli([
  "--app",
  "sure-agent-term-bench",
  "--entry",
  join(root, "bench", "entry.mjs"),
  "--ui-dir",
  join(root, "bench", "ui"),
  "--out",
  binary,
]);
if (code !== 0) {
  throw new Error(`E_BENCH_FAILED: sure-pack exited ${code}`);
}

const measurement = await assertColdStart({
  binary,
  runs: 5,
  budgetMs: 350,
  timeoutMs: 30000,
  httpPath: "/",
  minBodyBytes: 1024,
  env: { XDG_CACHE_HOME: cache },
});

for (const run of measurement.runs) {
  if (run.bodyBytes <= 1024) {
    throw new Error(`E_BENCH_FAILED: body was ${run.bodyBytes} bytes, expected more than 1024`);
  }
}
console.log(
  `bench:cold: ${measurement.runs.length} runs · median ${measurement.median.toFixed(1)} ms · budget ${measurement.budgetMs} ms · PASS`,
);
