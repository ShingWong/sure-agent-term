// SPDX-License-Identifier: MIT
// M0 core skeleton tests: the ABI handshake and the import policy. The full
// A1 suite arrives with M1.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertOnlyAbortImport, scanImports } from "../scripts/check-imports.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const wasmBytes = readFileSync(join(root, "dist", "core.wasm"));

async function instantiate() {
  const result = await WebAssembly.instantiate(wasmBytes, {
    env: {
      abort() {
        throw new Error("wasm abort");
      },
    },
  });
  return result.instance;
}

test("sure_* ABI reports version, accepts init and stays idle", async () => {
  const instance = await instantiate();
  assert.equal(instance.exports.sure_abi_version(), 1);
  assert.equal(instance.exports.sure_init(0, 0), 0);
  assert.equal(instance.exports.sure_effects(), 0);
  assert.equal(instance.exports.sure_effects_len(), 0);
  assert.equal(instance.exports.sure_feed(0, 0, 0, 0), 0);
});

test("sure_init rejects an out-of-bounds range", async () => {
  const instance = await instantiate();
  assert.equal(instance.exports.sure_init(-1, 0), -1);
  assert.equal(instance.exports.sure_feed(0, 0, -1, 1), -1);
});

test("import scan permits only env.abort", () => {
  const imports = scanImports(wasmBytes);
  assert.doesNotThrow(() => assertOnlyAbortImport(imports));
  for (const entry of imports) {
    assert.equal(entry.module, "env");
    assert.equal(entry.field, "abort");
  }
});
