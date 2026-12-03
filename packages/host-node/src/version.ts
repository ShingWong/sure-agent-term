// SPDX-License-Identifier: MIT
// The single runtime version constant for the host, CLI and updater. It is a
// constant, not a package.json import: a packaged SEA has no package.json.
// `packages/cli/test/cli.test.mjs` asserts it equals the root manifest version
// so the two cannot drift silently.

export const TERM_APP_NAME = "sure-agent-term";

/** Product version; v0.3.13 fixes short-viewport settings containment; the SEA still embeds node-pty. */
export const TERM_VERSION = "0.3.13";

/** The build stamp written by `sure-pack`; empty for a source checkout. */
export function currentBuild(env: NodeJS.ProcessEnv = process.env): string {
  const value = env.SURE_TERM_BUILD;
  return typeof value === "string" ? value.trim() : "";
}

/** `0.3.13` or `0.3.13 (build <stamp>)`. Never includes a path or secret. */
export function versionLine(env: NodeJS.ProcessEnv = process.env): string {
  const build = currentBuild(env);
  return build.length > 0 ? `${TERM_VERSION} (build ${build})` : TERM_VERSION;
}
