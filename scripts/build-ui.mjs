// SPDX-License-Identifier: MIT
// Build the M3a browser shell: bundle ui/src/main.ts with esbuild, copy the
// HTML template, and generate one sure-ui theme stylesheet per supported
// theme with compose({ theme, console: true, tabs: true }).
//
// The CRUD forms and tables are generated first, from the synthetic schema in
// scripts/generate-client-components.mjs, with sure-factor's
// generateClientComponent. build:ui therefore owns both generation and the
// esbuild pass; ui/src/generated is not committed.
//
// The package index (`@shing.wong/sure-ui`) is intentionally not imported here:
// its runtime export uses a top-level dynamic package.json import for VERSION.
// compose is a static subpath export, so the build only depends on the stable
// `./compose` contract. The browser bundle imports showNotification from the
// package index, which esbuild resolves without a browser-side package.json
// fetch (the JSON module is inlined).
//
//   node scripts/build-ui.mjs
//
// Output: ui/dist/index.html, ui/dist/app.js, ui/dist/app.css,
//         ui/dist/themes/{positronic,nord,forest,dracula,dark,vision-system,
//                        vision-atkinson}.css

import { copyFile, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import { compose } from "@shing.wong/sure-ui/compose";

import { generateClientComponents } from "./generate-client-components.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "..");
const SRC = join(ROOT, "ui");
const DIST = join(SRC, "dist");

const THEMES = [
  "positronic",
  "nord",
  "forest",
  "dracula",
  "dark",
  "vision-system",
  "vision-atkinson",
];

async function main() {
  await rm(DIST, { recursive: true, force: true });
  await mkdir(join(DIST, "themes"), { recursive: true });
  await generateClientComponents();

  await build({
    absWorkingDir: ROOT,
    entryPoints: [join(SRC, "src", "main.ts")],
    outfile: join(DIST, "app.js"),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: ["es2022"],
    sourcemap: false,
    minify: true,
    legalComments: "none",
    loader: {
      ".woff": "file",
      ".woff2": "file",
      ".ttf": "file",
    },
    logLevel: "warning",
  });

  await copyFile(join(SRC, "index.html"), join(DIST, "index.html"));

  for (const theme of THEMES) {
    const css = compose({ theme, console: true, tabs: true });
    await writeFile(
      join(DIST, "themes", `${theme}.css`),
      `/* SPDX-License-Identifier: MIT */\n${css}\n`,
      "utf8",
    );
  }

  const appJs = await stat(join(DIST, "app.js"));
  const appCss = await stat(join(DIST, "app.css"));
  console.log(
    `build:ui: ${THEMES.length} themes · app.js ${appJs.size} B · app.css ${appCss.size} B · ui/dist/index.html`,
  );
}

await main();
