# Error codes

**M2 status:** `E_BUFFER_LIMIT` is the only core condition with a numeric slot
(`at_buf_error() == 1`). The core reports malformed frames, OSC sequences and
ranges as `-1`/`0`; `CoreBridge` maps those to `E_FRAME_INVALID` (a null OSC
parse is not an error). M2a implements the host security and port codes (store,
vault, auth, fence, PTY, SSH, fake brain). M2b adds the server, relay,
core-bridge, CLI and update/packaging codes below. Codes marked **reserved**
are M3–M4 contract, not current behaviour.

Every public failure carries a stable code beginning `E_`. The core has no
exception channel; it returns negative numbers or writes a numeric error slot.
The host translates those into these codes. `TermError` also carries an optional
HTTP-like `status` and a `details` object where the contract says so.

M3a adds no new `E_` code. The browser shell reuses `E_AUTH_DENIED` (including
`details.adminConfigured` on a login or session-required 401) and handles the
existing `stale`/`buffer_limit` relay codes as described below. It does not
reuse the host `E_` namespace for client-only UI errors.

M3b-1 adds `E_BUFFER_RANGE` for a live-buffer offset past the retained window,
and the browser-only `E_PASTE_MULTILINE` confirmation code. The clipboard,
print and live-buffer decisions are recorded in ADR-027.

M3b-2 adds the scriptlet run/approval codes and keeps the updater's existing
`E_UPDATE_*` surface. An approval is a 409 when it is unknown, already used or
expired; `E_CONFIRM` is a successful 202 pending state, not an error. The
approval and updater UI decisions are ADR-028 and ADR-030.

M3c adds no `E_*` code. The browser matrix asserts the existing
`E_BUFFER_LIMIT`, `E_PASTE_MULTILINE`, `E_STALE_WRITE` and
`E_UPDATE_SOURCE_CHECKOUT` paths and the Print Screen viewport fix; it does not
invent a client-only failure namespace. The matrix decision is ADR-031.

| Code | Owner | Meaning | Recovery |
| --- | --- | --- | --- |
| `E_BUFFER_LIMIT` | core (`at_buf_error() == 1`) / host (M2b-1, status 507) | The 2000-line or 1 MiB scrollback budget is exhausted; the relay reports `{type:"error",code:"buffer_limit",status:507,pane}` and the M3b-1 shell shows an error toast. | Read and clear the buffer, then append again. |
| `E_BUFFER_RANGE` | host (M3b-1, status 416) | `/api/buffer` or `/api/buffer/export` was given an `offset` beyond the retained line count. | Request `offset=0` or an offset at or below `total`; do not guess a window. |
| `E_PASTE_MULTILINE` | browser shell (M3b-1, no HTTP status) | A clipboard or PRIMARY paste contains at least one newline and has not been confirmed for this session. | Confirm the paste dialog (optionally remember it), or paste line by line. The shell never uses `alert()`. |
| `E_CORE_CLOSED` | host (M2b-1, status 500) | A `CoreBridge` call ran after `close()`. | Open a new bridge; never reuse a closed one. |
| `E_CORE_MEMORY` | host (M2b-1, status 500) | The core's linear memory could not grow, or an export returned an out-of-bounds range. | Restart the host; treat the core as failed. |
| `E_PANE_NOT_FOUND` | host (M2b-1, status 404) | The requested pane id is not live on this host. | List `/api/panes`; do not reuse a closed pane id. |
| `E_PANE_KIND` | host (M2b-1, status 400) | A pane request used a kind other than `local` or `ssh`. | Correct the request. |
| `E_PANE_LIMIT` | host (M2b-1, status 409) | The one-byte pane id space (255 live panes) is exhausted. | Close a pane before creating another. |
| `E_SCRIPTLET_NOT_FOUND` | host (M3b-2, status 404) | A run or delete referenced a scriptlet id that is not in the store. | List `/api/scriptlets`; do not reuse a removed id. |
| `E_SCRIPTLET_MODE` | host (M3b-2, status 400) | A scriptlet create used a mode other than `semi-auto` or `auto`. | Choose `semi-auto` for an approval prompt or `auto` for an immediate write. |
| `E_APPROVAL_NOT_FOUND` | host (M3b-2, status 409) | An approval id is unknown, was already approved/denied, or has passed its five-minute TTL. | Refresh `/api/approvals`; request a new semi-auto run. Never retry the body blindly. |
| `E_APPROVAL_LIMIT` | host (M3b-2, status 429) | The in-memory approval queue reached its 128 pending cap. | Approve or deny a pending run before creating another. |
| `E_HOST_NOT_FOUND` | host (M2b-1, status 404) | An SSH pane or a delete referenced a host id that is not in the store. | Create or list hosts first. |
| `E_HTTP_BODY` | host (M2b-1, status 400/413) | A JSON body is malformed, not an object, has a bad field type or exceeds 1 MiB. | Correct the body; never retry with credentials in the URL. |
| `E_HTTP_NOT_FOUND` | host (M2b-1, status 404) | No API route matches the request, or a non-GET method hit `/__update`. | Check the route table in `docs/design.md`. |
| `E_HTTP_FORBIDDEN` | host (M2, status 403) | A mutating `/api/*` or `/__update` request lacks `x-sure-term: 1`, supplies a foreign Origin/Host, or uses a non-JSON body type. | Send the custom header and JSON from the local UI; never weaken the CSRF/rebinding rule. |
| `E_UPDATE_CONFIG` | host (M2) | Updates are disabled by an explicitly empty `SURE_TERM_UPDATE_URL` (or an explicitly empty `manifestUrl`). | Unset the variable to use the GitHub latest release, or set it to a manifest URL. |
| `E_UPDATE_SOURCE_CHECKOUT` | host (M2) | `apply` was requested by an executable named `node` (a source run). | Stop it and start the packaged build; a source run must not replace node. |
| `E_UPDATE_MANIFEST` | updater helper (M2) | The manifest fetch failed, is malformed, or has no asset for this platform. | Fix the release manifest; the running build is unchanged. |
| `E_UPDATE_BUSY` | host (M3, status 409) | Another download/apply is already in flight. | Wait for the current update operation to finish. |
| `E_VAULT_RATE_LIMIT` | host (M2, status 429) | Vault unlock was retried too many times in the backoff window. | Wait briefly; unlock uses the configured passphrase. |
| `E_UPDATE_DOWNLOAD` | updater helper (M2) | The payload could not be fetched or written. | Retry later; a partial `.part` file is removed. |
| `E_UPDATE_CHECKSUM` | updater helper (M2) | The downloaded sha256/size does not match the manifest. | Reject the payload; the partial file is removed and nothing executes. |
| `E_UPDATE_INSECURE_URL` | updater helper (M2) | The manifest or payload URL is plain HTTP outside loopback. | Serve updates over HTTPS; loopback HTTP is test-only. |
| `E_UPDATE_APPLY` | updater helper (M2) | The verified helper could not be spawned or the update failed. | Keep the current build; report without credentials. |
| `E_UPDATE_SWAP` | updater helper (M2) | `apply-update` could not rename the target (backup path included). | Restore the `.old` build beside the target and retry. |
| `E_UPDATE_INVALID_PID` | updater helper (M2) | `apply-update` was given a pid that is not a positive integer. | Re-run with the updating process's pid. |
| `E_UPDATE_WAIT_TIMEOUT` | updater helper (M2) | The process did not exit within the swap wait window. | Stop it, then start the new build manually. |
| `E_HOST_INTERNAL` | host (M2b-1, status 500) | An unexpected server failure was caught without a stable code. | Report the request; the generic message never includes a secret. |
| `E_FRAME_INVALID` | core / host (M2b-1, status 400) | A frame header is truncated, has an unknown kind, an impossible length or failed a resize/group round-trip. | Drop the frame; do not interpret its payload. |
| `E_OSC_INVALID` | core / host | An OSC 133/52 sequence has no terminator, a bad selector or invalid base64. | Ignore the sequence; keep the previous clipboard value. |
| `E_ABI_MISMATCH` | host (M2b-1) | The wasm module does not implement `sure_*` ABI v1, cannot instantiate or does not export memory. | Rebuild the core; never guess. |
| `E_IMPORT_FORBIDDEN` | build | `core.wasm` imports a symbol other than `env.abort`. | Remove the import from the core. |
| `E_INIT_FAILED` | host (M2b-1) | `sure_init` returned non-zero while `CoreBridge` mounted the module. | Abort the launch and report the code. |
| `E_DOCS_STALE` | `scripts/verify-docs.mjs` | A source or manifest change lacks its mapped document, a doc is orphaned, or a README/plan status banner disagrees with `package.json`. | Update the mapped document or banner in the same commit. |
| `E_BENCH_FAILED` | `scripts/bench-cold.mjs` | Packaging or measurement failed before a median was produced. | Fix the binary/gate; never raise the budget silently. |
| `E_BENCH_BUDGET` | bench (helper) | The cold-start median exceeds 350 ms. | Investigate the regression; the budget is not adjustable. |
| `E_STORE_OPEN` | host (M2a) | The store directory/database cannot be opened, or `user_version` is newer than this host. | Fix permissions/path; migrate with a newer host, never downgrade in place. |
| `E_STORE_INVALID` | host (M2a) | A store call has an invalid identifier, port or value, or references a missing group/host. | Correct the input; the row is unchanged. |
| `E_STORE_CONFLICT` | host (M2a) | A unique name already exists (host, group or scriptlet membership). | Choose another name or reuse the existing row. |
| `E_STORE_CLOSED` | host (M2a) | A store operation ran after `close()`. | Reopen the store; do not reuse the handle. |
| `E_VAULT_LOCKED` | host (M2a) | An operation needs an unlocked vault. | Prompt to unlock; keep the terminal usable. |
| `E_VAULT_DECRYPT` | host (M2a) | The passphrase is wrong, or a salt/verifier/record is missing, malformed or tampered with. | Leave the vault locked; do not fall back to plaintext or retry the record. |
| `E_AUTH_DENIED` | host (M2a/M2, status 401) | Login failed, or an HTTP/WebSocket/`/__update` request has no live session cookie. | Ask for credentials again; never log them. A relay/update Origin mismatch is a plain 403, not this code. |
| `E_AUTH_CONFIG` | host (M2a) | The local-admin bootstrap is incomplete or violates the password policy. | Fix `SURE_TERM_ADMIN_*` for dev/test; never weaken the policy. |
| `E_STALE_WRITE` | host (M2a, status 409) | A pane write is a duplicate, older, gapped or invalid sequence. The relay reports `{type:"error",code:"stale",pane,expected,got}`; `expected`/`got` are also in `details`. | Resynchronise from `expected`; do not apply the write. The M3a shell resyncs and retries once, then reports the loss. |
| `E_PTY_UNAVAILABLE` | host (M2a) | Neither the packaged/source `node-pty` nor a usable `script` fallback is available, or the platform path is unsupported. | Report the capability gap; do not emulate a PTY. |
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
| `E_SESSION_NOT_FOUND` | host (M4, status 404) | A session id or pane id does not resolve to a live session. | List sessions and retry with a current id. |
| `E_SESSION_LIMIT` | host (M4, status 429) | The detached-session or pane table cap was reached. | Kill an old detached session or raise `session.maxDetachedSessions`. |
| `E_SESSION_EXITED` | host (M4, status 409) | A write/send targeted a session whose child has exited. | Inspect the screen and start a new session. |
| `E_SESSION_TIMEOUT` | host (M4, status 408) | `session wait` reached its timeout. | Read the returned screen snapshot and retry with a longer timeout if appropriate. |
| `E_SESSION_PATTERN` | host (M4, status 400) | A `session wait` regex was invalid, too long, or exceeded the `vm` CPU bound. | Use a shorter/simpler pattern or literal matching. |
| `E_BUFFER_ALT_SCREEN` | host (M4, status 409) | `buffer clear` or `screen?ansi=1` was requested while an alternate-screen app is active. | Exit the TUI first, or request plain `view=screen` lines. |
| `E_PTY_NOT_RESIZABLE` | host (M4, status 409) | A geometry size change targeted a non-resizable `script` fallback. | Change font scale only, or restart on a resizable PTY. |
| `E_SETTING_INVALID` | host (M4, status 400) | A host setting is unknown or outside its documented range. | Read `GET /api/settings` and use the allowed range/enum. |
| `E_HOST_NOT_RUNNING` | CLI (M4, exit 1) | No live `host.runtime.json` was found, or its PID is dead. | Start `sure-agent-term serve --ui`. |
| `E_HOST_UNRESPONSIVE` | CLI (M4, exit 1) | The runtime PID is alive but the authenticated 250 ms probe failed. | Stop the stuck host and restart it; files are not unlinked while the PID lives. |
| `E_HOST_ALREADY_RUNNING` | host (M4, status 409) | Another host owns the same `SURE_TERM_HOME`. | Stop it or use a separate `SURE_TERM_HOME`. |
| `E_CLI_UNSUPPORTED` | CLI (M2) | A requested subcommand is unknown, or `serve`/`host connect` was requested inside the one-shot `--agent` envelope. | Print the supported surface; exit 2. |
| `E_CLI_USAGE` | CLI (M2, exit 2) | A verb is missing required positionals, an option is unknown, or a value is malformed. | Correct the invocation. |
| `E_CLI_INPUT` | CLI (M2) | Required stdin (passphrase, key value, body) is missing or stdin is a TTY with no prompt available. | Pipe the value or set `SURE_TERM_VAULT_PASSPHRASE`; agent mode passes it in JSON. |
| `E_CLI_IO` | CLI (M2) | A capture/body/output file could not be read or written. | Check the path and permissions. |
| `E_CLI_UI` | CLI (M2) | `serve --ui` found no `ui/index.html` in the selected directory. | Pass `--ui-dir`, set `SURE_TERM_UI_DIR`, or run from the repository root. |
| `E_CLI_AGENT` | CLI (M2, exit 2) | `--agent` is not a JSON object with a string `command`, or extra arguments were supplied. | Send one envelope and nothing else. |
| `E_CLI_FAILED` | CLI (M2) | A delegated helper verb (for example `apply-update`) returned non-zero. | Keep the current build; read the helper's own message. |
| `E_PACKAGE_INPUT` | `sure-pack` (M2) | An entry/UI/core input is missing, the UI has no `index.html`, or a config field is invalid. | Run `npm run build` first and fix the path. |
| `E_PACKAGE_BUILD` | `sure-pack` (M2) | The esbuild bundle, SEA blob or postject injection failed. | Fix the build error; never ship a partial executable. |

OSC 133 exit codes outside the signed 32-bit range are reported as `-1`
(`E_OSC_INVALID` is reserved for malformed OSC 52 payloads; an out-of-range exit
code is not a crash).

A 20-digit OSC 133 exit code is rejected as `-1`; the digit loop enforces
the signed 32-bit ceiling before the `i64` accumulator can wrap.
