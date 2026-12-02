// SPDX-License-Identifier: MIT
// Zero-I/O terminal core. No Node imports, no filesystem, no network, no clock,
// no environment. Every input is a byte range in linear memory and every output
// is a module-owned buffer or a numeric result.

const ABI_VERSION: i32 = 1;

const MAX_OUT: i32 = 1 << 20; // 1 MiB output frame buffer
const MAX_CLIP: i32 = 256 << 10; // 256 KiB clipboard / primary selection
const MAX_LINES: i32 = 2000;
const MAX_LINE_BYTES: i32 = 1 << 20; // 1 MiB of scrollback line bytes

const ESC: i32 = 0x1b;
const BEL: i32 = 0x07;
const OSC_INTRO: i32 = 0x5d; // ']'
const ST_FINAL: i32 = 0x5c; // '\'

// Frame kinds.
const FRAME_DATA: i32 = 0;
const FRAME_RESIZE: i32 = 1;
const FRAME_GROUP: i32 = 2;

// FSM states.
const FSM_IDLE: i32 = 0;
const FSM_SEMI_AUTO: i32 = 1;
const FSM_AUTO: i32 = 2;
const FSM_AWAITING: i32 = 3;

// FSM events.
const EV_START: i32 = 1;
const EV_APPROVE: i32 = 2;
const EV_DENY: i32 = 3;
const EV_COMMAND_DONE: i32 = 4;
const EV_EXIT_NONZERO: i32 = 5;
const EV_RESET: i32 = 6;

// Module-owned output and decode buffers. These are allocated once at start and
// never reallocated, so a host that grows memory for input cannot move them.
const out = new Uint8Array(MAX_OUT);
let outLen: i32 = 0;

let framePane: i32 = 0;
let frameCols: i32 = 0;
let frameRows: i32 = 0;
let framePayloadPtr: i32 = 0;
let framePayloadLen: i32 = 0;

let oscExitCode: i32 = -1;
let oscPayloadPtr: i32 = 0;
let oscPayloadLen: i32 = 0;
let oscContentPtr: i32 = 0;
let oscContentLen: i32 = 0;

const clipboard = new Uint8Array(MAX_CLIP);
let clipboardLen: i32 = 0;
const primary = new Uint8Array(MAX_CLIP);
let primaryLen: i32 = 0;
// Decode staging: a malformed OSC 52 must never partially overwrite the live
// selection. Only a fully validated decode is copied into clipboard/primary.
const b64Stage = new Uint8Array(MAX_CLIP);

const buf = new Uint8Array(MAX_LINE_BYTES);
const lineOffsets = new Int32Array(MAX_LINES);
const lineLengths = new Int32Array(MAX_LINES);
let lineCount: i32 = 0;
let bufUsed: i32 = 0;
let bufError: i32 = 0;

let fsmState: i32 = FSM_IDLE;

@inline
function memoryBytes(): u64 {
  return <u64>memory.size() * 65536;
}

@inline
function inBounds(ptr: i32, len: i32): bool {
  if (ptr < 0 || len < 0) return false;
  const start: u64 = <u64>ptr;
  return start + <u64>len <= memoryBytes();
}

@inline
function copyIntoOut(dstOffset: i32, srcPtr: i32, len: i32): void {
  // memmove semantics: the source can point into the same linear memory as
  // the module-owned out buffer.
  memory.copy(out.dataStart + dstOffset, srcPtr, len);
}

// ---------------------------------------------------------------------------
// Binary frame codec
// ---------------------------------------------------------------------------

export function at_frame_decode(ptr: i32, len: i32): i32 {
  if (!inBounds(ptr, len) || len < 2) return -1;
  const kind: i32 = load<u8>(ptr);
  if (kind != FRAME_DATA && kind != FRAME_RESIZE && kind != FRAME_GROUP) return -1;
  const pane: i32 = load<u8>(ptr + 1);
  if (kind == FRAME_RESIZE) {
    if (len != 6) return -1;
    const cols: i32 = (load<u8>(ptr + 2) << 8) | load<u8>(ptr + 3);
    const rows: i32 = (load<u8>(ptr + 4) << 8) | load<u8>(ptr + 5);
    framePane = pane;
    frameCols = cols;
    frameRows = rows;
    framePayloadPtr = 0;
    framePayloadLen = 0;
    return kind;
  }
  framePane = pane;
  frameCols = 0;
  frameRows = 0;
  framePayloadPtr = ptr + 2;
  framePayloadLen = len - 2;
  return kind;
}

export function at_frame_pane(): i32 {
  return framePane;
}

export function at_frame_cols(): i32 {
  return frameCols;
}

export function at_frame_rows(): i32 {
  return frameRows;
}

export function at_frame_payload_ptr(): i32 {
  return framePayloadPtr;
}

export function at_frame_payload_len(): i32 {
  return framePayloadLen;
}

export function at_frame_encode_data(pane: i32, ptr: i32, len: i32): i32 {
  if (pane < 0 || pane > 255 || len < 0 || len > MAX_OUT - 2 || !inBounds(ptr, len)) return -1;
  copyIntoOut(2, ptr, len);
  out[0] = <u8>FRAME_DATA;
  out[1] = <u8>pane;
  outLen = len + 2;
  return 0;
}

export function at_frame_encode_resize(pane: i32, cols: i32, rows: i32): i32 {
  if (pane < 0 || pane > 255 || cols < 0 || cols > 0xffff || rows < 0 || rows > 0xffff) {
    return -1;
  }
  out[0] = <u8>FRAME_RESIZE;
  out[1] = <u8>pane;
  out[2] = <u8>((cols >> 8) & 0xff);
  out[3] = <u8>(cols & 0xff);
  out[4] = <u8>((rows >> 8) & 0xff);
  out[5] = <u8>(rows & 0xff);
  outLen = 6;
  return 0;
}

export function at_frame_encode_group(group: i32, ptr: i32, len: i32): i32 {
  if (group < 0 || group > 255 || len < 0 || len > MAX_OUT - 2 || !inBounds(ptr, len)) return -1;
  copyIntoOut(2, ptr, len);
  out[0] = <u8>FRAME_GROUP;
  out[1] = <u8>group;
  outLen = len + 2;
  return 0;
}

export function at_out_ptr(): i32 {
  return <i32>out.dataStart;
}

export function at_out_len(): i32 {
  return outLen;
}

// ---------------------------------------------------------------------------
// OSC parsing
// ---------------------------------------------------------------------------

@inline
function resetOsc(): void {
  oscExitCode = -1;
  oscPayloadPtr = 0;
  oscPayloadLen = 0;
  oscContentPtr = 0;
  oscContentLen = 0;
}

@inline
function contentByte(index: i32): i32 {
  return load<u8>(oscContentPtr + index);
}

function parseExitCode(ptr: i32, len: i32): i32 {
  if (len <= 0) return -1;
  let index: i32 = 0;
  let sign: i32 = 1;
  if (load<u8>(ptr) == 0x2d) {
    sign = -1;
    index = 1;
  }
  if (index >= len) return -1;
  let value: i64 = 0;
  let digits: i32 = 0;
  while (index < len) {
    const byte: i32 = load<u8>(ptr + index);
    if (byte == 0x3b) break;
    if (byte < 0x30 || byte > 0x39) return -1;
    value = value * 10 + <i64>(byte - 0x30);
    // Reject as soon as the signed 32-bit ceiling is exceeded, before a later
    // digit can wrap the i64 accumulator back into range.
    if (value > 2147483648) return -1;
    digits += 1;
    index += 1;
  }
  if (digits == 0) return -1;
  if (sign == 1) {
    if (value > 2147483647) return -1;
    return <i32>value;
  }
  if (value > 2147483648) return -1;
  return <i32>(0 - value);
}

function parseOsc133(): i32 {
  if (oscContentLen < 5) return 0;
  if (
    contentByte(0) != 0x31 ||
    contentByte(1) != 0x33 ||
    contentByte(2) != 0x33 ||
    contentByte(3) != 0x3b
  ) {
    return 0;
  }
  const marker: i32 = contentByte(4);
  let kind: i32 = 0;
  if (marker == 0x41) kind = 1; // A
  else if (marker == 0x42) kind = 2; // B
  else if (marker == 0x43) kind = 3; // C
  else if (marker == 0x44) kind = 4; // D
  else return 0;

  let payloadStart: i32 = 5;
  if (payloadStart < oscContentLen) {
    if (contentByte(payloadStart) != 0x3b) return 0;
    payloadStart += 1;
  }
  oscExitCode = -1;
  oscPayloadPtr = oscContentPtr + payloadStart;
  oscPayloadLen = oscContentLen - payloadStart;
  if (kind == 4) {
    oscExitCode = parseExitCode(oscPayloadPtr, oscPayloadLen);
  }
  return kind;
}

@inline
function b64Value(byte: i32): i32 {
  if (byte >= 0x41 && byte <= 0x5a) return byte - 0x41; // A-Z
  if (byte >= 0x61 && byte <= 0x7a) return byte - 0x61 + 26; // a-z
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30 + 52; // 0-9
  if (byte == 0x2b) return 62; // +
  if (byte == 0x2f) return 63; // /
  if (byte == 0x3d) return -2; // '='
  return -1;
}

function decodeBase64(srcPtr: i32, srcLen: i32, dst: Uint8Array): i32 {
  if ((srcLen & 3) != 0) return -1;
  let written: i32 = 0;
  let index: i32 = 0;
  while (index < srcLen) {
    const a: i32 = b64Value(load<u8>(srcPtr + index));
    const b: i32 = b64Value(load<u8>(srcPtr + index + 1));
    const c: i32 = b64Value(load<u8>(srcPtr + index + 2));
    const d: i32 = b64Value(load<u8>(srcPtr + index + 3));
    if (a < 0 || b < 0) return -1;
    if (c == -2) {
      if (d != -2 || index + 4 != srcLen) return -1;
      if (written + 1 > dst.length) return -1;
      dst[written] = <u8>((a << 2) | (b >> 4));
      written += 1;
    } else if (d == -2) {
      if (c < 0 || index + 4 != srcLen) return -1;
      if (written + 2 > dst.length) return -1;
      dst[written] = <u8>((a << 2) | (b >> 4));
      dst[written + 1] = <u8>(((b & 0x0f) << 4) | (c >> 2));
      written += 2;
    } else {
      if (c < 0 || d < 0) return -1;
      if (written + 3 > dst.length) return -1;
      dst[written] = <u8>((a << 2) | (b >> 4));
      dst[written + 1] = <u8>(((b & 0x0f) << 4) | (c >> 2));
      dst[written + 2] = <u8>(((c & 0x03) << 6) | d);
      written += 3;
    }
    index += 4;
  }
  return written;
}

function parseOsc52(): i32 {
  if (oscContentLen < 5) return 0;
  if (contentByte(0) != 0x35 || contentByte(1) != 0x32 || contentByte(2) != 0x3b) return 0;
  if (contentByte(4) != 0x3b) return 0;
  const selector: i32 = contentByte(3);
  let target: Uint8Array;
  let which: i32 = 0;
  if (selector == 0x63) {
    target = clipboard;
    which = 5;
  } else if (selector == 0x70) {
    target = primary;
    which = 6;
  } else {
    return 0;
  }
  const dataPtr: i32 = oscContentPtr + 5;
  const dataLen: i32 = oscContentLen - 5;
  const decoded: i32 = decodeBase64(dataPtr, dataLen, b64Stage);
  if (decoded < 0) return 0;
  for (let index: i32 = 0; index < decoded; index += 1) {
    target[index] = b64Stage[index];
  }
  if (which == 5) clipboardLen = decoded;
  else primaryLen = decoded;
  oscExitCode = -1;
  oscPayloadPtr = dataPtr;
  oscPayloadLen = dataLen;
  return which;
}

export function at_osc_parse(ptr: i32, len: i32): i32 {
  resetOsc();
  if (!inBounds(ptr, len) || len < 3) return 0;
  if (load<u8>(ptr) != ESC || load<u8>(ptr + 1) != OSC_INTRO) return 0;

  let end: i32 = -1;
  let index: i32 = 2;
  while (index < len) {
    const byte: i32 = load<u8>(ptr + index);
    if (byte == BEL) {
      end = index;
      break;
    }
    if (byte == ESC) {
      if (index + 1 >= len) return 0;
      if (load<u8>(ptr + index + 1) == ST_FINAL) {
        end = index;
        break;
      }
      // An ESC inside the OSC body is not a second introducer; reject it
      // rather than treating it as content.
      return 0;
    }
    index += 1;
  }
  if (end < 0) return 0;

  oscContentPtr = ptr + 2;
  oscContentLen = end - 2;
  const kind133: i32 = parseOsc133();
  if (kind133 != 0) return kind133;
  return parseOsc52();
}

export function at_osc_exit_code(): i32 {
  return oscExitCode;
}

export function at_osc_payload_ptr(): i32 {
  return oscPayloadPtr;
}

export function at_osc_payload_len(): i32 {
  return oscPayloadLen;
}

export function at_clipboard_ptr(): i32 {
  return <i32>clipboard.dataStart;
}

export function at_clipboard_len(): i32 {
  return clipboardLen;
}

export function at_primary_ptr(): i32 {
  return <i32>primary.dataStart;
}

export function at_primary_len(): i32 {
  return primaryLen;
}

// ---------------------------------------------------------------------------
// Bounded scrollback
// ---------------------------------------------------------------------------

export function at_buf_append(ptr: i32, len: i32): i32 {
  if (!inBounds(ptr, len)) return -1;
  let length: i32 = len;
  if (length > 0 && load<u8>(ptr + length - 1) == 0x0a) {
    length -= 1;
    if (length > 0 && load<u8>(ptr + length - 1) == 0x0d) length -= 1;
  }
  if (lineCount >= MAX_LINES || length > MAX_LINE_BYTES - bufUsed) {
    bufError = 1;
    return -1;
  }
  const offset: i32 = bufUsed;
  for (let index: i32 = 0; index < length; index += 1) {
    buf[offset + index] = load<u8>(ptr + index);
  }
  lineOffsets[lineCount] = offset;
  lineLengths[lineCount] = length;
  lineCount += 1;
  bufUsed += length;
  // Once the budget is exhausted, keep reporting it until an explicit clear;
  // a later smaller line must not hide the overflow.
  return 0;
}

export function at_buf_lines(): i32 {
  return lineCount;
}

export function at_buf_line_ptr(index: i32): i32 {
  if (index < 0 || index >= lineCount) return 0;
  return <i32>buf.dataStart + lineOffsets[index];
}

export function at_buf_line_len(index: i32): i32 {
  if (index < 0 || index >= lineCount) return 0;
  return lineLengths[index];
}

export function at_buf_clear(): void {
  lineCount = 0;
  bufUsed = 0;
  bufError = 0;
}

export function at_buf_error(): i32 {
  return bufError;
}

// ---------------------------------------------------------------------------
// Scriptlet FSM
// ---------------------------------------------------------------------------

export function at_fsm_step(event: i32): i32 {
  if (event < EV_START || event > EV_RESET) return -1;
  if (event == EV_RESET) {
    fsmState = FSM_IDLE;
    return fsmState;
  }
  if (event == EV_START) {
    if (fsmState == FSM_IDLE) fsmState = FSM_SEMI_AUTO;
    return fsmState;
  }
  if (fsmState == FSM_SEMI_AUTO) {
    if (event == EV_COMMAND_DONE || event == EV_EXIT_NONZERO) fsmState = FSM_AWAITING;
    return fsmState;
  }
  if (fsmState == FSM_AWAITING) {
    if (event == EV_APPROVE) fsmState = FSM_AUTO;
    else if (event == EV_DENY) fsmState = FSM_SEMI_AUTO;
    return fsmState;
  }
  if (fsmState == FSM_AUTO) {
    if (event == EV_EXIT_NONZERO) fsmState = FSM_SEMI_AUTO;
    return fsmState;
  }
  return fsmState;
}

export function at_fsm_state(): i32 {
  return fsmState;
}

// ---------------------------------------------------------------------------
// sure_* ABI v1 handshake
// ---------------------------------------------------------------------------

export function sure_abi_version(): i32 {
  return ABI_VERSION;
}

export function sure_init(ptr: i32, len: i32): i32 {
  if (!inBounds(ptr, len)) return -1;
  // M1 accepts the opaque config range. Interpretation is M2.
  return 0;
}

export function sure_effects(): i32 {
  return 0;
}

export function sure_effects_len(): i32 {
  return 0;
}

export function sure_feed(kindPtr: i32, kindLen: i32, dataPtr: i32, dataLen: i32): i32 {
  if (!inBounds(kindPtr, kindLen) || !inBounds(dataPtr, dataLen)) return -1;
  // M1 has no feedback semantics. Unknown kinds are accepted and ignored.
  return 0;
}
