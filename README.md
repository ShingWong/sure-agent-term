# sure-agent-term

A headless WASM terminal core, Node host, CLI and CRT console UI, built as part
of Project Sure. The terminal core is deterministic, zero-I/O AssemblyScript;
the host owns every side effect.

**Status: M0 + M1 + M2a + M2b-1.** The repository foundation, gates, docs, the
zero-I/O core with A1 tests, the host-side security/port foundation (SQLite
store, encrypted vault, local auth, write fencing, PTY, SSH and a deterministic
fake brain), and the M2b-1 loopback host server (HTTP API, cookie/Origin auth,
core bridge and binary WebSocket relay) are implemented and tested. The CLI
serve/attach verbs, `/__update`, SEA packaging and the cold-gate replacement
(M2b-2), the xterm UI (M3), real federation (M4) and Playwright E2E are not
implemented yet.

## Packages

| Package | Status | Purpose |
| --- | --- | --- |
| `@shing.wong/sure-agent-term-core` | M1 | AssemblyScript core: frame codec, OSC 133/52, bounded output buffer, scriptlet FSM, `sure_*` ABI v1 |
| `@shing.wong/sure-agent-term-host-node` | M2a + M2b-1 | `TermStore`, `Vault`, `TermAuth`, `WriteFence`, `createPtyPort`, `createSshPort`, `FakeBrain`, `CoreBridge` and `startHostServer` (HTTP + WebSocket relay) |
| `@shing.wong/sure-agent-term-cli` | skeleton | `--version` only; no server or PTY |

`ui/` contains the M3 plan only. `bench/` is a deliberately tiny loopback app
that proves the cold-start gate infrastructure; M2b replaces it with the real
CLI.

## Quick start

```bash
npm install
npm run build
npm test
npm run verify:docs
npm run bench:cold
```

The cold-start gate packages `bench/` with `sure-pack`, runs the binary five
times, requires a first response body over 1 KiB and a median at or below
350 ms.

## Gates

- `npm run verify` — build every workspace, run the core A1 and host
  M2a/M2b-1 suites, check docs.
- `npm test` — `node --test` over `packages/core/test` and
  `packages/host-node/test` (run `npm run build` first: host tests import
  `dist`).
- `npm run verify:docs` — orphan docs plus `--base <ref>` currency mapping.
- `npm run bench:cold` — packaged cold start, replaced by the real CLI in M2b.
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
`docs/keybindings.md` and `docs/plan-agent-term.md` (M0–M4 roadmap). The
M2b-1 server routes and WebSocket protocol are recorded as ADR-016…ADR-020 in
`docs/design.md`.

## Licence

MIT. See [`LICENSE`](LICENSE).
