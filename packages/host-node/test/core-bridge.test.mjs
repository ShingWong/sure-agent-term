// SPDX-License-Identifier: MIT
// CoreBridge behaviour: wasm mount handshake, frame codec, bounded scrollback,
// OSC 133/52 forwarding, host-owned memory growth and the closed path.

import { test } from "node:test";
import assert from "node:assert/strict";

import { CoreBridge } from "../dist/index.js";

function code(expected) {
  return (error) => error.code === expected;
}

test("mounts the core, reports ABI v1 and refuses work after close", async () => {
  const bridge = await CoreBridge.open();
  assert.equal(bridge.abiVersion, 1);
  assert.equal(bridge.closed, false);
  assert.equal(bridge.encodeData(0, Buffer.from("x")).length, 3);
  bridge.close();
  assert.equal(bridge.closed, true);
  assert.throws(() => bridge.encodeData(0, Buffer.from("x")), code("E_CORE_CLOSED"));
  assert.throws(() => bridge.bufferLines(), code("E_CORE_CLOSED"));
});

test("data, resize and group frames round-trip through the core", async () => {
  const bridge = await CoreBridge.open();
  try {
    const data = bridge.encodeData(2, Buffer.from("hello"));
    assert.deepEqual(data, Buffer.from([0x00, 0x02, ...Buffer.from("hello")]));
    const decoded = bridge.decodeFrame(data);
    assert.equal(decoded.kind, "data");
    assert.equal(decoded.pane, 2);
    assert.equal(decoded.payload.toString(), "hello");
    assert.equal(decoded.cols, undefined);

    const resize = bridge.encodeResize(7, 300, 50);
    assert.deepEqual(resize, Buffer.from([0x01, 0x07, 0x01, 0x2c, 0x00, 0x32]));
    const sized = bridge.decodeFrame(resize);
    assert.equal(sized.kind, "resize");
    assert.equal(sized.pane, 7);
    assert.equal(sized.cols, 300);
    assert.equal(sized.rows, 50);
    assert.equal(sized.payload.length, 0);

    const group = bridge.encodeGroup(9, Buffer.from("grp"));
    assert.deepEqual(group, Buffer.from([0x02, 0x09, ...Buffer.from("grp")]));
    const grouped = bridge.decodeFrame(group);
    assert.equal(grouped.kind, "group");
    assert.equal(grouped.pane, 9);
    assert.equal(grouped.payload.toString(), "grp");

    assert.throws(() => bridge.decodeFrame(Buffer.from([0x03, 0x00])), code("E_FRAME_INVALID"));
    assert.throws(() => bridge.encodeData(256, Buffer.alloc(0)), code("E_FRAME_INVALID"));
  } finally {
    bridge.close();
  }
});

test("rejects coercible ids and oversized frames before growing memory", async () => {
  const bridge = await CoreBridge.open();
  try {
    assert.throws(() => bridge.encodeData(Number.NaN, Buffer.from("x")), code("E_FRAME_INVALID"));
    assert.throws(() => bridge.encodeData(2 ** 32 + 1, Buffer.from("x")), code("E_FRAME_INVALID"));
    assert.throws(() => bridge.encodeResize(1, 70000, 1), code("E_FRAME_INVALID"));
    assert.throws(
      () => bridge.encodeData(1, Buffer.alloc((1 << 20) - 1)),
      code("E_FRAME_INVALID"),
    );
    assert.throws(
      () => bridge.appendLine(Buffer.alloc((1 << 20) + 1)),
      code("E_BUFFER_LIMIT"),
    );
  } finally {
    bridge.close();
  }
});

test("decode copies the payload before the next call overwrites memory", async () => {
  const bridge = await CoreBridge.open();
  try {
    const frame = bridge.encodeData(1, Buffer.from("first"));
    const decoded = bridge.decodeFrame(frame);
    bridge.encodeData(2, Buffer.from("second"));
    assert.equal(decoded.payload.toString(), "first");
  } finally {
    bridge.close();
  }
});

test("large host input grows memory and still round-trips", async () => {
  const bridge = await CoreBridge.open();
  try {
    const payload = Buffer.alloc(256 * 1024, 0x61);
    payload[payload.length - 1] = 0x62;
    const frame = bridge.encodeData(3, payload);
    const decoded = bridge.decodeFrame(frame);
    assert.equal(decoded.payload.length, payload.length);
    assert.equal(decoded.payload[0], 0x61);
    assert.equal(decoded.payload[payload.length - 1], 0x62);
    bridge.appendLine(Buffer.from("after growth"));
    assert.equal(bridge.bufferLines()[0].toString(), "after growth");
  } finally {
    bridge.close();
  }
});

test("scrollback accepts 2000 lines and surfaces E_BUFFER_LIMIT", async () => {
  const bridge = await CoreBridge.open();
  try {
    for (let index = 0; index < 2000; index += 1) {
      bridge.appendLine(Buffer.from(`line ${index}\n`));
    }
    assert.equal(bridge.bufferLines().length, 2000);
    assert.equal(bridge.bufferError(), 0);
    assert.equal(bridge.bufferLines()[0].toString(), "line 0");
    assert.equal(bridge.bufferLines()[1999].toString(), "line 1999");

    assert.throws(() => bridge.appendLine(Buffer.from("overflow\n")), (error) => {
      return (
        error.code === "E_BUFFER_LIMIT" &&
        error.status === 507 &&
        error.details?.limit === 2000
      );
    });
    assert.equal(bridge.bufferError(), 1);
    assert.equal(bridge.bufferLines().length, 2000);

    bridge.clearBuffer();
    assert.equal(bridge.bufferLines().length, 0);
    assert.equal(bridge.bufferError(), 0);
    bridge.appendLine(Buffer.from("after\n"));
    assert.equal(bridge.bufferLines()[0].toString(), "after");
  } finally {
    bridge.close();
  }
});

test("OSC 133 markers and payloads are forwarded", async () => {
  const bridge = await CoreBridge.open();
  try {
    assert.deepEqual(bridge.parseOsc(Buffer.from("\x1b]133;A\x07")), {
      kind: "133:A",
      payload: Buffer.alloc(0),
    });
    assert.equal(bridge.parseOsc(Buffer.from("\x1b]133;B\x1b\\"))?.kind, "133:B");
    const command = bridge.parseOsc(Buffer.from("\x1b]133;C;build\x07"));
    assert.equal(command?.kind, "133:C");
    assert.equal(command?.payload?.toString(), "build");

    const done = bridge.parseOsc(Buffer.from("\x1b]133;D;7\x07"));
    assert.equal(done?.kind, "133:D");
    assert.equal(done?.exitCode, 7);
    assert.equal(done?.payload?.toString(), "7");

    assert.equal(bridge.parseOsc(Buffer.from("\x1b]133;D;-3\x1b\\"))?.exitCode, -3);
    assert.equal(bridge.parseOsc(Buffer.from("\x1b]133;A")), null);
    assert.equal(bridge.parseOsc(Buffer.from("133;A\x07")), null);
  } finally {
    bridge.close();
  }
});

test("OSC 52 decodes clipboard and primary without crossing selectors", async () => {
  const bridge = await CoreBridge.open();
  try {
    const clip = bridge.parseOsc(
      Buffer.from(`\x1b]52;c;${Buffer.from("hello").toString("base64")}\x07`),
    );
    assert.equal(clip?.kind, "52:c");
    assert.equal(clip?.payload?.toString(), "hello");

    const primary = bridge.parseOsc(
      Buffer.from(`\x1b]52;p;${Buffer.from("world").toString("base64")}\x1b\\`),
    );
    assert.equal(primary?.kind, "52:p");
    assert.equal(primary?.payload?.toString(), "world");

    const invalid = bridge.parseOsc(Buffer.from("\x1b]52;c;!!!=\x07"));
    assert.equal(invalid, null);
    assert.equal(
      bridge.parseOsc(Buffer.from(`\x1b]52;c;${Buffer.from("next").toString("base64")}\x07`))
        ?.payload?.toString(),
      "next",
    );
    assert.equal(
      bridge.parseOsc(Buffer.from(`\x1b]52;s0;${Buffer.from("x").toString("base64")}\x07`)),
      null,
    );
  } finally {
    bridge.close();
  }
});
