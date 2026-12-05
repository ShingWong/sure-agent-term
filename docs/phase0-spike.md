<!-- SPDX-License-Identifier: MIT -->
# Phase 0 spike — headless emulator, backpressure and SEA

**Date:** 2026-12-05  
**Spike branch:** `spike/phase0-headless` (throwaway)  
**Spike commits:** `45a7a26`, `26c678f`  
**Host:** Linux x64, Node `v22.23.5`  
**Packages:** `@xterm/headless@6.0.0`, `@xterm/addon-serialize@0.14.0`, `@xterm/xterm@6.0.0`, `node-pty@1.1.0`  
**Baseline:** `sure-agent-term@0.3.15`, binary `127,012,032 B`

---

## Verdict

**GO for Order 2.**

All revised Phase 0 gates pass at their stated p95 thresholds. One caveat is recorded for implementation: the **first** mid-flood snapshot measured `46.6 ms` (real PTY) and `55.8 ms` (exact mock), while the 10-run p95 is `41.3 ms`. Order 2 should treat the 50 ms target as a p95 budget and either warm the serializer or accept a one-off first-attach overshoot.

| Gate | Result |
|---|---|
| Exact 50 MiB mock, snapshot barrier, no duplicate/gap/reorder | **PASS** |
| Real PTY 50 MB flood, `vim`/alt-screen flush | **PASS** |
| Watermarked backpressure | **PASS** — 205 pauses / 205 resumes |
| Event-loop jitter p95 `< 50 ms` | **PASS** — `10.84 ms` |
| Memory `(heapUsed + external) <= 8 MB/session` | **PASS** — `3.33 MB/session` at 16 idle sessions |
| Snapshot p95 `< 50 ms` over 10 runs | **PASS** — `41.3 ms` plain, `41.2 ms` colored |
| Colored snapshot measured raw + wire size | **PASS** — `218,846 B` raw / `291,796 B` base64 |
| Truncation ladder above 4 MiB raw | **PASS** — full `4,416,870 B` → 500-line `57,753 B` |
| `tmux` mouse / `Ctrl+B` / OSC 52 | **PASS** — tmux 3.4, mouse `drag`, detach works, no OSC leak |
| Cursor `?25l` parser hook across split chunks | **PASS** |
| `view=screen` uses `viewportY` | **PASS** — line 0 `VIEW_1`, visible top `VIEW_78` |
| SEA size + cold start `<= 350 ms` | **PASS** — `+327,680 B`, median `210.3 ms` |

---

## 1. Exact 50 MiB deterministic mock barrier

A deterministic byte stream of exactly `52,428,800 B` was fed into a `80×24`, `scrollback: 2000` headless terminal. At `26,214,400 B` (25 MiB) the source stopped, the emulator drained, the snapshot was taken, a fresh client terminal was seeded with it, and only post-barrier chunks were replayed.

| Measurement | Result |
|---|---:|
| Total bytes | `52,428,800 B` (exactly 50 MiB) |
| Expected stream SHA-256 | `7f6e4dd3d7edeac5ece4cb6db49692c06d69d8e172817da97bbe8257ebf1cfe0` |
| Barrier offset | `26,214,400 B` |
| Snapshot time | `55.82 ms` (first snapshot, one-off) |
| Snapshot bytes | `79,113 B` |
| Compare offset | `28,311,552 B` |
| Screen equal at compare | **yes** |
| Normal buffer equal at compare | **yes** |
| Screen equal at end | **yes** |
| Normal buffer equal at end | **yes** |
| Final normal lines (host/client) | `2024 / 2024` |

This is the strongest byte-integrity check: a duplicated, dropped or reordered chunk at the barrier changes the final screen or scrollback hash.

---

## 2. Real PTY flood and backpressure

A real `node-pty` `/bin/sh` produced a 50 MB line-numbered flood. The raw PTY path delivered small chunks, so its maximum pending queue was only `38,545 B`; the 256 KiB watermark was not reached. A second 50 MB run coalesced the stream into a bounded queue to exercise the watermark deliberately.

### Real PTY / barrier run

| Measurement | Result |
|---|---:|
| Total bytes | `52,000,016 B` |
| Flood completed | yes |
| Barrier attach offset | `26,222,365 B` |
| Snapshot at attach | `46.55 ms` |
| Snapshot raw / base64 | `131,495 B` / `175,328 B` |
| Compare offset | `28,337,723 B` |
| Screen equal at compare | **yes** |
| Normal buffer equal at compare | **yes** |
| Jitter p50 / p95 / max | `10.05 / 11.41 / 101.19 ms` |
| Flood RSS delta | `40.3 MB` |

The `101 ms` maximum is the synchronous snapshot/GC window, not steady-state parsing; the p95 gate (`11.41 ms`) passes.

### Coalesced backpressure run

| Measurement | Result |
|---|---:|
| Total bytes | `52,000,016 B` |
| Pauses / resumes | **205 / 205** |
| Backpressure triggered | **yes** |
| Max queued bytes | `276,967 B` (~270 KiB) |
| Jitter p50 / p95 / max | `10.19 / 10.84 / 16.84 ms` |

This proves `pause()`/`resume()` works under sustained flood. Order 2 should add the real `PtyHandle.pause()`/`resume()` methods; the spike used a coalesced queue and a PTY-only shim.

---

## 3. Snapshot size, latency and truncation ladder

Two 2000-line terminals, 10 serializations each:

| Case | p50 | p95 | max | Raw bytes |
|---|---:|---:|---:|---:|
| Plain text | `22.3 ms` | `41.3 ms` | `41.3 ms` | `146,000 B` |
| 24-bit colored | `28.7 ms` | `41.2 ms` | `41.2 ms` | `220,846 B` |

The large colored snapshot measured `218,846 B` raw and `291,796 B` base64. It is under the `4 MiB` hard cap and under `256 KiB` raw, but **over `256 KiB` on the wire**. Chunk by base64/JSON size, not raw size.

### Truncation ladder

A 40,000-line colored terminal produced a full snapshot of `4,416,870 B` raw (`5,889,160 B` base64), over the 4 MiB raw cap. The ladder retried with `scrollback: 500`, producing `57,753 B` raw (`77,004 B` base64). The selected stage was `scrollback-500`, `truncated: true`, and the result stayed under the cap. The viewport-only (`scrollback: 0`) step is available if 500 lines is still too large.

---

## 4. Alt-screen, `vim`, `tmux` and OSC 52

`vim -u NONE -N -n`, sent `ihello from vim`, exited with `:q!`:

| Check | Result |
|---|---|
| Active buffer after exit | `normal` |
| `BEFORE_VIM_1` / `BEFORE_VIM_20` | present / present |
| `AFTER_VIM` | present |
| Vim text in normal buffer | **no** |
| `~` screen lines in normal buffer | **no** |
| Alt-screen marker in normal snapshot | **no** |
| `?1047h`/`?1047l` variant clean | yes |
| `?47h`/`?47l` variant clean | yes |

tmux 3.4 with `set -g mouse on`:

| Check | Result |
|---|---|
| Outer buffer | `alternate` while tmux runs |
| Mouse tracking | `drag` (`?1000h` + motion/SGR family) |
| `Ctrl+B` prefix detach | works; returns to normal buffer |
| tmux screen left in normal buffer | **no** |
| Raw `?1000h` / `?1000l` | `vt200` / `none` |
| Raw `?1006h` | accepted, remains `vt200` |
| Raw `?2004h` | bracketed paste enabled |
| OSC 52 payload visible in scrollback | **no leak** |
| `Ctrl+B` visible as a control character | **no** |

---

## 5. Cursor visibility and `view=screen`

Using xterm's official parser hook:

```ts
terminal.parser.registerCsiHandler({ prefix: '?', final: 'h' }, ...)
terminal.parser.registerCsiHandler({ prefix: '?', final: 'l' }, ...)
```

`?25l` split as `"\x1b[?2"` + `"5l"` was tracked as `l`; `?25h` tracked as `h`. The serializer itself emitted neither hide nor show, so Order 2 must append `\x1b[?25l` to the snapshot when the tracked state is hidden.

`view=screen` on 100 lines in a 24-row terminal:

| Read | Value |
|---|---|
| `buffer.active.baseY` | `77` |
| `buffer.active.viewportY` | `77` |
| `getLine(0)` | `VIEW_1` |
| `getLine(viewportY)` | `VIEW_78` |

Order 2 must read `viewportY + y`, never `getLine(y)` from zero.

---

## 6. Per-session memory

Isolated child processes with a full 2000-line scrollback:

| Sessions | RSS | Heap used | External |
|---|---:|---:|---:|
| 1 | `62,242,816 B` | `5,874,184 B` | `3,814,176 B` |
| 16 | `126,525,440 B` | `19,005,968 B` | `40,560,252 B` |
| Marginal per session | `4,285,508 B` (~4.1 MiB) | — | — |
| `heapUsed + external` per session | **`3,325,191 B`** (~3.17 MiB) | — | — |

The `8 MB/session` budget passes with margin.

---

## 7. SEA bundle and cold start

The headless packages were loaded through an async loader called from the first `addPane` (spike shim), never from the CLI top-level.

| Metric | Baseline | Headless |
|---|---:|---:|
| Binary size | `127,012,032 B` | `127,339,712 B` |
| Delta | — | `+327,680 B` (`+320 KiB`, `+0.26%`) |
| Cold-start median | `203.7 ms` | `210.3 ms` |
| Budget | `350 ms` | `350 ms` |
| Result | PASS | PASS |

The delta is exactly `327,680 B` across two headless builds. The UI content hash varies between builds, so the measured delta is treated as an upper bound for the headless emulator + serializer; the delta itself is constant.

---

## 8. Constraints locked for Order 2

- `@xterm/headless` is CommonJS at runtime. Use default import / `createRequire`; never `import { Terminal } from "@xterm/headless"` in unbundled Node ESM.
- `@xterm/addon-serialize` requires `allowProposedApi: true`.
- Pin `@xterm/headless@6.0.0` and `@xterm/addon-serialize@0.14.0`.
- Snapshot barrier: pause source → drain `emulator.write` → `barrierSeq = outputSeq` → serialize → replay only `seq > barrierSeq` → resume.
- Chunk on wire size; the colored 2000-line snapshot is `285 KiB` base64 even though it is `214 KiB` raw.
- Truncate with `scrollback: 500` then `scrollback: 0`, always setting `truncated: true`.
- Track `?25l`/`?25h` with the parser hook and append `?25l` to hidden snapshots.
- Use `buffer.active.viewportY` for `view=screen`.

---

## 9. Reproduction

On the throwaway `spike/phase0-headless` branch:

```sh
npm install --save-exact @xterm/headless@6.0.0 @xterm/addon-serialize@0.14.0
node scripts/spike-headless.mjs
node scripts/spike-headless-extra.mjs
node scripts/package.mjs --out /tmp/opencode/sure-agent-term-headless
node scripts/bench-cold.mjs --binary /tmp/opencode/sure-agent-term-headless
```

The spike-only `spike-headless-loader.ts` and the CLI/server environment hook are discarded after this report; Order 2 replaces them with the real `SessionManager` loader.
