// SPDX-License-Identifier: MIT
// Smoke the packaged binary after `npm run package`.
//
// This is the gate that catches the Windows SEA regression: the executable must
// report its version and load node-pty from the assets extracted under
// SURE_TERM_UI_DIR. It deliberately does not run the full unit suite, which is
// POSIX-oriented; the release workflow runs that on Linux.

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const binary = resolve(
  process.argv[2] ?? (process.platform === "win32" ? "dist/sure-agent-term.exe" : "dist/sure-agent-term"),
);
const home = mkdtempSync(join(tmpdir(), "sure-term-smoke-"));
const env = {
  ...process.env,
  SURE_TERM_HOME: home,
  SURE_TERM_ADMIN_EMAIL: "smoke@example.com",
  SURE_TERM_ADMIN_PASSWORD: "SmokePass1",
};

try {
  const version = execFileSync(binary, ["--version"], { encoding: "utf8", env }).trim();
  if (!/^\d+\.\d+\.\d+/.test(version)) {
    console.error(`E_SMOKE_VERSION: unexpected --version output: ${JSON.stringify(version)}`);
    process.exit(1);
  }

  const doctor = execFileSync(binary, ["doctor"], { encoding: "utf8", env });
  if (!/pty:\s+node-pty/.test(doctor)) {
    console.error("E_SMOKE_PTY: the packaged binary did not load node-pty");
    console.error(doctor);
    process.exit(1);
  }

  console.log(`smoke: ${version} · pty node-pty`);
} finally {
  rmSync(home, { recursive: true, force: true });
}
