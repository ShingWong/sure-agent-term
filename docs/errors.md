# Error codes

**M1 status:** `E_BUFFER_LIMIT` is the only core condition with a numeric slot
(`at_buf_error() == 1`). The core reports malformed frames, OSC sequences and
ranges as `-1`/`0`; the host maps those to `E_FRAME_INVALID`/`E_OSC_INVALID`
when it has enough context. The codes marked **reserved** below are M2–M4
contract, not M1 behaviour.

Every public failure carries a stable code beginning `E_`. The core has no
exception channel; it returns negative numbers or writes a numeric error slot.
The host translates those into these codes. Codes marked **reserved** are part
of the M2–M4 contract but have no implementation yet.

| Code | Owner | Meaning | Recovery |
| --- | --- | --- | --- |
| `E_BUFFER_LIMIT` | core (`at_buf_error() == 1`) | The 2000-line or 1 MiB scrollback budget is exhausted. | Read and clear the buffer, then append again. |
| `E_FRAME_INVALID` | core / host | A frame header is truncated, has an unknown kind or an impossible length. | Drop the frame; do not interpret its payload. |
| `E_OSC_INVALID` | core / host | An OSC 133/52 sequence has no terminator, a bad selector or invalid base64. | Ignore the sequence; keep the previous clipboard value. |
| `E_ABI_MISMATCH` | host | The wasm module does not implement `sure_*` ABI v1. | Rebuild the core; never guess. |
| `E_IMPORT_FORBIDDEN` | build | `core.wasm` imports a symbol other than `env.abort`. | Remove the import from the core. |
| `E_INIT_FAILED` | host | `sure_init` returned non-zero. | Abort the launch and report the code. |
| `E_DOCS_STALE` | `scripts/verify-docs.mjs` | A source or manifest change lacks its mapped document, or a doc is orphaned. | Update the mapped document in the same commit. |
| `E_BENCH_FAILED` | `scripts/bench-cold.mjs` | Packaging or measurement failed before a median was produced. | Fix the fixture; never raise the budget silently. |
| `E_BENCH_BUDGET` | bench (helper) | The cold-start median exceeds 350 ms. | Investigate the regression; the budget is not adjustable. |
| `E_PTY_UNAVAILABLE` | host (M2) | Neither `node-pty` nor a usable `script` fallback is available. | Report the capability gap; do not emulate a PTY. |
| `E_PTY_EXIT` | host (M2) | The child exited without a readable status. | Mark the pane dead and keep the scrollback. |
| `E_SSH_AUTH` | host (M2) | SSH authentication failed. | Ask for credentials again; never log them. |
| `E_SSH_HOST_KEY` | host (M2) | The host key is unknown or changed. | Require explicit trust before reconnecting. |
| `E_VAULT_LOCKED` | host (M2) | An operation needs an unlocked vault. | Prompt to unlock; keep the terminal usable. |
| `E_VAULT_DECRYPT` | host (M2) | A vault record failed authentication/decryption. | Refuse the record; do not fall back to plaintext. |
| `E_BRAIN_UNAVAILABLE` | host (M2) | No brain adapter is configured or reachable. | Continue without federation. |
| `E_BRAIN_INVALID` | host (M2) | A brain response has the wrong shape. | Drop the response and log a redacted diagnostic. |
| `E_HOST_BIND` | host (M2) | The loopback server could not bind. | Choose another port; report the address. |
| `E_CLI_UNSUPPORTED` | CLI (M2+) | A requested subcommand is not implemented in this build. | Print the supported surface; exit non-zero. |
