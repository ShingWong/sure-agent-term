# SPDX-License-Identifier: MIT

# @shing.wong/sure-agent-term-cli

The M2 command line for `sure-agent-term`. It opens the local SQLite store,
drives the loopback host server and is the entry point bundled into the
single-file SEA build. `serve --ui` now serves the M3a console shell from
`ui/dist`.

```bash
sure-agent-term --version
sure-agent-term --help
sure-agent-term doctor
sure-agent-term serve --ui [--port 8798] [--relay-port <n>] [--host 127.0.0.1]
sure-agent-term host add <name> [--kind local|ssh] [--address <addr>]
sure-agent-term host list
sure-agent-term host remove <id|name>
sure-agent-term group add|list|add-host|remove-host ...
sure-agent-term key set|list|remove ...
sure-agent-term scriptlet add|list|remove ...
sure-agent-term buffer list|export|clear ...
sure-agent-term apply-update <pid> <target> [--relaunch ...]
sure-agent-term --agent '{"command":"doctor"}'
```

## Secrets

The vault passphrase comes from `SURE_TERM_VAULT_PASSPHRASE` or
`--passphrase-stdin`. Key values and scriptlet bodies come from stdin or a
file. No passphrase, key value or token is accepted as a normal argv flag,
printed or logged; `key list` returns names and a mask only.

## M2/M3a boundary

`serve --ui` serves the M3a console shell from `ui/dist` and the binary relay
on the same `--port` by default; `--relay-port <n>` opts into a separate relay
port. The shell supports local-admin login, authenticated `GET /api/config`,
one relay socket and 1/2/4 xterm panes with themes and bounded reconnect. M3b-1 adds the
live buffer, dual clipboard and print/export; CRUD drawers, scriptlet approval
and the updater UI are M3b-2; the full Playwright matrix is M3c. The shell does
not claim those features.
`node-pty` is optional for source runs; the packaged SEA embeds its runtime JS
and platform prebuilds and extracts them under `SURE_TERM_UI_DIR`, so Windows
gets a working PTY. A missing addon falls back to POSIX `script` or reports
`E_PTY_UNAVAILABLE`.

The packed binary is produced by `npm run package` (`sure-pack.json`), and
`npm run bench:cold` measures it. The shared updater helper owns the swap;
`sure-agent-term` defaults to the GitHub latest-release manifest
(`https://github.com/ShingWong/sure-agent-term/releases/latest/download/latest.json`);
a non-empty `SURE_TERM_UPDATE_URL` overrides it and an explicit empty value
disables updates. It also owns the source-checkout refusal.
