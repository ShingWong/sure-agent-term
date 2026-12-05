// SPDX-License-Identifier: MIT
// Build-output contract for ui/dist. `npm run build` (or build:ui) must run
// before this suite, like the host and CLI suites that import dist.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist");
const THEMES = [
  "positronic",
  "nord",
  "forest",
  "dracula",
  "dark",
  "vision-system",
  "vision-atkinson",
];

test("build:ui emits the HTML, JS, CSS and every theme stylesheet", () => {
  for (const file of ["index.html", "app.js", "app.css"]) {
    const path = join(DIST, file);
    assert.equal(existsSync(path), true, `missing ${path}; run npm run build:ui`);
    assert.ok(statSync(path).size > 0, `${file} is empty`);
  }
  const index = readFileSync(join(DIST, "index.html"), "utf8");
  assert.match(index, /sure-console/);
  assert.match(index, /\.\/app\.js/);
  assert.match(index, /\.\/app\.css/);
  assert.match(index, /id="theme-link"/);
  assert.ok(Buffer.byteLength(index) > 1024, "the cold gate needs a body over 1 KiB");

  const themes = readdirSync(join(DIST, "themes")).filter((name) => name.endsWith(".css"));
  assert.deepEqual(themes.sort(), THEMES.map((theme) => `${theme}.css`).sort());
  for (const theme of THEMES) {
    const css = readFileSync(join(DIST, "themes", `${theme}.css`), "utf8");
    assert.match(css, /sure-console/, `${theme}.css is missing the console layer`);
    assert.match(css, /--bg:/, `${theme}.css is missing theme tokens`);
  }

  const app = readFileSync(join(DIST, "app.js"), "utf8");
  assert.match(app, /WebSocket/);
  assert.match(app, /SureAgentAddon|sure-agent/);
  // The CRUD forms/tables and settings drawer come from the generated
  // sure-factor modules and the catalog class contract.
  assert.match(app, /sure-form__field/);
  assert.match(app, /sure-form__error/);
  assert.match(app, /sure-table__cell/);
  assert.match(app, /sure-settings__tab/);
  assert.match(app, /sure-menu__badge/);
  assert.match(index, /sure-search__input/);
  assert.match(index, /id="settings-overlay"/);
  assert.match(index, /sure-settings__panel/);
  assert.match(index, /id="approval-modal"/);
  assert.match(index, /id="update-confirm"/);
  const appCss = readFileSync(join(DIST, "app.css"), "utf8");
  assert.match(appCss, /\.xterm/);
  assert.match(appCss, /sure-settings__layout/);
  assert.match(
    appCss,
    /dialog\.sure-dialog:not\(\[open\]\)\s*\{[^}]*display:\s*none/,
    "closed native dialogs must not render in flow",
  );
  assert.match(
    appCss,
    /@media\s*\(width\s*>\s*960px\)[\s\S]*?\.sure-console__actions\s*\{[^}]*flex:\s*0 0 auto/,
    "desktop flex must be gated above the sure-ui 960px wrap",
  );
  assert.match(
    appCss,
    /\.sure-menu__popover\s*\{[^}]*top:\s*100%/,
    "the popover must anchor below the wrapped menu",
  );
  assert.match(
    appCss,
    /dialog\.sure-dialog\s*\{[^}]*max-height:\s*calc\(100dvh - 2rem\)/,
    "native dialogs must use the dynamic viewport height",
  );
  assert.match(
    appCss,
    /@media\s*\(max-height:\s*40rem\)[\s\S]*?\.sure-settings__layout\s*\{\s*min-height:\s*0/,
    "short viewports must drop the 24rem settings minimum",
  );

  // Media queries add no specificity: the mobile settings overrides are only
  // live if they appear after the base declarations they replace. Check every
  // min-height:0 occurrence, not just the last (max-height: 40rem) block.
  const baseLayout = appCss.indexOf(".sure-settings__layout{display:grid");
  assert.ok(baseLayout >= 0, "the base settings layout rule is missing");
  let zeroLayout = appCss.indexOf(".sure-settings__layout{min-height:0}");
  let zeroCount = 0;
  while (zeroLayout >= 0) {
    assert.ok(
      zeroLayout > baseLayout,
      "every mobile min-height:0 rule must come after the base 24rem layout rule",
    );
    zeroCount += 1;
    zeroLayout = appCss.indexOf(".sure-settings__layout{min-height:0}", zeroLayout + 1);
  }
  assert.ok(zeroCount >= 2, "both the width and height narrow-screen rules must exist");
});

test("generated theme CSS carries the console compact-viewport contract", () => {
  const pkg = JSON.parse(
    readFileSync(join(ROOT, "..", "node_modules/@shing.wong/sure-ui/package.json"), "utf8"),
  );
  const [major, minor, patch] = pkg.version.split(".").map(Number);
  assert.ok(
    major === 0 && minor === 4,
    `sure-ui ${pkg.version} is outside the declared ^0.4.0 range`,
  );
  assert.ok(patch >= 0, `sure-ui ${pkg.version} predates the 0.4.0 tabs family`);

  for (const theme of THEMES) {
    const css = readFileSync(join(DIST, "themes", `${theme}.css`), "utf8");
    assert.match(
      css,
      /@media \(max-width: 960px\)[\s\S]*?\.sure-console__actions\s*\{[^}]*flex:\s*1 1 100%/,
      `${theme}.css is missing the 960px action wrap`,
    );
    assert.match(
      css,
      /\.sure-console__actions \.sure-menu\s*\{[^}]*flex-wrap:\s*wrap/,
      `${theme}.css is missing the wrapped menu`,
    );
    assert.match(
      css,
      /@media \(max-width: 640px\)[\s\S]*?\.sure-dialog\s*\{[^}]*max-height:\s*calc\(100dvh - 1rem\)/,
      `${theme}.css is missing the console dialog height bound`,
    );
    assert.match(
      css,
      /@media \(max-width: 640px\)[\s\S]*?\.sure-pane-grid/,
      `${theme}.css is missing the 640px pane collapse`,
    );
    assert.match(css, /\.sure-tabs\b/, `${theme}.css is missing the tabs family`);
    assert.match(css, /\.sure-tab\b/, `${theme}.css is missing the tab rule`);
    assert.match(
      css,
      /@media \(pointer: coarse\)[\s\S]*?\.sure-tab\b/,
      `${theme}.css is missing the tabs touch rule`,
    );
    assert.match(
      css,
      /\.sure-console \.sure-tabs__bar/,
      `${theme}.css is missing the console tab bar override`,
    );
  }
});
