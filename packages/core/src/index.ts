// SPDX-License-Identifier: MIT
// M0 skeleton for the zero-I/O terminal core. M1 adds the frame codec, OSC
// parsers, bounded scrollback and scriptlet FSM; this file only proves the
// sure_* ABI v1 handshake and the import policy.

const ABI_VERSION: i32 = 1;

@inline
function memoryBytes(): i32 {
  return memory.size() * 65536;
}

@inline
function inBounds(ptr: i32, len: i32): bool {
  if (ptr < 0 || len < 0) return false;
  if (ptr > 0x7fffffff - len) return false;
  return ptr + len <= memoryBytes();
}

export function sure_abi_version(): i32 {
  return ABI_VERSION;
}

export function sure_init(ptr: i32, len: i32): i32 {
  return inBounds(ptr, len) ? 0 : -1;
}

export function sure_effects(): i32 {
  return 0;
}

export function sure_effects_len(): i32 {
  return 0;
}

export function sure_feed(kindPtr: i32, kindLen: i32, dataPtr: i32, dataLen: i32): i32 {
  if (!inBounds(kindPtr, kindLen) || !inBounds(dataPtr, dataLen)) return -1;
  return 0;
}
