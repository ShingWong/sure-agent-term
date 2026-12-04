// SPDX-License-Identifier: MIT
// Merge per-platform release manifest fragments via the shared helper.
//
//   node scripts/merge-release-manifests.mjs --out dist/latest.json dist/latest-*.json

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { mergeReleaseManifests } from "@shing.wong/sure-wasm-helper/manifest";

const args = process.argv.slice(2);
let out = "dist/latest.json";
const files = [];
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--out") {
    out = args[index + 1];
    if (out === undefined) {
      console.error("E_RELEASE_ARG: --out needs a path");
      process.exit(2);
    }
    index += 1;
    continue;
  }
  if (args[index] === "--allow-loopback") continue;
  if (args[index].startsWith("--")) continue;
  files.push(args[index]);
}

if (files.length === 0) {
  console.error("E_RELEASE_ARG: no manifest fragments supplied");
  process.exit(2);
}

try {
  const fragments = files.map((file) => JSON.parse(readFileSync(file, "utf8")));
  const merged = mergeReleaseManifests(fragments, {
    allowLoopback: args.includes("--allow-loopback"),
  });
  const target = resolve(out);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(merged, null, 2)}\n`);
  console.log(
    `release-manifest: merged ${files.length} fragment(s) · ${Object.keys(merged.assets).join(", ")}`,
  );
} catch (error) {
  const code = error?.code ?? "E_RELEASE_MANIFEST";
  console.error(`${code}: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
