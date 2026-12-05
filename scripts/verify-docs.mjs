// SPDX-License-Identifier: MIT
// Documentation currency gate. Node built-ins only.
//
// Three checks:
//   1. Every docs/*.md except index.md is linked from docs/index.md.
//   2. The status banners in README.md and docs/plan-agent-term.md carry the
//      version in package.json.
//   3. With --base <git-ref>, a change to a mapped source/manifest is
//      accompanied by the contract document(s) for that change.

import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const docsDir = join(root, "docs");
const indexFile = join(docsDir, "index.md");

/** Source/manifest changes and the documents that must change with them. */
const REQUIRED_DOCS = new Map([
  ["packages/core/src/index.ts", ["docs/abi.md", "docs/errors.md"]],
  ["packages/core/asconfig.json", ["docs/abi.md"]],
  ["packages/core/scripts/build.mjs", ["docs/abi.md"]],
  ["packages/core/scripts/check-imports.mjs", ["docs/abi.md", "docs/errors.md"]],
  ["packages/core/package.json", ["docs/design.md"]],
  ["packages/host-node/package.json", ["docs/design.md"]],
  ["packages/cli/package.json", ["docs/design.md"]],
  ["packages/cli/scripts/shebang.mjs", ["docs/design.md"]],
  ["packages/host-node/src/ports.ts", ["docs/design.md", "docs/plan-agent-term.md"]],
  ["packages/cli/src/index.ts", ["docs/design.md", "docs/plan-agent-term.md"]],
  ["scripts/bench-cold.mjs", ["docs/design.md"]],
  ["scripts/package.mjs", ["docs/design.md"]],
  ["scripts/release-manifest.mjs", ["docs/design.md"]],
  ["scripts/merge-release-manifests.mjs", ["docs/design.md"]],
  ["scripts/generate-installers.mjs", ["docs/design.md"]],
  ["scripts/smoke-installers.mjs", ["docs/design.md"]],
  [".github/workflows/release.yml", ["docs/design.md"]],
  ["sure-pack.json", ["docs/design.md"]],
  ["ui/index.html", ["docs/plan-agent-term.md"]],
  ["ui/README.md", ["docs/plan-agent-term.md"]],
  ["package.json", ["docs/design.md"]],
  ["githooks/pre-commit", ["docs/design.md"]],
  [".github/workflows/ci.yml", ["docs/design.md"]],
  [".github/workflows/ci-gate.yml", ["docs/design.md"]],
  ["session-state", ["docs/plan-agent-term.md"]],
]);

function parseArgs(argv) {
  const baseAt = argv.indexOf("--base");
  if (baseAt === -1) return { base: null };
  const base = argv[baseAt + 1];
  if (!base || base.startsWith("-")) {
    console.error("verify-docs: --base needs a git ref");
    process.exit(1);
  }
  return { base };
}

function checkLinks() {
  const index = readFileSync(indexFile, "utf8");
  const failures = [];
  for (const name of readdirSync(docsDir)) {
    if (!name.endsWith(".md") || name === "index.md") continue;
    const linked =
      index.includes(`](${name})`) ||
      index.includes(`](./${name})`) ||
      index.includes(`](../docs/${name})`);
    if (!linked) failures.push(`docs/${name} is not linked from docs/index.md`);
  }
  return failures;
}

/** Status banners that must track the manifest version. */
const VERSION_BANNERS = [
  { file: "README.md", pattern: /^\*\*Status:.*\(version (\d+\.\d+\.\d+)\)\.\*\*/m },
  { file: "docs/plan-agent-term.md", pattern: /^\*\*Delivery status \(v(\d+\.\d+\.\d+)\)\.\*\*/m },
];

function checkVersions() {
  const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  const failures = [];
  for (const { file, pattern } of VERSION_BANNERS) {
    const text = readFileSync(join(root, file), "utf8");
    const match = pattern.exec(text);
    if (match === null) {
      failures.push(`${file} has no status banner matching ${pattern}`);
    } else if (match[1] !== version) {
      failures.push(
        `${file} status banner says ${match[1]} but package.json says ${version}`,
      );
    }
  }
  return failures;
}

function changedFiles(base) {
  try {
    const out = execFileSync("git", ["diff", "--name-only", base, "--"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (out.trim().length > 0) return out.split("\n").filter(Boolean);
    // A base equal to the current commit has an empty diff; check the index
    // too so a pre-commit run against HEAD still sees staged work.
    const staged = execFileSync("git", ["diff", "--name-only", "--cached"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return staged.split("\n").filter(Boolean);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`verify-docs: cannot diff against '${base}': ${detail}`);
  }
}

function checkCurrency(base) {
  const changed = new Set(changedFiles(base));
  const failures = [];
  for (const file of changed) {
    if (file.startsWith("docs/") || file.startsWith("packages/core/test/")) continue;
    let required = REQUIRED_DOCS.get(file);
    if (!required && file.startsWith("packages/") && file.includes("/src/")) {
      required = ["docs/design.md"];
    }
    if (!required && file.startsWith("ui/src/")) {
      required = ["docs/plan-agent-term.md"];
    }
    if (!required && file.startsWith("ui/test/")) {
      required = ["docs/plan-agent-term.md"];
    }
    if (!required && file.startsWith("e2e/")) {
      required = ["docs/design.md", "docs/plan-agent-term.md"];
    }
    if (!required && file.startsWith("scripts/")) {
      required = ["docs/design.md"];
    }
    if (!required) continue;
    for (const doc of required) {
      if (!changed.has(doc)) failures.push(`${file} changed without ${doc}`);
    }
  }
  return failures;
}

let failures = [...checkLinks(), ...checkVersions()];
const { base } = parseArgs(process.argv.slice(2));
if (base) {
  try {
    failures = failures.concat(checkCurrency(base));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

if (failures.length > 0) {
  console.error("E_DOCS_STALE: documentation is not current");
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("verify-docs: ok");
