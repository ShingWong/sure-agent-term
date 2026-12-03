// SPDX-License-Identifier: MIT
// Merge per-platform release manifests into the single latest.json asset.
//
//   node scripts/merge-release-manifests.mjs --out dist/latest.json dist/latest-*.json
//
// Each fragment is produced by scripts/release-manifest.mjs on its own runner,
// so this only combines the asset records and keeps the highest released time.

import { readFileSync, writeFileSync } from "node:fs";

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
  if (args[index].startsWith("--")) continue;
  files.push(args[index]);
}

if (files.length === 0) {
  console.error("E_RELEASE_ARG: no manifest fragments supplied");
  process.exit(2);
}

let version = "";
let released = "";
const assets = {};
for (const file of files) {
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  if (typeof manifest.version !== "string" || manifest.version.length === 0) {
    console.error(`E_RELEASE_MANIFEST: ${file} has no version`);
    process.exit(1);
  }
  if (version === "") version = manifest.version;
  if (manifest.version !== version) {
    console.error(`E_RELEASE_MANIFEST: ${file} is ${manifest.version}, expected ${version}`);
    process.exit(1);
  }
  if (typeof manifest.released === "string" && manifest.released > released) {
    released = manifest.released;
  }
  if (manifest.assets === null || typeof manifest.assets !== "object") {
    console.error(`E_RELEASE_MANIFEST: ${file} has no assets`);
    process.exit(1);
  }
  Object.assign(assets, manifest.assets);
}

if (Object.keys(assets).length === 0) {
  console.error("E_RELEASE_MANIFEST: no assets in the supplied fragments");
  process.exit(1);
}

const merged = { version, released, assets };
writeFileSync(out, `${JSON.stringify(merged, null, 2)}\n`);
console.log(
  `release-manifest: merged ${files.length} fragment(s) · ${Object.keys(assets).join(", ")}`,
);
