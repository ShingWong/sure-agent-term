// SPDX-License-Identifier: MIT
// WriteFence behaviour: monotonic sequences, duplicates, gaps, interleaving and
// independent panes.

import { test } from "node:test";
import assert from "node:assert/strict";

import { WriteFence } from "../dist/index.js";

function stale(expected, got) {
  return (error) =>
    error.code === "E_STALE_WRITE" &&
    error.status === 409 &&
    error.expected === expected &&
    error.got === got &&
    error.details?.expected === expected &&
    error.details?.got === got;
}

test("accepts a sequential stream and reports the last sequence", () => {
  const fence = new WriteFence();
  for (let seq = 1; seq <= 5; seq += 1) {
    assert.equal(fence.accept(0, seq), true);
    assert.equal(fence.last(0), seq);
  }
});

test("rejects a duplicate with E_STALE_WRITE status 409", () => {
  const fence = new WriteFence();
  fence.accept(0, 1);
  fence.accept(0, 2);
  fence.accept(0, 3);
  assert.throws(() => fence.accept(0, 3), stale(4, 3));
  assert.equal(fence.last(0), 3);
});

test("rejects a gap without advancing the fence", () => {
  const fence = new WriteFence();
  fence.accept(0, 1);
  assert.throws(() => fence.accept(0, 3), stale(2, 3));
  assert.equal(fence.last(0), 1);
  assert.equal(fence.accept(0, 2), true);
});

test("rejects zero, negative and non-integer sequences", () => {
  const fence = new WriteFence();
  assert.throws(() => fence.accept(0, 0), (error) => error.code === "E_STALE_WRITE");
  assert.throws(() => fence.accept(0, -1), (error) => error.code === "E_STALE_WRITE");
  assert.throws(() => fence.accept(0, 1.5), (error) => error.code === "E_STALE_WRITE");
  assert.equal(fence.accept(0, 1), true);
});

test("panes are independent", () => {
  const fence = new WriteFence();
  fence.accept(0, 1);
  fence.accept(0, 2);
  assert.equal(fence.last(1), 0);
  assert.equal(fence.accept(1, 1), true);
  assert.throws(() => fence.accept(1, 3), stale(2, 3));
  assert.equal(fence.last(0), 2);
});

test("interleaved pane writes keep separate sequences", async () => {
  const fence = new WriteFence();
  const accepted = [];
  await Promise.all(
    Array.from({ length: 20 }, (_, index) =>
      Promise.resolve().then(() => {
        const pane = index % 2;
        const seq = Math.floor(index / 2) + 1;
        fence.accept(pane, seq);
        accepted.push(`${pane}:${seq}`);
      }),
    ),
  );
  assert.equal(fence.last(0), 10);
  assert.equal(fence.last(1), 10);
  assert.equal(accepted.length, 20);
});

test("reset starts a pane again at one and leaves other panes alone", () => {
  const fence = new WriteFence();
  fence.accept(0, 1);
  fence.accept(0, 2);
  fence.accept(1, 1);
  fence.reset(0);
  assert.equal(fence.last(0), 0);
  assert.equal(fence.last(1), 1);
  assert.equal(fence.accept(0, 1), true);
  assert.equal(fence.accept(1, 2), true);
});

test("a host write consumes the next sequence so clients resynchronise", () => {
  const fence = new WriteFence();
  fence.accept(0, 1);
  assert.equal(fence.hostWrite(0), 2);
  assert.equal(fence.last(0), 2);
  assert.throws(() => fence.accept(0, 2), stale(3, 2));
  assert.equal(fence.accept(0, 3), true);
  assert.equal(fence.hostWrite(1), 1);
  assert.throws(() => fence.hostWrite(-1), (error) => error.code === "E_STALE_WRITE");
});
