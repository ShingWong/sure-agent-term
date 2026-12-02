// SPDX-License-Identifier: MIT
// SureAgentAddon registers OSC handlers and forwards typed events. A fake
// terminal parser keeps this a browser-free unit test.

import { test } from "node:test";
import assert from "node:assert/strict";

import { SureAgentAddon } from "../src/sure-agent-addon.ts";

function fakeTerminal() {
  const handlers = new Map();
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
      },
    },
    fire(ident, data) {
      const handler = handlers.get(ident);
      assert.equal(typeof handler, "function", `no OSC ${ident} handler`);
      return handler(data);
    },
    handlers,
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
