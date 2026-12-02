// SPDX-License-Identifier: MIT
// A1 suite: instantiate the raw core directly, drive every low-level export and
// prove the sure_* handshake through @shing.wong/sure-wasm-helper.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mountWasmCore } from "@shing.wong/sure-wasm-helper/wasm-loader";
import { assertOnlyAbortImport, scanImports } from "../scripts/check-imports.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const wasmPath = join(root, "dist", "core.wasm");
const wasmBytes = readFileSync(wasmPath);

function abort() {
  throw new Error("wasm abort");
}

async function instantiate() {
  const result = await WebAssembly.instantiate(wasmBytes, { env: { abort } });
  return result.instance;
}

function scratch(instance) {
  const memory = instance.exports.memory;
  const ptr = memory.buffer.byteLength;
  memory.grow(4); // 256 KiB reusable host region at the end of memory
  const capacity = 4 * 65536;
  return {
    write(value) {
      const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value);
      if (bytes.length > capacity) throw new Error(`scratch overflow: ${bytes.length}`);
      new Uint8Array(memory.buffer).set(bytes, ptr);
      return { ptr, len: bytes.length };
    },
  };
}

function read(instance, ptr, len) {
  return Buffer.from(new Uint8Array(instance.exports.memory.buffer, ptr, len));
}

function output(instance) {
  return read(instance, instance.exports.at_out_ptr(), instance.exports.at_out_len());
}

test("frame codec round-trips data, resize and group", async () => {
  const instance = await instantiate();
  const host = scratch(instance);
  const payload = host.write("hello");

  assert.equal(instance.exports.at_frame_encode_data(2, payload.ptr, payload.len), 0);
  assert.deepEqual(output(instance), Buffer.from([0x00, 0x02, ...Buffer.from("hello")]));
  assert.equal(
    instance.exports.at_frame_decode(instance.exports.at_out_ptr(), instance.exports.at_out_len()),
    0,
  );
  assert.equal(instance.exports.at_frame_pane(), 2);
  assert.equal(
    read(instance, instance.exports.at_frame_payload_ptr(), instance.exports.at_frame_payload_len()).toString(),
    "hello",
  );

  // 300 = 0x012c and 50 = 0x0032 prove the big-endian resize fields.
  assert.equal(instance.exports.at_frame_encode_resize(7, 300, 50), 0);
  assert.deepEqual(output(instance), Buffer.from([0x01, 0x07, 0x01, 0x2c, 0x00, 0x32]));
  assert.equal(
    instance.exports.at_frame_decode(instance.exports.at_out_ptr(), instance.exports.at_out_len()),
    1,
  );
  assert.equal(instance.exports.at_frame_pane(), 7);
  assert.equal(instance.exports.at_frame_cols(), 300);
  assert.equal(instance.exports.at_frame_rows(), 50);

  const group = host.write("grp");
  assert.equal(instance.exports.at_frame_encode_group(9, group.ptr, group.len), 0);
  assert.deepEqual(output(instance), Buffer.from([0x02, 0x09, ...Buffer.from("grp")]));
  assert.equal(
    instance.exports.at_frame_decode(instance.exports.at_out_ptr(), instance.exports.at_out_len()),
    2,
  );
  assert.equal(instance.exports.at_frame_pane(), 9);
});

test("frame codec rejects unknown and truncated frames", async () => {
  const instance = await instantiate();
  const host = scratch(instance);

  const unknown = host.write([0x03, 0x00]);
  assert.equal(instance.exports.at_frame_decode(unknown.ptr, unknown.len), -1);
  const shortData = host.write([0x00]);
  assert.equal(instance.exports.at_frame_decode(shortData.ptr, shortData.len), -1);
  const shortResize = host.write([0x01, 0x00, 0x00, 0x78]);
  assert.equal(instance.exports.at_frame_decode(shortResize.ptr, shortResize.len), -1);
  const longResize = host.write([0x01, 0x00, 0x00, 0x78, 0x00, 0x28, 0x00]);
  assert.equal(instance.exports.at_frame_decode(longResize.ptr, longResize.len), -1);
  assert.equal(instance.exports.at_frame_decode(0, -1), -1);
  assert.equal(instance.exports.at_frame_encode_data(256, 0, 0), -1);
  assert.equal(instance.exports.at_frame_encode_resize(0, 65536, 1), -1);
});

test("OSC 133 parses A/B/C/D with BEL and ST", async () => {
  const instance = await instantiate();
  const host = scratch(instance);

  const sequences = [
    ["\x1b]133;A\x07", 1],
    ["\x1b]133;B\x1b\\", 2],
    ["\x1b]133;C;build\x07", 3],
    ["\x1b]133;D;7\x07", 4],
    ["\x1b]133;D;-3\x1b\\", 4],
  ];
  for (const [sequence, expected] of sequences) {
    const region = host.write(sequence);
    assert.equal(instance.exports.at_osc_parse(region.ptr, region.len), expected);
  }

  const success = host.write("\x1b]133;D;7\x07");
  assert.equal(instance.exports.at_osc_parse(success.ptr, success.len), 4);
  assert.equal(instance.exports.at_osc_exit_code(), 7);
  assert.equal(
    read(instance, instance.exports.at_osc_payload_ptr(), instance.exports.at_osc_payload_len()).toString(),
    "7",
  );

  const failure = host.write("\x1b]133;D;-3\x1b\\");
  assert.equal(instance.exports.at_osc_parse(failure.ptr, failure.len), 4);
  assert.equal(instance.exports.at_osc_exit_code(), -3);

  const command = host.write("\x1b]133;B;ls -la\x07");
  assert.equal(instance.exports.at_osc_parse(command.ptr, command.len), 2);
  assert.equal(
    read(instance, instance.exports.at_osc_payload_ptr(), instance.exports.at_osc_payload_len()).toString(),
    "ls -la",
  );

  const unterminated = host.write("\x1b]133;A");
  assert.equal(instance.exports.at_osc_parse(unterminated.ptr, unterminated.len), 0);
  const notOsc = host.write("133;A\x07");
  assert.equal(instance.exports.at_osc_parse(notOsc.ptr, notOsc.len), 0);
});

test("core rejects overflow, embedded ESC and keeps buffer overflow sticky", async () => {
  const instance = await instantiate();
  const host = scratch(instance);

  const overflow = host.write("\x1b]133;D;4294967296\x07");
  assert.equal(instance.exports.at_osc_parse(overflow.ptr, overflow.len), 4);
  assert.equal(instance.exports.at_osc_exit_code(), -1);
  const negative = host.write("\x1b]133;D;-21474836480\x07");
  assert.equal(instance.exports.at_osc_parse(negative.ptr, negative.len), 4);
  assert.equal(instance.exports.at_osc_exit_code(), -1);
  const wrapped = host.write("\x1b]133;D;18446744073709551616\x07");
  assert.equal(instance.exports.at_osc_parse(wrapped.ptr, wrapped.len), 4);
  assert.equal(instance.exports.at_osc_exit_code(), -1);

  const embedded = host.write("\x1b]133;B;a\x1bb\x07");
  assert.equal(instance.exports.at_osc_parse(embedded.ptr, embedded.len), 0);

  const resize = host.write("\x01\x02\x00\x50\x00\x18");
  assert.equal(instance.exports.at_frame_decode(resize.ptr, resize.len), 1);
  assert.equal(instance.exports.at_frame_payload_ptr(), 0);

  for (let index = 0; index < 2000; index += 1) {
    const line = host.write(`line ${index}`);
    assert.equal(instance.exports.at_buf_append(line.ptr, line.len), 0);
  }
  const overflowLine = host.write("line 2000");
  assert.equal(instance.exports.at_buf_append(overflowLine.ptr, overflowLine.len), -1);
  assert.equal(instance.exports.at_buf_error(), 1);
  const small = host.write("ok");
  assert.equal(instance.exports.at_buf_append(small.ptr, small.len), -1);
  assert.equal(instance.exports.at_buf_error(), 1);
});

test("OSC 52 decodes clipboard and primary into independent buffers", async () => {
  const instance = await instantiate();
  const host = scratch(instance);

  const clip = host.write(`\x1b]52;c;${Buffer.from("hello").toString("base64")}\x07`);
  assert.equal(instance.exports.at_osc_parse(clip.ptr, clip.len), 5);
  assert.equal(
    read(instance, instance.exports.at_clipboard_ptr(), instance.exports.at_clipboard_len()).toString(),
    "hello",
  );
  assert.equal(instance.exports.at_primary_len(), 0);

  const primary = host.write(`\x1b]52;p;${Buffer.from("world").toString("base64")}\x1b\\`);
  assert.equal(instance.exports.at_osc_parse(primary.ptr, primary.len), 6);
  assert.equal(
    read(instance, instance.exports.at_primary_ptr(), instance.exports.at_primary_len()).toString(),
    "world",
  );
  // The clipboard buffer was not touched by the primary sequence.
  assert.equal(
    read(instance, instance.exports.at_clipboard_ptr(), instance.exports.at_clipboard_len()).toString(),
    "hello",
  );

  const invalid = host.write("\x1b]52;c;!!!=\x07");
  assert.equal(instance.exports.at_osc_parse(invalid.ptr, invalid.len), 0);
  assert.equal(
    read(instance, instance.exports.at_clipboard_ptr(), instance.exports.at_clipboard_len()).toString(),
    "hello",
  );

  // A valid first quartet followed by invalid bytes used to write "AAA" into
  // the live clipboard before the decoder failed.
  const partial = host.write("\x1b]52;c;QUFB!!!=\x07");
  assert.equal(instance.exports.at_osc_parse(partial.ptr, partial.len), 0);
  assert.equal(
    read(instance, instance.exports.at_clipboard_ptr(), instance.exports.at_clipboard_len()).toString(),
    "hello",
  );

  const selector = host.write(`\x1b]52;s0;${Buffer.from("x").toString("base64")}\x07`);
  assert.equal(instance.exports.at_osc_parse(selector.ptr, selector.len), 0);
});

test("bounded scrollback accepts 2000 lines and rejects the 2001st", async () => {
  const instance = await instantiate();
  const host = scratch(instance);

  for (let index = 0; index < 2000; index += 1) {
    const region = host.write(`line ${index}\n`);
    assert.equal(instance.exports.at_buf_append(region.ptr, region.len), 0);
  }
  assert.equal(instance.exports.at_buf_lines(), 2000);
  assert.equal(instance.exports.at_buf_error(), 0);
  assert.equal(
    read(instance, instance.exports.at_buf_line_ptr(0), instance.exports.at_buf_line_len(0)).toString(),
    "line 0",
  );
  assert.equal(
    read(instance, instance.exports.at_buf_line_ptr(1999), instance.exports.at_buf_line_len(1999)).toString(),
    "line 1999",
  );

  const overflow = host.write("line 2000\n");
  assert.equal(instance.exports.at_buf_append(overflow.ptr, overflow.len), -1);
  assert.equal(instance.exports.at_buf_error(), 1); // E_BUFFER_LIMIT
  assert.equal(instance.exports.at_buf_lines(), 2000);

  instance.exports.at_buf_clear();
  assert.equal(instance.exports.at_buf_lines(), 0);
  assert.equal(instance.exports.at_buf_error(), 0);
  const after = host.write("after\n");
  assert.equal(instance.exports.at_buf_append(after.ptr, after.len), 0);
  assert.equal(instance.exports.at_buf_lines(), 1);
  assert.equal(
    read(instance, instance.exports.at_buf_line_ptr(0), instance.exports.at_buf_line_len(0)).toString(),
    "after",
  );
});

test("scriptlet FSM follows the documented transitions", async () => {
  const instance = await instantiate();
  const step = (event) => instance.exports.at_fsm_step(event);

  assert.equal(instance.exports.at_fsm_state(), 0);
  assert.equal(step(1), 1); // idle + start -> semi-auto
  assert.equal(step(4), 3); // command-done -> awaiting-approval
  assert.equal(step(2), 2); // approve -> auto
  assert.equal(step(4), 2); // auto + command-done -> auto
  assert.equal(step(5), 1); // auto + exit-nonzero -> semi-auto

  assert.equal(step(4), 3);
  assert.equal(step(3), 1); // deny -> semi-auto
  assert.equal(step(6), 0); // reset -> idle
  assert.equal(step(99), -1); // unknown event, unchanged
  assert.equal(instance.exports.at_fsm_state(), 0);
});

test("sure_* ABI reports version, accepts init and stays idle", async () => {
  const instance = await instantiate();
  const host = scratch(instance);

  assert.equal(instance.exports.sure_abi_version(), 1);
  const config = host.write("{}");
  assert.equal(instance.exports.sure_init(config.ptr, config.len), 0);
  assert.equal(instance.exports.sure_effects(), 0);
  assert.equal(instance.exports.sure_effects_len(), 0);

  const kind = host.write("frame");
  const data = host.write("{}");
  assert.equal(instance.exports.sure_feed(kind.ptr, kind.len, data.ptr, data.len), 0);
  assert.equal(instance.exports.sure_feed(0, 0, 0, 0), 0);

  assert.equal(instance.exports.sure_init(-1, 0), -1);
  assert.equal(instance.exports.sure_feed(0, 0, -1, 1), -1);
});

test("import scan permits only env.abort", () => {
  const imports = scanImports(wasmBytes);
  assert.deepEqual(imports, [{ module: "env", field: "abort", kind: 0 }]);
  assert.doesNotThrow(() => assertOnlyAbortImport(imports));
  assert.throws(
    () => assertOnlyAbortImport([{ module: "env", field: "trace", kind: 0 }]),
    /E_IMPORT_FORBIDDEN/,
  );
});

test("mountWasmCore completes the ABI handshake with idle effects", async () => {
  const effects = [];
  const handle = await mountWasmCore({
    wasmBytes,
    instantiate: async (module, imports) =>
      WebAssembly.instantiate(module, { ...imports, env: { abort } }),
    config: {},
    onEffect(effect) {
      effects.push(effect);
      return {};
    },
  });

  assert.equal(handle.abiVersion, 1);
  assert.equal(handle.instance.exports.sure_abi_version(), 1);
  assert.equal(await handle.drive(), 0);
  assert.deepEqual(effects, []);
  assert.equal(handle.feed("unknown", {}), 0);
  handle.close();
  assert.throws(() => handle.feed("unknown", {}), (error) => error.code === "E_WASM_CLOSED");
});
