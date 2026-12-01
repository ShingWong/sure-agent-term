#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// CLI skeleton. M0/M1 exposes --version and help only. Serving, attaching,
// PTY and SSH commands are M2 and must not be faked here.

const VERSION = "0.1.0";

const USAGE = `sure-agent-term ${VERSION}

usage: sure-agent-term [--version] [--help]

M0/M1: the zero-I/O core and its tests are available; the terminal host is not.
`;

const args = process.argv.slice(2);

if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
  console.log(VERSION);
} else if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
  console.log(USAGE.trimEnd());
} else {
  console.error(
    `E_CLI_UNSUPPORTED: '${args.join(" ")}' is not available in M0/M1; only --version and --help exist`,
  );
  process.exitCode = 2;
}
