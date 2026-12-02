// SPDX-License-Identifier: MIT
// SureAgentAddon registers OSC handlers and forwards typed events. A fake
// terminal parser keeps this a browser-free unit test.

import { test } from "node:test";
import assert from "node:assert/strict";

import { SureAgentAddon } from "../src/sure-agent-addon.ts";

function fakeTerminal() {
  const handlers = new Map();
  const csi = new Map();
  return {
    terminal: {
      parser: {
        registerOscHandler(ident, callback) {
          handlers.set(ident, callback);
          return {
            dispose() {
              handlers.delete(ident);
            },
          };
        },
        registerCsiHandler(id, callback) {
          const key = `${id.prefix ?? ""}${id.final}`;
          csi.set(key, callback);
          return {
            dispose() {
              csi.delete(key);
            },
          };
        },
      },
    },
    fire(ident, data) {
      const handler = handlers.get(ident);
      assert.equal(typeof handler, "function", `no OSC ${ident} handler`);
      return handler(data);
    },
    fireCsi(prefix, final, params) {
      const handler = csi.get(`${prefix}${final}`);
      assert.equal(typeof handler, "function", `no CSI ${prefix}${final} handler`);
      return handler(params);
    },
    handlers,
    csi,
  };
}

test("forwards OSC 133 command boundaries and exit codes", () => {
  const fake = fakeTerminal();
  const events = [];
  const addon = new SureAgentAddon({ onOsc: (event) => events.push(event) });
  addon.activate(fake.terminal);
  assert.equal(fake.handlers.size, 2);

  assert.equal(fake.fire(133, "A"), true);
  assert.equal(fake.fire(133, "C;ls"), true);
  assert.equal(fake.fire(133, "D;0"), true);
  assert.deepEqual(events, [
    { kind: "133:A", payload: "" },
    { kind: "133:C", payload: "ls" },
    { kind: "133:D", payload: "0", exitCode: 0 },
  ]);

  addon.dispose();
  assert.equal(addon.active, false);
  assert.equal(fake.handlers.size, 0);
});

test("forwards OSC 52 clipboard and primary selectors and rejects others", () => {
  const fake = fakeTerminal();
  const events = [];
  const addon = new SureAgentAddon({ onOsc: (event) => events.push(event) });
  addon.activate(fake.terminal);

  assert.equal(fake.fire(52, "c;YWJj"), true);
  assert.equal(fake.fire(52, "p;ZGVm"), true);
  assert.equal(fake.fire(52, "x;Z2hp"), false);
  assert.deepEqual(events, [
    { kind: "52:c", payload: "YWJj" },
    { kind: "52:p", payload: "ZGVm" },
  ]);

  assert.equal(fake.fire(133, "Z"), false);
  addon.dispose();
});

test("OSC 52 queries and combined selectors are handled safely", () => {
  const fake = fakeTerminal();
  const events = [];
  const addon = new SureAgentAddon({ onOsc: (event) => events.push(event) });
  addon.activate(fake.terminal);

  assert.equal(fake.fire(52, "c;?"), false);
  assert.equal(fake.fire(52, "s0;YWJj"), false);
  assert.equal(fake.fire(52, "cp;YWJj"), true);
  assert.deepEqual(events, [
    { kind: "52:c", payload: "YWJj" },
    { kind: "52:p", payload: "YWJj" },
  ]);
  assert.equal(fake.fire(52, ";YWJj"), true);
  assert.deepEqual(events.at(-1), { kind: "52:c", payload: "YWJj" });

  addon.dispose();
});

test("reports mouse-tracking mode changes without consuming them", () => {
  const fake = fakeTerminal();
  const events = [];
  const addon = new SureAgentAddon({ onMouseMode: (active) => events.push(active) });
  addon.activate(fake.terminal);
  assert.equal(fake.csi.size, 2);

  // Encoding-only modes do not toggle selection ownership.
  assert.equal(fake.fireCsi("?", "h", [1006]), false);
  assert.deepEqual(events, []);

  assert.equal(fake.fireCsi("?", "h", [1000]), false);
  assert.deepEqual(events, [true]);
  // A second tracking mode keeps the pane active.
  assert.equal(fake.fireCsi("?", "h", [1002]), false);
  assert.deepEqual(events, [true]);

  assert.equal(fake.fireCsi("?", "l", [1000]), false);
  assert.deepEqual(events, [true]);
  assert.equal(fake.fireCsi("?", "l", [1002]), false);
  assert.deepEqual(events, [true, false]);
  addon.resetMouseMode();
  assert.deepEqual(events, [true, false]);

  addon.dispose();
  assert.equal(fake.csi.size, 0);
});

test("a callback that throws does not break terminal parsing", () => {
  const fake = fakeTerminal();
  const addon = new SureAgentAddon({
    onOsc: () => {
      throw new Error("shell callback failed");
    },
  });
  addon.activate(fake.terminal);
  assert.equal(fake.fire(133, "B"), true);
  addon.dispose();
});
