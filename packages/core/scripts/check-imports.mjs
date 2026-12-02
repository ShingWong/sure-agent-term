// SPDX-License-Identifier: MIT
// Parse a WebAssembly binary import section and report every import. Used by
// the build and by the A1 suite; no dependencies and no network.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

function fail(message) {
  throw new Error(`E_IMPORT_FORBIDDEN: ${message}`);
}

function readU32(bytes, state, label) {
  let result = 0;
  let shift = 0;
  for (;;) {
    if (state.pos >= bytes.length) fail(`truncated ${label}`);
    const byte = bytes[state.pos++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
    if (shift >= 35) fail(`overlong ${label}`);
  }
  return result >>> 0;
}

function readBytes(bytes, state, length) {
  if (state.pos + length > bytes.length) fail("truncated string");
  const value = bytes.subarray(state.pos, state.pos + length);
  state.pos += length;
  return value;
}

function readName(bytes, state) {
  const length = readU32(bytes, state, "name length");
  return new TextDecoder("utf-8", { fatal: true }).decode(readBytes(bytes, state, length));
}

function skipLimits(bytes, state) {
  const flags = readU32(bytes, state, "limits flags");
  readU32(bytes, state, "limits min");
  if (flags & 1) readU32(bytes, state, "limits max");
}

function skipImportDesc(bytes, state, kind) {
  switch (kind) {
    case 0: // function
      readU32(bytes, state, "type index");
      break;
    case 1: // table
      state.pos += 1; // reftype
      skipLimits(bytes, state);
      break;
    case 2: // memory
      skipLimits(bytes, state);
      break;
    case 3: // global
      state.pos += 2; // valtype + mutability
      break;
    case 4: // tag
      state.pos += 1; // attribute
      readU32(bytes, state, "tag type index");
      break;
    default:
      fail(`unknown import kind ${kind}`);
  }
}

/** @returns {Array<{ module: string, field: string, kind: number }>} */
export function scanImports(bytes) {
  if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
  if (
    bytes.length < 8 ||
    bytes[0] !== 0x00 ||
    bytes[1] !== 0x61 ||
    bytes[2] !== 0x73 ||
    bytes[3] !== 0x6d ||
    bytes[4] !== 0x01 ||
    bytes[5] !== 0x00 ||
    bytes[6] !== 0x00 ||
    bytes[7] !== 0x00
  ) {
    fail("not a WebAssembly 1.0 module");
  }
  const state = { pos: 8 };
  const imports = [];
  while (state.pos < bytes.length) {
    if (state.pos >= bytes.length) fail("truncated section id");
    const id = bytes[state.pos++];
    const size = readU32(bytes, state, "section size");
    const end = state.pos + size;
    if (end > bytes.length) fail("truncated section");
    if (id === 2) {
      const count = readU32(bytes, state, "import count");
      for (let index = 0; index < count; index += 1) {
        const module = readName(bytes, state);
        const field = readName(bytes, state);
        if (state.pos >= end) fail("truncated import descriptor");
        const kind = bytes[state.pos++];
        skipImportDesc(bytes, state, kind);
        imports.push({ module, field, kind });
      }
      if (state.pos !== end) fail("import section length mismatch");
    }
    state.pos = end;
  }
  return imports;
}

export function assertOnlyAbortImport(imports) {
  for (const entry of imports) {
    if (entry.kind !== 0 || entry.module !== "env" || entry.field !== "abort") {
      fail(`forbidden import '${entry.module}.${entry.field}' (kind ${entry.kind})`);
    }
  }
  return imports;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  const file = resolve(process.argv[2] ?? "dist/core.wasm");
  try {
    const imports = assertOnlyAbortImport(scanImports(readFileSync(file)));
    const names = imports.map((entry) => `${entry.module}.${entry.field}`);
    console.log(
      names.length === 0
        ? `imports: none (${file})`
        : `imports: ${names.join(", ")} (${file})`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
