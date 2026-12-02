// SPDX-License-Identifier: MIT
// The source entry deliberately has no shebang: `sure-pack` prepends its SEA
// launcher prelude, and a shebang in the middle of the bundle is a syntax
// error. `npm run build` (tsc) produces the package's executable entry, so this
// step restores the shebang on dist/index.js for npm's bin shim.

import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const entry = resolve(join(here, "..", "dist", "index.js"));
const source = readFileSync(entry, "utf8");
if (!source.startsWith("#!")) {
  writeFileSync(entry, `#!/usr/bin/env node\n${source}`);
}
chmodSync(entry, 0o755);
