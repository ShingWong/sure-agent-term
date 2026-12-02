# WASM ABI v1 and frame format

**Implementation status:** M1 / 0.1.0. Every export in this document exists in
`packages/core/dist/core.wasm`; the A1 suite exercises the handshake, codec,
OSC parsers, buffer and FSM. M2 may add exports but may not change these
meanings without ABI v2.

`packages/core/dist/core.wasm` is a raw-binding AssemblyScript module. It is a
reactor: the host writes bytes into linear memory, calls an export, reads the
result and owns every side effect. The module has no filesystem, network, clock
or environment access.

## Import policy

The only permitted import is `env.abort`, which the AssemblyScript runtime uses
for an unreachable abort. `packages/core/scripts/check-imports.mjs` parses the
binary import section and exits non-zero on any other module/field pair. The
import scan runs in two places:

- `npm run build -w @shing.wong/sure-agent-term-core` after `asc`; and
- the A1 test suite, which imports `scanImports()` directly.

Why: an unexpected import is an undeclared capability. The core is supposed to
be a pure function of its linear memory, so every import must be a documented,
audited exception. There is exactly one.

`@shing.wong/sure-wasm-helper` instantiates with a `sure` import namespace, so a
caller mounting this module must pass an `instantiate` hook that also supplies
`env.abort` (see the A1 handshake test). This is an AssemblyScript runtime
detail, not a product ABI dependency.

## `sure_*` exports (ABI v1)

All integers are `i32` unless stated. `ptr`/`len` name a byte range in the
module's exported `memory`.

| Export | Signature | Contract |
| --- | --- | --- |
| `sure_abi_version` | `() -> i32` | Returns `1`. |
| `sure_init` | `(ptr, len) -> i32` | Accepts an opaque UTF-8 config range. Returns `0`; `-1` for an out-of-bounds range. Config interpretation is M2. |
| `sure_effects` | `() -> i32` | Pointer to the effect JSON. M1 always returns `0` because the length is zero. |
| `sure_effects_len` | `() -> i32` | Number of effect bytes. M1 always returns `0` (idle). |
| `sure_feed` | `(kindPtr, kindLen, dataPtr, dataLen) -> i32` | Accepts an external result. Returns `0` for every well-formed unknown kind; `-1` for an out-of-bounds range. M1 has no feedback semantics. |
| `memory` | `WebAssembly.Memory` | Linear memory for all pointers. |

M1 is deliberately a handshake, not a pretend implementation. A host can
verify the version, initialise and observe an idle reactor. M2 adds effect
production and real feed handling without changing the version.

### Raw frame path versus `sure_feed`

Terminal frames are **binary bytes in the dedicated raw linear-memory region**,
not base64 inside a JSON `sure_feed` envelope. The host writes a frame at a
`ptr` it owns (the helper's scratch region at the end of memory) and calls the
frame codec with `(ptr, len)`. `sure_feed` remains the opaque result channel of
the reactor handshake: in M1 every kind is accepted and ignored. M2 will route
real PTY output through the raw frame path and reserve `sure_feed` for effect
feedback, so the core never encodes terminal bytes as base64 and never needs
I/O to receive them.

This keeps `packages/core` zero-I/O in both directions: input is already in
linear memory, output is written to a module-owned buffer that the host reads
before the next call.

### Memory and growth

- Module-owned buffers are allocated at start: 1 MiB output, 256 KiB clipboard,
  256 KiB primary selection, 1 MiB line bytes and 2000 line records.
- The host may write input anywhere in bounds. The helper writes into a scratch
  region at the end of linear memory and grows it when needed.
- Every pointer/length pair is bounds-checked against
  `memory.size() * 65536` before a read. Pointer arithmetic is overflow-checked.
- The module does not allocate after start. A host that grows memory for scratch
  therefore cannot move or overwrite module state.
- M1 does not export `sure_alloc`; the helper's whole-page scratch path is the
  documented allocator. M2 may add `sure_alloc` as an additive change.

## Low-level test exports

These are public enough to test and stable within ABI v1. A later milestone may
add exports; renaming or changing a meaning requires ABI v2.

### Frame codec

Wire format (multi-byte fields are big-endian):

```
data   : 0x00 | pane:u8 | bytes[len-2]
resize : 0x01 | pane:u8 | cols:u16be | rows:u16be    (6 bytes)
group  : 0x02 | group:u8 | bytes[len-2]
```

The three frames are exactly the forms accepted by the low-level exports
below. Frame 0x01 is six bytes; frames 0x00 and 0x02 are a two-byte header plus
an arbitrary payload. A decoder must not accept a different endianness: the
columns and rows are read big-endian even on a little-endian host.

| Export | Signature | Contract |
| --- | --- | --- |
| `at_frame_decode` | `(ptr, len) -> i32` | Returns `0` data, `1` resize, `2` group or `-1` invalid/truncated. Stores the decoded fields. |
| `at_frame_pane` | `() -> i32` | Pane id (or group id for kind `2`) of the last decoded frame, or `0`. |
| `at_frame_cols` | `() -> i32` | Resize columns, else `0`. |
| `at_frame_rows` | `() -> i32` | Resize rows, else `0`. |
| `at_frame_payload_ptr` | `() -> i32` | Payload pointer in the caller's buffer, else `0`. A resize frame has no payload, so this is `0`. |
| `at_frame_payload_len` | `() -> i32` | Payload length, else `0`. |
| `at_frame_encode_data` | `(pane, ptr, len) -> i32` | Writes `0x00` + pane + bytes to the output buffer. `0` ok, `-1` invalid. |
| `at_frame_encode_resize` | `(pane, cols, rows) -> i32` | Writes a 6-byte resize frame. |
| `at_frame_encode_group` | `(group, ptr, len) -> i32` | Writes `0x02` + group + bytes. |
| `at_out_ptr` | `() -> i32` | Output buffer pointer. |
| `at_out_len` | `() -> i32` | Bytes written by the last encoder. |

Encoders reject a pane outside `0..255`, a length beyond the 1 MiB output
buffer and an out-of-bounds input range. Decoding a data/group frame with fewer
than two bytes, a resize frame whose length is not exactly six bytes, or an
unknown kind returns `-1` and leaves the previous decoded fields untouched.

### OSC 133 (command lifecycle)

`at_osc_parse(ptr, len)` accepts a complete OSC sequence beginning with
`ESC ]` and ending with BEL (`0x07`) or ST (`ESC \`). It returns:

| Value | Meaning |
| --- | --- |
| `1` | `A` — prompt start |
| `2` | `B` — command start |
| `3` | `C` — command output start |
| `4` | `D` — command finished |
| `0` | Not an OSC 133 sequence, malformed, or unterminated |

Companion exports: `at_osc_exit_code()` (the `D` code, or `-1` when absent or
outside the signed 32-bit range; accumulation is in `i64`, so a value such as
`-21474836480` cannot wrap to `0`; the ceiling is checked after every digit so a
20-digit value cannot wrap `i64` either), `at_osc_payload_ptr()` and
`at_osc_payload_len()` (bytes after `133;X;`, empty when there is no third
field). An embedded ESC that is not the ST terminator rejects the sequence.

### OSC 52 (clipboard)

`at_osc_parse` also accepts `ESC ] 52 ; c ; <base64> BEL/ST` and the `p`
(primary selection) variant. It returns `5` for clipboard `c` and `6` for
primary `p`; `0` for an unknown selector, an unterminated sequence, invalid
base64 or an overflow.

The decoded bytes go to separate module-owned buffers. Parsing a `c` sequence
updates only the clipboard; a `p` sequence updates only the primary selection.
Decoding uses a staging buffer and copies only after the whole payload is
valid, so a valid first quartet followed by invalid bytes cannot partially
overwrite the previous value.

| Export | Signature |
| --- | --- |
| `at_clipboard_ptr` | `() -> i32` |
| `at_clipboard_len` | `() -> i32` |
| `at_primary_ptr` | `() -> i32` |
| `at_primary_len` | `() -> i32` |

### Bounded line buffer

| Export | Signature | Contract |
| --- | --- | --- |
| `at_buf_append` | `(ptr, len) -> i32` | Appends one line. `0` ok, `-1` limit (2000 lines or 1 MiB). One trailing LF and its optional CR are stripped; a bare trailing CR is preserved. |
| `at_buf_lines` | `() -> i32` | Number of stored lines. |
| `at_buf_line_ptr` | `(index) -> i32` | Pointer to a stored line, or `0` when out of range. |
| `at_buf_line_len` | `(index) -> i32` | Length of a stored line, or `0` when out of range. |
| `at_buf_clear` | `() -> void` | Removes every line and resets the error slot. |
| `at_buf_error` | `() -> i32` | `0` none, `1` `E_BUFFER_LIMIT`. |

The buffer rejects at capacity; it does not overwrite the oldest line. This is
a deliberate M1 policy (ADR-007). The `at_buf_error` slot is sticky after an
overflow until `at_buf_clear`, so a later smaller line cannot hide the failure.

### Scriptlet FSM

States: `0` idle, `1` semi-auto, `2` auto, `3` awaiting-approval.
Events: `1` start, `2` approve, `3` deny, `4` command-done, `5`
exit-nonzero, `6` reset.

| From | Event | To |
| --- | --- | --- |
| idle | start | semi-auto |
| semi-auto | command-done | awaiting-approval |
| semi-auto | exit-nonzero | awaiting-approval |
| awaiting-approval | approve | auto |
| awaiting-approval | deny | semi-auto |
| auto | command-done | auto |
| auto | exit-nonzero | semi-auto |
| any | reset | idle |
| any | anything else | unchanged |

`at_fsm_step(event)` returns the new state (`-1` for an unknown event).
`at_fsm_state()` returns the current state. The table is the contract; M3 may
render it but may not invent transitions.
