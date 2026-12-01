# Error codes

**M2b-1 status:** `E_BUFFER_LIMIT` is the only core condition with a numeric
slot (`at_buf_error() == 1`). The core reports malformed frames, OSC sequences
and ranges as `-1`/`0`; `CoreBridge` maps those to `E_FRAME_INVALID` (a null
OSC parse is not an error). M2a implements the host security and port codes
(store, vault, auth, fence, PTY, SSH, fake brain). M2b-1 adds the server, relay
and core-bridge codes below. Codes marked **reserved** are M2b-2–M4 contract,
not current behaviour.

Every public failure carries a stable code beginning `E_`. The core has no
exception channel; it returns negative numbers or writes a numeric error slot.
The host translates those into these codes. `TermError` also carries an optional
HTTP-like `status` and a `details` object where the contract says so.

| Code | Owner | Meaning | Recovery |
| --- | --- | --- | --- |
| `E_BUFFER_LIMIT` | core (`at_buf_error() == 1`) / host (M2b-1, status 507) | The 2000-line or 1 MiB scrollback budget is exhausted; the relay reports `{type:"error",code:"buffer_limit",status:507}`. | Read and clear the buffer, then append again. |
| `E_CORE_CLOSED` | host (M2b-1, status 500) | A `CoreBridge` call ran after `close()`. | Open a new bridge; never reuse a closed one. |
| `E_CORE_MEMORY` | host (M2b-1, status 500) | The core's linear memory could not grow, or an export returned an out-of-bounds range. | Restart the host; treat the core as failed. |
| `E_PANE_NOT_FOUND` | host (M2b-1, status 404) | The requested pane id is not live on this host. | List `/api/panes`; do not reuse a closed pane id. |
| `E_PANE_KIND` | host (M2b-1, status 400) | A pane request used a kind other than `local` or `ssh`. | Correct the request. |
| `E_PANE_LIMIT` | host (M2b-1, status 409) | The one-byte pane id space (255 live panes) is exhausted. | Close a pane before creating another. |
| `E_HOST_NOT_FOUND` | host (M2b-1, status 404) | An SSH pane or a delete referenced a host id that is not in the store. | Create or list hosts first. |
| `E_HTTP_BODY` | host (M2b-1, status 400/413) | A JSON body is malformed, not an object, has a bad field type or exceeds 1 MiB. | Correct the body; never retry with credentials in the URL. |
| `E_HTTP_NOT_FOUND` | host (M2b-1, status 404) | No API route matches the request. | Check the route table in `docs/design.md`. |
| `E_HOST_INTERNAL` | host (M2b-1, status 500) | An unexpected server failure was caught without a stable code. | Report the request; the generic message never includes a secret. |
| `E_FRAME_INVALID` | core / host (M2b-1, status 400) | A frame header is truncated, has an unknown kind, an impossible length or failed a resize/group round-trip. | Drop the frame; do not interpret its payload. |
| `E_OSC_INVALID` | core / host | An OSC 133/52 sequence has no terminator, a bad selector or invalid base64. | Ignore the sequence; keep the previous clipboard value. |
| `E_ABI_MISMATCH` | host (M2b-1) | The wasm module does not implement `sure_*` ABI v1, cannot instantiate or does not export memory. | Rebuild the core; never guess. |
| `E_IMPORT_FORBIDDEN` | build | `core.wasm` imports a symbol other than `env.abort`. | Remove the import from the core. |
| `E_INIT_FAILED` | host (M2b-1) | `sure_init` returned non-zero while `CoreBridge` mounted the module. | Abort the launch and report the code. |
| `E_DOCS_STALE` | `scripts/verify-docs.mjs` | A source or manifest change lacks its mapped document, or a doc is orphaned. | Update the mapped document in the same commit. |
| `E_BENCH_FAILED` | `scripts/bench-cold.mjs` | Packaging or measurement failed before a median was produced. | Fix the fixture; never raise the budget silently. |
| `E_BENCH_BUDGET` | bench (helper) | The cold-start median exceeds 350 ms. | Investigate the regression; the budget is not adjustable. |
| `E_STORE_OPEN` | host (M2a) | The store directory/database cannot be opened, or `user_version` is newer than this host. | Fix permissions/path; migrate with a newer host, never downgrade in place. |
| `E_STORE_INVALID` | host (M2a) | A store call has an invalid identifier, port or value, or references a missing group/host. | Correct the input; the row is unchanged. |
| `E_STORE_CONFLICT` | host (M2a) | A unique name already exists (host, group or scriptlet membership). | Choose another name or reuse the existing row. |
| `E_STORE_CLOSED` | host (M2a) | A store operation ran after `close()`. | Reopen the store; do not reuse the handle. |
| `E_VAULT_LOCKED` | host (M2a) | An operation needs an unlocked vault. | Prompt to unlock; keep the terminal usable. |
| `E_VAULT_DECRYPT` | host (M2a) | The passphrase is wrong, or a salt/verifier/record is missing, malformed or tampered with. | Leave the vault locked; do not fall back to plaintext or retry the record. |
| `E_AUTH_DENIED` | host (M2a/M2b-1, status 401) | Login failed, or an HTTP/WebSocket request has no live session cookie. | Ask for credentials again; never log them. A relay Origin mismatch is a plain 403, not this code. |
| `E_AUTH_CONFIG` | host (M2a) | The local-admin bootstrap is incomplete or violates the password policy. | Fix `SURE_TERM_ADMIN_*` for dev/test; never weaken the policy. |
| `E_STALE_WRITE` | host (M2a, status 409) | A pane write is a duplicate, older, gapped or invalid sequence. `expected`/`got` (also in `details`) describe the fence. | Resynchronise from `expected`; do not apply the write. |
| `E_PTY_UNAVAILABLE` | host (M2a) | Neither `node-pty` nor a usable `script` fallback is available, or the platform path is unsupported. | Report the capability gap; do not emulate a PTY. |
| `E_PTY_INVALID` | host (M2a) | A spawn or resize request has an empty command or non-positive cols/rows. | Correct the request. |
| `E_PTY_CLOSED` | host (M2a) | A write ran after the PTY exited or its stdin closed. | Stop writing; mark the pane dead. |
| `E_PTY_EXIT` | host (M2b, **reserved**) | The child exited without a readable status. | Mark the pane dead and keep the scrollback. |
| `E_SSH_AUTH` | host (M2a, status 401) | SSH authentication failed. | Ask for credentials again; never log them. |
| `E_SSH_HOST_KEY` | host (M2a, status 403/502) | The host key is unknown in strict mode or changed in accept-new mode. The M2b-1 server uses `accept-new` and an in-memory key store. | Require explicit trust before reconnecting. |
| `E_SSH_CONNECT` | host (M2a) | The SSH client could not start, connect, or open a shell. | Report the host/port and retry; do not print credentials. |
| `E_SSH_UNAVAILABLE` | host (M2a) | The `ssh2` module could not be loaded or has no `Client`. | Install the dependency; the pane stays local. |
| `E_SSH_CLOSED` | host (M2a) | A write ran after the SSH session closed. | Stop writing; mark the pane dead. |
| `E_BRAIN_UNAVAILABLE` | host (M4, **reserved**) | No brain adapter is configured or reachable. | Continue without federation. |
| `E_BRAIN_INVALID` | host (M2a) | A turn or query has the wrong shape, including a bad role or limit. | Drop the input; log only a redacted diagnostic. |
| `E_HOST_BIND` | host (M2b-1, status 500) | The loopback server could not start or the UI directory option is missing. | Choose another port/address; report the address. |
| `E_CLI_UNSUPPORTED` | CLI (M2b+, **reserved**) | A requested subcommand is not implemented in this build. | Print the supported surface; exit non-zero. |
