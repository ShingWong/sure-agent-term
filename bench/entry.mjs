// SPDX-License-Identifier: MIT
// Tiny loopback application used by the M0/M1 cold-start gate. M2 replaces
// this fixture with the real CLI; the measurement contract does not change.

import { join } from "node:path";
import { createLoopbackHost } from "@shing.wong/sure-wasm-helper/loopback-host";

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--version")) {
    console.log("sure-agent-term-bench 0.1.0");
    return;
  }

  const uiDir = process.env.SURE_APP_UI_DIR ?? join(process.cwd(), "bench", "ui");
  const host = await createLoopbackHost({
    appName: "sure-agent-term-bench",
    uiDir,
    port: 0,
    relayPort: false,
    noOpen: true,
    log: () => {
      // Keep stdout parseable for the bench port detector.
    },
  });

  console.log(`UI on http://127.0.0.1:${host.uiPort}/`);

  const stop = () => {
    host
      .close()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
