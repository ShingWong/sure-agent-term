# sure-agent-term

A headless WASM terminal core, Node host, CLI and CRT console UI, built as part
of Project Sure. The terminal core is deterministic, zero-I/O AssemblyScript;
the host owns every side effect.

**Status: M0 + M1 + M2 (v0.2.0).** The repository foundation, gates, docs, the
zero-I/O core with A1 tests, the host-side security/port foundation (SQLite
store, encrypted vault, local auth, write fencing, PTY, SSH and a deterministic
fake brain), the loopback host server (HTTP API, cookie/Origin auth, core
bridge, binary WebSocket relay), the full CLI, the `/__update` boundary and the
single-file SEA package are implemented and tested. The CRT console UI is M3
(v0.3.0); real federation and Playwright E2E are M4 (v0.4.0).

## Packages

| Package | Status | Purpose |
| --- | --- | --- |
| `@shing.wong/sure-agent-term-core` | M1 | AssemblyScript core: frame codec, OSC 133/52, bounded output buffer, scriptlet FSM, `sure_*` ABI v1 |
| `@shing.wong/sure-agent-term-host-node` | M2 | `TermStore`, `Vault`, `TermAuth`, `WriteFence`, `createPtyPort`, `createSshPort`, `FakeBrain`, `CoreBridge`, `startHostServer` and the self-update boundary |
| `@shing.wong/sure-agent-term-cli` | M2 | `serve`, `doctor`, hosts/groups, vault keys, scriptlets, the bounded buffer, the `--agent` JSON envelope and `apply-update` |

`ui/index.html` is the M2 status page: it explains that the host is running,
links `/api/health` and carries the CRT class names as placeholders. It is not
a terminal; xterm and the pane tree arrive in M3.

`dist/sure-agent-term` is the packaged single-file CLI (`npm run package`). It
embeds the core and UI, serves the status page and the relay, and carries the
same verbs as the source CLI.

## Quick start

```bash
npm install
npm run build
npm test
npm run verify:docs
npm run package
npm run bench:cold
```

Then:

```bash
node packages/cli/dist/index.js doctor
node packages/cli/dist/index.js serve --ui --port 8788 --relay-port 8797
node packages/cli/dist/index.js host add local --kind local
node packages/cli/dist/index.js --agent '{"command":"doctor"}'
```

The cold-start gate packages the real CLI with `sure-pack`, runs it five times
with `--no-open --port 0 --relay-port 0`, requires a first response body over
1 KiB and a median at or below 350 ms. The budget is never adjusted silently.

## Packaging and updates

`sure-pack.json` fixes the app name, entry (`packages/cli/src/index.ts`), UI
directory, core wasm, output path and environment names. `node-pty` is
deliberately **external**: the guarded dynamic import falls back to the POSIX
`script` PTY inside the SEA, so a missing native addon never breaks startup.
A truly bundled native `node-pty` remains a follow-up; the standalone binary
reports `script fallback (…)` in `doctor`.

There is no hardcoded product manifest URL. `serve` passes
`SURE_TERM_UPDATE_URL` to the host, which exposes authenticated
`GET /__update`, `POST /__update/download` and `POST /__update/apply`. A source
checkout (execPath is `node`) may check and download but `apply` refuses with
`E_UPDATE_SOURCE_CHECKOUT`; only the packaged build returns `restarting`.

## Gates

- `npm run verify` — build every workspace in dependency order, run the core,
  host and CLI suites, check docs.
- `npm test` — `node --test` over `packages/core/test`,
  `packages/host-node/test` and `packages/cli/test` (run `npm run build` first:
  the suites import `dist`). The CLI suite includes a real SEA package and a
  standalone smoke from a directory without the checkout.
- `npm run verify:docs` — orphan docs plus `--base <ref>` currency mapping.
- `npm run package` — `sure-pack` produces `dist/sure-agent-term`.
- `npm run bench:cold` — packages and measures the real binary.
- `.github/workflows/ci-gate.yml` — pinned reusable structural and full-history
  security gate. The private filter list is supplied by
  `SURE_SECURITY_TOKEN`; without it, only public rules run.
- `.github/workflows/ci.yml` — Node 22, `npm ci`, `npm run verify` and
  `npm run bench:cold`.

There is intentionally **no** `security:scan` npm script and no vendored copy
of the AGPL scanner. Run the external gate locally exactly as documented in
[`docs/design.md`](docs/design.md#security-and-supply-chain), or rely on the
pinned CI workflow. A local script that pretended to scan would be worse than
no script.

## Documentation

Start at [`docs/index.md`](docs/index.md). The contract documents are
`docs/abi.md` (exports and frame format), `docs/errors.md` (every `E_*` code),
`docs/keybindings.md` and `docs/plan-agent-term.md` (M0–M4 roadmap). The CLI,
packaging and update decisions are ADR-021…ADR-024 in `docs/design.md`; the
server and relay are ADR-016…ADR-020.

## Licence

MIT. See [`LICENSE`](LICENSE).
