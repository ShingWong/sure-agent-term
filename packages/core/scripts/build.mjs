// SPDX-License-Identifier: MIT
// Build the raw-binding AssemblyScript core and audit its imports.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertOnlyAbortImport, scanImports } from "./check-imports.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");
const root = resolve(pkg, "..", "..");
const require = createRequire(import.meta.url);

function resolveAsc() {
  const candidates = ["assemblyscript/bin/asc.js", "assemblyscript/asc"];
  for (const candidate of candidates) {
    try {
      return require.resolve(candidate);
    } catch {
      // Try the next spelling, then the known hoisted locations.
    }
  }
  const paths = [
    join(root, "node_modules", "assemblyscript", "bin", "asc.js"),
    join(pkg, "node_modules", "assemblyscript", "bin", "asc.js"),
  ];
  for (const path of paths) if (existsSync(path)) return path;
  throw new Error("E_IMPORT_FORBIDDEN: assemblyscript is not installed; run npm install");
}

const asc = resolveAsc();
execFileSync(
  process.execPath,
  [asc, "src/index.ts", "--config", "asconfig.json", "--target", "release"],
  { cwd: pkg, stdio: "inherit" },
);

const wasmPath = join(pkg, "dist", "core.wasm");
const bytes = readFileSync(wasmPath);
const imports = assertOnlyAbortImport(scanImports(bytes));
const names = imports.map((entry) => `${entry.module}.${entry.field}`);
console.log(
  `core.wasm: ${statSync(wasmPath).size} bytes · imports: ${
    names.length === 0 ? "none" : names.join(", ")
  }`,
);
