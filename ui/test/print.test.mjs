// SPDX-License-Identifier: MIT
// Pure print/export layout tests for M3b-1. The document renderer is a pure
// forward projection, so Node can assert sheets, notice and escaping.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  PRINT_CSS,
  PRINT_DEFAULT_LIMIT,
  PRINT_MAX_LIMIT,
  PRINT_PAGE_ROWS,
  buildBufferLayout,
  clampPrintLimit,
  renderBufferDocument,
  truncationNotice,
  visibleBufferLines,
} from "../src/print.ts";

test("the print limit defaults to 500 and clamps at 2000", () => {
  assert.equal(PRINT_DEFAULT_LIMIT, 500);
  assert.equal(PRINT_MAX_LIMIT, 2000);
  assert.equal(clampPrintLimit(Number.NaN), 500);
  assert.equal(clampPrintLimit(0), 1);
  assert.equal(clampPrintLimit(50), 50);
  assert.equal(clampPrintLimit(99999), 2000);
});

test("a truncated window carries exactly one @truncated_notice line", () => {
  assert.equal(truncationNotice({ lines: 10, total: 10, offset: 0, truncated: false }), null);
  const notice = truncationNotice({ lines: 50, total: 120, offset: 0, truncated: true });
  assert.match(notice, /^@truncated_notice: showing lines 1-50 of 120/);
  const later = truncationNotice({ lines: 20, total: 120, offset: 100, truncated: true });
  assert.match(later, /^@truncated_notice: showing lines 101-120 of 120/);
});

test("the layout splits at 50 rows per sheet and keeps the notice as an expr", () => {
  const lines = Array.from({ length: 120 }, (_, index) => `line ${index}`);
  const { layout, data } = buildBufferLayout({
    pane: 3,
    lines,
    total: 120,
    truncated: true,
    offset: 0,
  });
  assert.equal(layout.sheet.size, "letter");
  assert.equal(layout.panels.length, Math.ceil(120 / PRINT_PAGE_ROWS));
  const first = layout.panels[0][0].elements;
  assert.equal(first[0].kind, "text");
  assert.equal(first[0].expr, "@truncated_notice");
  assert.equal(first[1].kind, "table");
  assert.equal(first[1].rows.length, 50);
  assert.equal(first[1].rows[0].line, "line 0");
  const last = layout.panels[2][0].elements;
  assert.equal(last[0].kind, "table");
  assert.equal(last[0].rows.length, 20);
  assert.match(data.params.truncated_notice, /^@truncated_notice/);
});

test("terminal output prints without table row rules or a synthetic header", () => {
  assert.match(PRINT_CSS, /\.sure-table--print thead\{display:none\}/);
  assert.doesNotMatch(PRINT_CSS, /\.sure-table__cell\{[^}]*border-bottom/);
  assert.doesNotMatch(PRINT_CSS, /\.sure-document__header\{[^}]*border-bottom/);
  assert.doesNotMatch(PRINT_CSS, /\.sure-document__footer\{[^}]*border-top/);
});

test("an empty buffer still renders one sheet and says so", () => {
  const { layout } = buildBufferLayout({ pane: null, lines: [], truncated: false });
  assert.equal(layout.panels.length, 1);
  const elements = layout.panels[0][0].elements;
  assert.equal(elements.length, 1);
  assert.equal(elements[0].kind, "text");
  assert.match(elements[0].text, /empty/);
});

test("renderDocument output is escaped printable HTML", () => {
  const html = renderBufferDocument({
    pane: 1,
    lines: ["<script>alert('x')</script>", "plain & text"],
    total: 2,
    truncated: false,
  });
  assert.match(html, /@page/);
  assert.match(html, /sure-document__sheet/);
  assert.match(html, /&lt;script&gt;alert/);
  assert.ok(html.includes("plain &amp; text"));
  assert.equal(html.includes("<script>alert"), false);
});

test("Print Screen uses only the rows visible in the viewport", () => {
  const rows = Array.from({ length: 10 }, (_, index) => `row ${index}`);
  const buffer = {
    viewportY: 4,
    length: 10,
    getLine(index) {
      if (index < 0 || index >= rows.length) return undefined;
      return { translateToString: () => rows[index] };
    },
  };
  assert.deepEqual(visibleBufferLines(buffer, 3), ["row 4", "row 5", "row 6"]);
  assert.deepEqual(visibleBufferLines({ ...buffer, viewportY: 9 }, 5), ["row 9"]);
  assert.deepEqual(visibleBufferLines(buffer, Number.NaN), []);
});
