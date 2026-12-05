// SPDX-License-Identifier: MIT
// Zero-DOM tests for the per-tab split tree: nesting, the four-pane cap,
// sibling promotion, ratio clamping, geometric focus and corrupt persistence.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  MAX_PANES_PER_TAB,
  createLeaf,
  countLeaves,
  deserializeSplitTree,
  findLeaf,
  leafRects,
  listLeaves,
  moveFocus,
  removeLeaf,
  serializeSplitTree,
  setSplitRatio,
  splitLeaf,
  updateLeafSession,
} from "../src/splits.ts";

test("a leaf is one pane and listLeaves is deterministic pre-order", () => {
  const leaf = createLeaf("a", "ses_1");
  assert.deepEqual(leaf, { type: "leaf", paneKey: "a", sessionId: "ses_1" });
  assert.equal(countLeaves(leaf), 1);
  assert.deepEqual(leafRects(leaf).get("a"), { x: 0, y: 0, width: 1, height: 1 });
});

test("splits nest and stop at four panes", () => {
  let root = createLeaf("a");
  const right = splitLeaf(root, "a", "horizontal", "b");
  assert.equal(right.ok, true);
  root = right.root;

  const down = splitLeaf(root, "b", "vertical", "c");
  assert.equal(down.ok, true);
  root = down.root;

  const rightAgain = splitLeaf(root, "a", "horizontal", "d");
  assert.equal(rightAgain.ok, true);
  root = rightAgain.root;

  assert.equal(countLeaves(root), MAX_PANES_PER_TAB);
  assert.deepEqual(
    listLeaves(root).map((leaf) => leaf.paneKey),
    ["a", "d", "b", "c"],
  );
  const fifth = splitLeaf(root, "c", "horizontal", "e");
  assert.deepEqual(fifth, { ok: false, reason: "limit" });
  const two = splitLeaf(createLeaf("x"), "x", "horizontal", "y");
  assert.equal(two.ok, true);
  const missing = splitLeaf(two.root, "zz", "horizontal", "e");
  assert.deepEqual(missing, { ok: false, reason: "not_found" });
});

test("removing a leaf promotes the surviving sibling and returns null at the root", () => {
  const split = splitLeaf(createLeaf("a"), "a", "horizontal", "b");
  assert.equal(split.ok, true);
  const root = split.root;
  const one = removeLeaf(root, "b");
  assert.deepEqual(one, createLeaf("a"));
  assert.equal(removeLeaf(one, "a"), null);
  assert.deepEqual(removeLeaf(root, "zz"), root);
});

test("updateLeafSession only touches the target", () => {
  const split = splitLeaf(createLeaf("a", null), "a", "horizontal", "b");
  assert.equal(split.ok, true);
  const root = split.ok ? split.root : createLeaf("a");
  const next = updateLeafSession(root, "b", "ses_b");
  assert.deepEqual(listLeaves(next), [
    { type: "leaf", paneKey: "a", sessionId: null },
    { type: "leaf", paneKey: "b", sessionId: "ses_b" },
  ]);
  assert.deepEqual(listLeaves(root), [
    { type: "leaf", paneKey: "a", sessionId: null },
    { type: "leaf", paneKey: "b", sessionId: null },
  ]);
  assert.equal(updateLeafSession(root, "zz", "ses_x"), root);
});

test("ratios clamp to the allowed band and apply along a path", () => {
  const split = splitLeaf(createLeaf("a"), "a", "horizontal", "b");
  assert.equal(split.ok, true);
  const root = split.ok ? split.root : createLeaf("a");
  const clampedLow = setSplitRatio(root, [], 0.01);
  assert.equal(clampedLow.type, "split");
  assert.equal(clampedLow.type === "split" ? clampedLow.ratio : null, 0.15);
  const clampedHigh = setSplitRatio(root, [], 0.99);
  assert.equal(clampedHigh.type === "split" ? clampedHigh.ratio : null, 0.85);
});

test("geometric moveFocus crosses nested splits deterministically", () => {
  const split = splitLeaf(createLeaf("a"), "a", "horizontal", "b");
  assert.equal(split.ok, true);
  const right = split.ok ? split.root : createLeaf("a");
  const down = splitLeaf(right, "b", "vertical", "c");
  assert.equal(down.ok, true);
  const root = down.ok ? down.root : right;

  const rects = leafRects(root);
  assert.deepEqual(rects.get("a"), { x: 0, y: 0, width: 0.5, height: 1 });
  assert.deepEqual(rects.get("b"), { x: 0.5, y: 0, width: 0.5, height: 0.5 });
  assert.deepEqual(rects.get("c"), { x: 0.5, y: 0.5, width: 0.5, height: 0.5 });

  assert.equal(moveFocus(root, "a", "right"), "b");
  assert.equal(moveFocus(root, "b", "down"), "c");
  assert.equal(moveFocus(root, "c", "left"), "a");
  assert.equal(moveFocus(root, "a", "up"), "a");
});

test("serialize/deserialize round-trips and repairs corrupt branches", () => {
  const split = splitLeaf(createLeaf("a", "ses_1"), "a", "vertical", "b");
  assert.equal(split.ok, true);
  const root = split.ok ? split.root : createLeaf("a");
  assert.deepEqual(deserializeSplitTree(serializeSplitTree(root)), root);

  assert.equal(deserializeSplitTree(null), null);
  assert.equal(deserializeSplitTree({ type: "leaf", paneKey: "" }), null);
  assert.deepEqual(
    deserializeSplitTree({
      type: "split",
      direction: "horizontal",
      ratio: 0.5,
      first: { type: "leaf", paneKey: "a" },
      second: { type: "nope" },
    }),
    createLeaf("a"),
  );

  const duplicate = deserializeSplitTree({
    type: "split",
    direction: "horizontal",
    ratio: 0.5,
    first: { type: "leaf", paneKey: "a" },
    second: { type: "leaf", paneKey: "a" },
  });
  assert.deepEqual(duplicate, createLeaf("a"));
});

test("deserialize enforces the four-leaf cap and clamps ratios", () => {
  const leaf = (key) => ({ type: "leaf", paneKey: key });
  const tree = {
    type: "split",
    direction: "horizontal",
    ratio: 99,
    first: leaf("a"),
    second: leaf("b"),
  };
  const parsed = deserializeSplitTree(tree);
  assert.equal(parsed.type === "split" ? parsed.ratio : null, 0.85);

  const five = {
    type: "split",
    direction: "vertical",
    ratio: 0.5,
    first: {
      type: "split",
      direction: "horizontal",
      ratio: 0.5,
      first: leaf("a"),
      second: leaf("b"),
    },
    second: {
      type: "split",
      direction: "horizontal",
      ratio: 0.5,
      first: {
        type: "split",
        direction: "vertical",
        ratio: 0.5,
        first: leaf("c"),
        second: leaf("d"),
      },
      second: leaf("e"),
    },
  };
  assert.equal(deserializeSplitTree(five), null);
});
