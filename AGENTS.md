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

M0, M1 and M2 (v0.2.0) are delivered here: foundation, gates, docs, the
AssemblyScript core with its A1 tests, the host-side store/vault/auth/fencing/
PTY/SSH/fake brain foundation, the loopback server and relay, the full CLI, the
`/__update` boundary and the SEA package with the real cold gate. M3a adds the
browser shell (login, config, one relay socket, 1/2/4 xterm panes, themes,
bounded reconnect) at the same version. M3b adds the live buffer,
clipboard/print, settings/CRUD drawer, generated forms, scriptlet approvals and
the updater UI. M3c adds the committed real-host browser matrix in `e2e/` and
ships v0.3.0. v0.3.1 adds the GUI/CLI connection manager, the `mouse` badge and
the single-write middle-click fix. v0.3.2 closes the independent review findings
(CSRF/Host, child env, crash paths, OSC 52, forms, SEA/SSH, sessions, vault,
core and CLI hardening). M4 (real Positronic adapter, explicit SSH
host-key trust UX, persistent sessions and federation) is the next plan. Do
not claim M4 when only its plan exists.

## Layout

```
packages/core/        AssemblyScript zero-I/O core (ABI v1, frame/OSC/buffer/FSM)
packages/host-node/   host foundation + server + update: store, vault, auth, fence,
                     PTY, SSH, fake brain, CoreBridge, startHostServer, updater
packages/cli/         CLI (doctor, serve, hosts/groups/keys/scriptlets/buffer)
packages/*/test/      node --test suites against built artifacts
ui/                   M3a/M3b browser shell source (builds to ui/dist: xterm console)
e2e/                  M3c committed real-host Playwright matrix (sure-web-testing)
scripts/              docs, package, UI build and cold-start gates (sure-pack wrapper)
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
npm run package
npm run bench:cold
python3 e2e/run_tests.py
git config core.hooksPath githooks
```
