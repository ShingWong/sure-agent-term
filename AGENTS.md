# AGENTS.md — working on sure-agent-term

`@shing.wong/sure-agent-term` is a headless WASM terminal core, a Node host, a
CLI and a CRT console UI. This repository is the product shell; generic
components stay generic.

## Non-negotiable rules

1. **MIT only.** Every source, script, test and fixture carries
   `// SPDX-License-Identifier: MIT` (Markdown and shell use `#`). No dependency
   with a non-permissive licence.
2. **The core is zero-I/O.** `packages/core` has no Node imports, no network,
   no filesystem, no clock and no environment access. It exposes a raw WASM ABI
   and pure in-memory state machines. Host, PTY, SSH, vault and brain work
   belongs in `packages/host-node`.
3. **No product logic in generic components.** `@shing.wong/sure-wasm-helper`,
   `sure-ui`, `sure-store` and the other Sure packages must not learn terminal,
   session or agent concepts. Put adapters in this repository.
4. **Docs are part of the contract.** A change under `packages/*/src/`, to a
   package manifest or to the build/bench scripts requires the mapped document
   in `docs/` (`npm run verify:docs -- --base <ref>`). The link graph and the
   currency map are enforced by `scripts/verify-docs.mjs`.
5. **Tests before commit.** `npm run verify` and `npm run bench:cold` must
   pass. Never leave a skipped test or a fake success path; if a gate is flaky,
   make it deterministic instead of loosening it.
6. **No TODOs in shipped code.** Implement it or record the honest limit in
   `docs/design.md` and `docs/plan-agent-term.md`.
7. **No secrets, real accounts or internal paths.** Tests use `tmpdir()` and
   neutral `/data` paths. The structural scan and its pinned reusable CI gate
   are authoritative; this repository does not vendor the AGPL scanner.
8. **Session state.** Update `./session-state` after every milestone: phase,
   decisions, commands, test counts, cold median and open risks.

## Scope discipline

M0, M1 and M2a are delivered here: foundation, gates, docs, the AssemblyScript
core with its A1 tests, and the host-side store/vault/auth/fencing/PTY/SSH/fake
brain foundation. M2b (server, CLI, WebSocket relay, SEA packaging) and M3–M4
(UI, real federation, Playwright E2E) are plans and skeletons. Do not claim a
later milestone is implemented when only its skeleton exists.

## Layout

```
packages/core/        AssemblyScript zero-I/O core (ABI v1, frame/OSC/buffer/FSM)
packages/host-node/   host foundation: SQLite store, vault, auth, fence, PTY, SSH, fake brain
packages/cli/         CLI — skeleton, `--version` only
packages/*/test/      node --test suites against built artifacts
bench/                tiny loopback application used by the cold-start gate
scripts/              build, docs and bench gates
docs/                 public contract: index, design ADRs, errors, ABI, keys, plan
githooks/             pre-commit checks
```

## Conventions

- ESM, Node 22, strict TypeScript for host code, AssemblyScript raw bindings
  for the core.
- Public errors carry a stable `.code` beginning `E_`; every code is listed in
  `docs/errors.md`.
- The core reports failures as negative return codes or numeric error slots,
  not exceptions. The host translates them into `E_*` errors.
- Loopback binds to `127.0.0.1` by default. Exposing a host elsewhere is an
  explicit caller decision and a documented risk.

## Commands

```bash
npm install
npm run build
npm test
npm run verify:docs
npm run verify
npm run bench:cold
git config core.hooksPath githooks
```
