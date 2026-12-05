// SPDX-License-Identifier: MIT
// Pure browser-protocol tests. No DOM, WebSocket or built bundle is required:
// Node 22 strips the type annotations and runs the source directly.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_EARLY_BINARY_CAP_BYTES,
  SnapshotAssembler,
  WriteSequencer,
  base64ToBytes,
  bytesToBase64,
  decodeServerFrame,
  encodeClientResize,
  encodeClientWrite,
  menuLabel,
  relayWebSocketUrl,
} from "../src/protocol.ts";

test("decodes data, resize and group frames and rejects malformed input", () => {
  const data = decodeServerFrame(new Uint8Array([0x00, 0x07, 0x68, 0x69]));
  assert.deepEqual(
    data === null ? null : { ...data, payload: Array.from(data.payload) },
    { kind: "data", pane: 7, payload: [0x68, 0x69] },
  );

  assert.deepEqual(decodeServerFrame(new Uint8Array([0x01, 0x02, 0x00, 0x50, 0x00, 0x18])), {
    kind: "resize",
    pane: 2,
    cols: 80,
    rows: 24,
  });

  const group = decodeServerFrame(new Uint8Array([0x02, 0x05, 0x61]));
  assert.deepEqual(
    group === null ? null : { ...group, payload: Array.from(group.payload) },
    { kind: "group", group: 5, payload: [0x61] },
  );

  assert.equal(decodeServerFrame(new Uint8Array()), null);
  assert.equal(decodeServerFrame(new Uint8Array([0x00])), null);
  assert.equal(decodeServerFrame(new Uint8Array([0x01, 0x02, 0x00, 0x50, 0x00])), null);
  assert.equal(decodeServerFrame(new Uint8Array([0x03, 0x00])), null);
});

test("base64 round-trips arbitrary bytes and rejects invalid input", () => {
  const bytes = new Uint8Array([0x00, 0x01, 0x7f, 0x80, 0xff, 0x2f]);
  const encoded = bytesToBase64(bytes);
  assert.equal(encoded, "AAF/gP8v");
  assert.deepEqual(Array.from(base64ToBytes(encoded)), Array.from(bytes));
  assert.equal(bytesToBase64(new Uint8Array()), "");
  assert.throws(() => base64ToBytes("not base64!"), /InvalidCharacterError|invalid/i);
});

test("write/resize envelopes carry the pane and sequence", () => {
  const write = encodeClientWrite(9, 4, new Uint8Array([0x6c, 0x73]));
  assert.deepEqual(write, { type: "write", pane: 9, seq: 4, b64: "bHM=" });
  assert.deepEqual(encodeClientResize(9, 100, 40), {
    type: "resize",
    pane: 9,
    cols: 100,
    rows: 40,
  });
});

test("the sequencer is per pane, starts at one and resyncs to expected", () => {
  const sequencer = new WriteSequencer();
  assert.equal(sequencer.next(1), 1);
  assert.equal(sequencer.next(1), 2);
  assert.equal(sequencer.next(2), 1);
  assert.equal(sequencer.last(1), 2);
  sequencer.resync(1, 9);
  assert.equal(sequencer.next(1), 9);
  assert.throws(() => sequencer.resync(1, 0), RangeError);
  sequencer.reset(1);
  assert.equal(sequencer.next(1), 1);
  sequencer.resetAll();
  assert.equal(sequencer.last(2), 0);
});

test("menu labels follow the sure-factor 0.6.3 shortcut contract", () => {
  assert.equal(menuLabel("Copy Output", "Ctrl+Shift+C"), "Copy Output (Ctrl+Shift+C)");
  assert.equal(menuLabel("Logout"), "Logout");
  assert.equal(menuLabel("Copy Output", "Ctrl+Shift+C", 3), "Copy Output (Ctrl+Shift+C) (3 new)");
  assert.equal(menuLabel("Logout", null, 0), "Logout");
});

test("the relay URL follows the window hostname without changing the port", () => {
  assert.equal(
    relayWebSocketUrl("ws://127.0.0.1:8797/", { hostname: "localhost", protocol: "http:" }),
    "ws://localhost:8797/",
  );
  assert.equal(
    relayWebSocketUrl("ws://127.0.0.1:8797/", { hostname: "127.0.0.1", protocol: "http:" }),
    "ws://127.0.0.1:8797/",
  );
  assert.equal(
    relayWebSocketUrl("ws://127.0.0.1:8797/", { hostname: "localhost", protocol: "https:" }),
    "wss://localhost:8797/",
  );
});

test("a single-port relay follows the UI location including its port", () => {
  const relayUrl = "ws://127.0.0.1:8798/";
  const uiUrl = "http://127.0.0.1:8798/";

  assert.equal(
    relayWebSocketUrl(relayUrl, { protocol: "http:", host: "127.0.0.1:8798", hostname: "127.0.0.1", port: "8798" }, uiUrl),
    "ws://127.0.0.1:8798/",
  );
  assert.equal(
    relayWebSocketUrl(relayUrl, { protocol: "http:", host: "localhost:8798", hostname: "localhost", port: "8798" }, uiUrl),
    "ws://localhost:8798/",
  );
  assert.equal(
    relayWebSocketUrl(relayUrl, { protocol: "http:", host: "[::1]:8798", hostname: "[::1]", port: "8798" }, uiUrl),
    "ws://[::1]:8798/",
  );
  // HTTPS reverse proxy on the default port: the UI port must not leak.
  assert.equal(
    relayWebSocketUrl(
      relayUrl,
      { protocol: "https:", host: "term.example.ts.net", hostname: "term.example.ts.net", port: "" },
      uiUrl,
    ),
    "wss://term.example.ts.net/",
  );
  assert.equal(
    relayWebSocketUrl(
      relayUrl,
      { protocol: "https:", host: "term.example.ts.net:8443", hostname: "term.example.ts.net", port: "8443" },
      uiUrl,
    ),
    "wss://term.example.ts.net:8443/",
  );
  assert.equal(
    relayWebSocketUrl(
      relayUrl,
      { protocol: "http:", host: "127.0.0.1:9000", hostname: "127.0.0.1", port: "9000" },
      uiUrl,
    ),
    "ws://127.0.0.1:9000/",
  );
  // No `location.host`: the hostname+empty-port fallback still drops `:8798`.
  assert.equal(
    relayWebSocketUrl(relayUrl, { protocol: "https:", hostname: "term.example.ts.net", port: "" }, uiUrl),
    "wss://term.example.ts.net/",
  );
  // A malformed uiUrl falls back to the dual-port path instead of throwing.
  assert.equal(
    relayWebSocketUrl("ws://127.0.0.1:8797/", { hostname: "localhost", protocol: "http:" }, "not-a-url"),
    "ws://localhost:8797/",
  );
});

test("a dual-port relay keeps its own port while following the hostname", () => {
  const relayUrl = "ws://127.0.0.1:8797/";
  const uiUrl = "http://127.0.0.1:8798/";

  assert.equal(
    relayWebSocketUrl(
      relayUrl,
      { protocol: "https:", host: "term.example.ts.net", hostname: "term.example.ts.net" },
      uiUrl,
    ),
    "wss://term.example.ts.net:8797/",
  );
  // Omitting `hostname` exercises the `location.host` fallback.
  assert.equal(
    relayWebSocketUrl(relayUrl, { protocol: "https:", host: "term.example.ts.net:8443" }, uiUrl),
    "wss://term.example.ts.net:8797/",
  );
});

const SNAPSHOT_START = {
  pane: 3,
  sessionId: "ses_abc",
  snapshotId: "snap_1",
  seq: 9,
  totalChunks: 2,
  totalBytes: 5,
  truncated: false,
  geometry: {
    mode: "fixed",
    cols: 80,
    rows: 24,
    fontScale: "none",
    minFontPx: 10,
    resizable: true,
  },
  activeBuffer: "normal",
};

test("SnapshotAssembler reassembles out-of-order chunks and flushes early output", () => {
  const assembler = new SnapshotAssembler();
  assert.equal(assembler.start(SNAPSHOT_START), true);
  assembler.bufferBinary(3, new Uint8Array([0x62, 0x61, 0x72]));
  assert.equal(
    assembler.pushChunk({ snapshotId: "snap_1", index: 1, b64: bytesToBase64(new Uint8Array([0x64, 0x65])) }),
    true,
  );
  assert.equal(
    assembler.pushChunk({ snapshotId: "snap_1", index: 0, b64: bytesToBase64(new Uint8Array([0x61, 0x62, 0x63])) }),
    true,
  );
  assert.equal(assembler.pendingBytes(3), 3);
  const result = assembler.finish({ snapshotId: "snap_1" });
  assert.notEqual(result, null);
  assert.equal(new TextDecoder().decode(result.snapshotBytes), "abcde");
  assert.deepEqual(
    result.pendingBinary.map((bytes) => new TextDecoder().decode(bytes)),
    ["bar"],
  );
  assert.equal(result.meta.sessionId, "ses_abc");
  assert.equal(result.meta.geometry.cols, 80);
  assert.equal(assembler.pendingBytes(3), 0);
  assert.equal(assembler.has("snap_1"), false);
});

test("an empty snapshot finishes with zero bytes", () => {
  const assembler = new SnapshotAssembler();
  assert.equal(
    assembler.start({ ...SNAPSHOT_START, snapshotId: "snap_empty", totalChunks: 0, totalBytes: 0 }),
    true,
  );
  const result = assembler.finish({ snapshotId: "snap_empty" });
  assert.notEqual(result, null);
  assert.equal(result.snapshotBytes.length, 0);
  assert.deepEqual(result.pendingBinary, []);
});

test("malformed, duplicate and orphan chunks are rejected without crashing", () => {
  const assembler = new SnapshotAssembler();
  assert.equal(
    assembler.pushChunk({ snapshotId: "missing", index: 0, b64: "YQ==" }),
    false,
  );
  assert.equal(assembler.start(SNAPSHOT_START), true);
  assert.equal(
    assembler.pushChunk({ snapshotId: "snap_1", index: 5, b64: "YQ==" }),
    false,
  );
  assert.equal(
    assembler.pushChunk({ snapshotId: "snap_1", index: 0, b64: "not base64!" }),
    false,
  );
  assert.equal(
    assembler.pushChunk({ snapshotId: "snap_1", index: 0, b64: "YQ==" }),
    true,
  );
  assert.equal(
    assembler.pushChunk({ snapshotId: "snap_1", index: 0, b64: "YQ==" }),
    false,
  );
  // Incomplete: one chunk still missing, so finish refuses and discards.
  assert.equal(assembler.finish({ snapshotId: "snap_1" }), null);
  assert.equal(assembler.finish({ snapshotId: "snap_1" }), null);
});

test("early binary buffering is bounded to the configured cap", () => {
  const assembler = new SnapshotAssembler({ maxPendingBytes: 10 });
  assembler.bufferBinary(2, new Uint8Array(6).fill(0x61));
  assembler.bufferBinary(2, new Uint8Array(6).fill(0x62));
  assert.ok(assembler.pendingBytes(2) <= 10);
  assert.ok(assembler.pendingBytes(2) <= DEFAULT_EARLY_BINARY_CAP_BYTES);
  const pending = assembler.takePending(2);
  assert.equal(pending.length, 1);
  assert.equal(pending[0][0], 0x62);
  assert.equal(assembler.pendingBytes(2), 0);
});
