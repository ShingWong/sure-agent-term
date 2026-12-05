// SPDX-License-Identifier: MIT
// Pure font-scaling tests: adaptive keeps the base size, fit-floor shrinks
// within [minFontPx, baseFontPx], and the scroll flags match the container.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  GEOMETRY_PRESETS,
  computeFixedFontScale,
  geometryLabel,
  presetFor,
} from "../src/geometry.ts";

const BASE = {
  cols: 80,
  rows: 24,
  containerWidth: 1000,
  containerHeight: 1000,
  baseFontPx: 13,
  minFontPx: 10,
};

test("adaptive keeps the base font and reports no overflow in a large box", () => {
  const result = computeFixedFontScale({ ...BASE, mode: "adaptive", fontScale: "none" });
  assert.equal(result.fontSize, 13);
  assert.equal(result.scrollsX, false);
  assert.equal(result.scrollsY, false);
  assert.equal(result.contentWidth, 80 * 13 * 0.6);
  assert.equal(result.contentHeight, 24 * 13 * 1.2);
});

test("fixed with fontScale none still uses the base size and scrolls", () => {
  const result = computeFixedFontScale({
    ...BASE,
    mode: "fixed",
    fontScale: "none",
    containerWidth: 100,
    containerHeight: 100,
  });
  assert.equal(result.fontSize, 13);
  assert.equal(result.scrollsX, true);
  assert.equal(result.scrollsY, true);
});

test("fit-floor picks the largest integer size that fits both axes", () => {
  // Width bound: 80 * size * 0.6 <= 480  -> size <= 10.
  // Height bound: 24 * size * 1.2 <= 288 -> size <= 10.
  const result = computeFixedFontScale({
    ...BASE,
    mode: "fixed",
    fontScale: "fit-floor",
    containerWidth: 480,
    containerHeight: 288,
  });
  assert.equal(result.fontSize, 10);
  assert.equal(result.scrollsX, false);
  assert.equal(result.scrollsY, false);
});

test("fit-floor clamps at minFontPx and reports scrolling when even that is too big", () => {
  const result = computeFixedFontScale({
    ...BASE,
    mode: "fixed",
    fontScale: "fit-floor",
    containerWidth: 200,
    containerHeight: 120,
  });
  assert.equal(result.fontSize, 10);
  assert.equal(result.scrollsX, true);
  assert.equal(result.scrollsY, true);
});

test("fit-floor never exceeds the base font", () => {
  const result = computeFixedFontScale({
    ...BASE,
    mode: "fixed",
    fontScale: "fit-floor",
    containerWidth: 100000,
    containerHeight: 100000,
  });
  assert.equal(result.fontSize, 13);
});

test("geometry presets and labels are stable", () => {
  assert.deepEqual(
    GEOMETRY_PRESETS.map((preset) => preset.id),
    ["80x24", "132x24", "132x43"],
  );
  assert.equal(presetFor(132, 43)?.id, "132x43");
  assert.equal(presetFor(90, 30), null);
  assert.equal(geometryLabel(80, 24, true), "80×24 locked");
  assert.equal(geometryLabel(132, 43, false), "132×43");
});
