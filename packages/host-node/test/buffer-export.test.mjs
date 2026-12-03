// SPDX-License-Identifier: MIT
// Pure live-buffer slice and print-layout tests. The built host exports these
// helpers so the CLI and any future adapter share the same bounds.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  BUFFER_DEFAULT_LIMIT,
  BUFFER_DOCUMENT_CSS,
  BUFFER_MAX_LIMIT,
  BUFFER_PAGE_ROWS,
  buildBufferLayout,
  clampBufferLimit,
  renderBufferDocument,
  sliceBuffer,
  truncationNotice,
} from "../dist/index.js";

test("buffer print CSS omits terminal row rules and the table header", () => {
  assert.match(BUFFER_DOCUMENT_CSS, /\.sure-table--print thead\{display:none\}/);
  assert.doesNotMatch(BUFFER_DOCUMENT_CSS, /\.sure-table__cell\{[^}]*border-bottom/);
  assert.doesNotMatch(BUFFER_DOCUMENT_CSS, /\.sure-document__header\{[^}]*border-bottom/);
  assert.doesNotMatch(BUFFER_DOCUMENT_CSS, /\.sure-document__footer\{[^}]*border-top/);
});

test("buffer limits default to 500 and clamp at 2000", () => {
  assert.equal(BUFFER_DEFAULT_LIMIT, 500);
  assert.equal(BUFFER_MAX_LIMIT, 2000);
  assert.equal(clampBufferLimit(Number.NaN), 500);
  assert.equal(clampBufferLimit(0), 1);
  assert.equal(clampBufferLimit(250), 250);
  assert.equal(clampBufferLimit(99999), 2000);
});

test("footer keeps the offset and an empty window at the end is explicit", () => {
  const lines = Array.from({ length: 5 }, (_, index) => `line ${index}`);
  const layout = buildBufferLayout({
    pane: 1,
    lines: lines.slice(2),
    total: 5,
    offset: 2,
    truncated: true,
  }).layout;
  const bands = layout.bands;
  const footer = bands[0].elements.find((element) => element.kind === "footer");
  assert.equal(footer.zones.center, "offset 2");
  const empty = sliceBuffer(1, lines, 5, 5);
  assert.deepEqual(empty.lines, []);
  assert.equal(empty.truncated, true);
  assert.match(truncationNotice({ lines: 0, total: 5, offset: 5, truncated: true }), /lines 5-5 of 5/);
});

test("sliceBuffer reports total, offset and truncation at both ends", () => {
  const lines = Array.from({ length: 12 }, (_, index) => `line ${index}`);
  const first = sliceBuffer(1, lines, 0, 5);
  assert.equal(first.total, 12);
  assert.equal(first.truncated, true);
  assert.deepEqual(first.lines, ["line 0", "line 1", "line 2", "line 3", "line 4"]);
  const last = sliceBuffer(1, lines, 10, 5);
  assert.equal(last.truncated, true);
  assert.deepEqual(last.lines, ["line 10", "line 11"]);
  const all = sliceBuffer(1, lines, 0, 2000);
  assert.equal(all.truncated, false);
  assert.throws(() => sliceBuffer(1, lines, 13, 5), /past the end/);
  assert.throws(() => sliceBuffer(1, lines, -1, 5), /non-negative/);
});

test("the document layout paginates at 50 rows and names the notice expression", () => {
  const lines = Array.from({ length: 120 }, (_, index) => `line ${index}`);
  const { layout, data } = buildBufferLayout({
    pane: 4,
    lines,
    total: 120,
    truncated: true,
    offset: 0,
  });
  assert.equal(layout.panels.length, Math.ceil(120 / BUFFER_PAGE_ROWS));
  const first = layout.panels[0][0].elements;
  assert.equal(first[0].expr, "@truncated_notice");
  assert.equal(first[1].rows.length, 50);
  assert.match(data.params.truncated_notice, /^@truncated_notice/);
  assert.equal(truncationNotice({ lines: 5, total: 5, offset: 0, truncated: false }), null);
});

test("the HTML document is escaped and printable", () => {
  const html = renderBufferDocument({
    pane: 2,
    lines: ["<b>not markup</b>", "a & b"],
    total: 2,
    truncated: false,
    offset: 0,
  });
  assert.match(html, /@page/);
  assert.match(html, /sure-document__sheet/);
  assert.match(html, /&lt;b&gt;not markup&lt;\/b&gt;/);
  assert.ok(html.includes("a &amp; b"));
  assert.equal(html.includes("<b>not markup</b>"), false);
});
