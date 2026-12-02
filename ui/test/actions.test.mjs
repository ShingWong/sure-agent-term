// SPDX-License-Identifier: MIT
// The M3b-1 toolbar contract: sure-factor 0.6.3 exact labels and export names.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CONSOLE_ACTIONS,
  EXPORT_FORMATS,
  actionLabel,
  exportFilename,
  exportMime,
} from "../src/actions.ts";

test("every toolbar action has the exact Description (Shortcut) label", () => {
  const labels = Object.fromEntries(
    CONSOLE_ACTIONS.map((action) => [action.action, actionLabel(action)]),
  );
  assert.deepEqual(labels, {
    "copy-whole": "Copy Whole (Ctrl+Shift+A)",
    clear: "Clear (Ctrl+Shift+L)",
    export: "Export Buffer (Ctrl+Shift+E)",
    "print-screen": "Print Screen (Ctrl+Shift+P)",
    "print-buffer": "Print Buffer (Ctrl+Alt+P)",
  });
});

test("export formats and filenames are deterministic", () => {
  assert.deepEqual(EXPORT_FORMATS, ["txt", "json", "html"]);
  assert.equal(exportFilename(7, "txt"), "sure-agent-term-pane-7.txt");
  assert.equal(exportFilename(null, "json"), "sure-agent-term-pane-local.json");
  assert.match(exportMime("txt"), /^text\/plain/);
  assert.match(exportMime("json"), /^application\/json/);
  assert.match(exportMime("html"), /^text\/html/);
});
