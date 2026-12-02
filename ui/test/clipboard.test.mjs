// SPDX-License-Identifier: MIT
// Pure clipboard routing tests for M3b-1. No DOM or Clipboard API is required.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ClipboardState,
  clipboardReadStrategy,
  clipboardWriteStrategy,
  consoleKeyAction,
  decodeOsc52Payload,
  isMultiline,
  middlePasteText,
  needsPasteConfirmation,
  oscTarget,
  pasteSummary,
  sanitisePaste,
} from "../src/clipboard.ts";

test("PRIMARY and CLIPBOARD stay independent until PuTTY mode is enabled", () => {
  const state = new ClipboardState();
  state.write("primary", "primary value");
  state.write("clipboard", "clipboard value");
  assert.equal(state.primary, "primary value");
  assert.equal(state.clipboard, "clipboard value");

  state.select("selected text");
  assert.equal(state.primary, "selected text");
  assert.equal(state.clipboard, "clipboard value");

  state.setSyncPrimaryToClipboard(true);
  state.select("mirrored text");
  assert.equal(state.primary, "mirrored text");
  assert.equal(state.clipboard, "mirrored text");
});

test("middle-click prefers the native PRIMARY payload and falls back to shell state", () => {
  assert.equal(middlePasteText("native selection", "shell primary"), "native selection");
  assert.equal(middlePasteText("", "shell primary"), "shell primary");
});

test("OSC 52 selectors route to the matching buffer", () => {
  assert.equal(oscTarget("52:p"), "primary");
  assert.equal(oscTarget("52:c"), "clipboard");

  const state = new ClipboardState();
  assert.equal(state.writeOsc("52:c", "clip"), "clipboard");
  assert.equal(state.writeOsc("52:p", "prime"), "primary");
  assert.equal(state.clipboard, "clip");
  assert.equal(state.primary, "prime");
});

test("OSC 52 base64 decodes UTF-8 and malformed input keeps the old value", () => {
  assert.equal(decodeOsc52Payload(Buffer.from("héllo").toString("base64")), "héllo");
  assert.equal(decodeOsc52Payload(""), "");
  assert.equal(decodeOsc52Payload("not base64!"), null);
  assert.equal(decodeOsc52Payload(Buffer.from([0xff, 0xfe]).toString("base64")), null);
});

test("multi-line paste requires confirmation unless remembered", () => {
  assert.equal(isMultiline("one line"), false);
  assert.equal(isMultiline("one\r\ntwo"), true);
  assert.equal(isMultiline("trailing\n"), true);
  assert.equal(needsPasteConfirmation("one\ntwo", false), true);
  assert.equal(needsPasteConfirmation("one\ntwo", true), false);
  assert.equal(needsPasteConfirmation("one line", false), false);
  assert.equal(sanitisePaste("a\u0000b"), "ab");
  assert.equal(pasteSummary("a\nb"), "2 lines, 3 characters");
});

test("the key contract maps smart copy, explicit copy and paste bindings", () => {
  const key = (value, extra = {}) => ({
    key: value,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...extra,
  });
  assert.equal(consoleKeyAction(key("c", { ctrlKey: true })), "copy-smart");
  assert.equal(consoleKeyAction(key("C", { ctrlKey: true, shiftKey: true })), "copy-selection");
  assert.equal(consoleKeyAction(key("v", { ctrlKey: true, shiftKey: true })), "paste-clipboard");
  assert.equal(consoleKeyAction(key("Insert", { shiftKey: true })), "paste-clipboard");
  assert.equal(consoleKeyAction(key("a", { ctrlKey: true, shiftKey: true })), "copy-whole");
  assert.equal(consoleKeyAction(key("l", { ctrlKey: true, shiftKey: true })), "clear");
  assert.equal(consoleKeyAction(key("e", { ctrlKey: true, shiftKey: true })), "export");
  assert.equal(consoleKeyAction(key("p", { ctrlKey: true, shiftKey: true })), "print-screen");
  assert.equal(consoleKeyAction(key("p", { ctrlKey: true, altKey: true })), "print-buffer");
  assert.equal(consoleKeyAction(key("c")), null);
  assert.equal(
    consoleKeyAction(key("c", { ctrlKey: false, metaKey: true })),
    "copy-selection",
  );
  assert.equal(
    consoleKeyAction(key("r", { ctrlKey: true, shiftKey: true })),
    "open-approvals",
  );
  assert.equal(consoleKeyAction(key("c", { ctrlKey: true, altKey: true })), null);
});

test("clipboard strategy falls back to a textarea on LAN HTTP", () => {
  assert.equal(clipboardReadStrategy({ navigator: { clipboard: { readText() {} } } }), "clipboard");
  assert.equal(clipboardReadStrategy({ navigator: {} }), "textarea");
  assert.equal(clipboardReadStrategy(null), "textarea");
  assert.equal(clipboardWriteStrategy({ navigator: { clipboard: { writeText() {} } } }), "clipboard");
  assert.equal(clipboardWriteStrategy({ navigator: { clipboard: {} } }), "legacy");
});
