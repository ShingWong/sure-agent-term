// SPDX-License-Identifier: MIT
// Pane-layout state tests for the M3a 1/2/4 console.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  PANE_LAYOUT_CAPACITY,
  layoutForPaneCount,
  normalisePaneCount,
  planPaneChange,
} from "../src/protocol.ts";

test("M3a supports one, two and four panes", () => {
  assert.equal(normalisePaneCount(1), 1);
  assert.equal(normalisePaneCount(2), 2);
  assert.equal(normalisePaneCount(3), 4);
  assert.equal(normalisePaneCount(4), 4);
  assert.equal(normalisePaneCount(0), 1);
  assert.equal(normalisePaneCount(Number.NaN), 1);
  assert.equal(normalisePaneCount(99), 4);
});

test("layout names map to capacities and grid values", () => {
  assert.equal(layoutForPaneCount(1), "1x1");
  assert.equal(layoutForPaneCount(2), "2x1");
  assert.equal(layoutForPaneCount(4), "2x2");
  assert.deepEqual(PANE_LAYOUT_CAPACITY, { "1x1": 1, "2x1": 2, "2x2": 4 });
});

test("layout changes report how many panes to create and close", () => {
  assert.deepEqual(planPaneChange(1, 1), {
    from: 1,
    to: 1,
    layout: "1x1",
    create: 0,
    close: 0,
  });
  assert.deepEqual(planPaneChange(1, 2), {
    from: 1,
    to: 2,
    layout: "2x1",
    create: 1,
    close: 0,
  });
  assert.deepEqual(planPaneChange(2, 4), {
    from: 2,
    to: 4,
    layout: "2x2",
    create: 2,
    close: 0,
  });
  assert.deepEqual(planPaneChange(4, 1), {
    from: 4,
    to: 1,
    layout: "1x1",
    create: 0,
    close: 3,
  });
  assert.deepEqual(planPaneChange(1, 3), {
    from: 1,
    to: 4,
    layout: "2x2",
    create: 3,
    close: 0,
  });
});
