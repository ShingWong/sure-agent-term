// SPDX-License-Identifier: MIT
// CoreBridge: the only host module that touches the wasm core's linear memory.
// It mounts packages/core/dist/core.wasm through the shared helper, supplies the
// AssemblyScript `env.abort` import, and turns the core's low-level `at_*`
// exports into Buffer-returning methods.
//
// The core stays zero-I/O: every input is copied into a host-owned scratch
// region at the end of linear memory, the export is called, and every output is
// copied back out before the next call. The module-owned out/clipboard/line
// buffers are never reallocated by the host.

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { mountWasmCore, type CoreHandle } from "@shing.wong/sure-wasm-helper/wasm-loader";

import { TermError } from "./errors.js";

const MAX_FRAME_PAYLOAD = (1 << 20) - 2;
const MAX_LINE_BYTES = 1 << 20;
const DEFAULT_CORE_URL = new URL("../../core/dist/core.wasm", import.meta.url);
const CORE_PACKAGE_SPECIFIER = "@shing.wong/sure-agent-term-core/wasm";

function resolvedCorePackagePath(): string | null {
  try {
    return fileURLToPath(import.meta.resolve(CORE_PACKAGE_SPECIFIER));
  } catch {
    return null;
  }
}

/**
 * Default on-disk core path. A published install resolves the core package's
 * `./wasm` export; a monorepo checkout falls back to the relative dist path.
 */
export const defaultCoreWasmPath =
  resolvedCorePackagePath() ?? fileURLToPath(DEFAULT_CORE_URL);

/** A decoded core frame, with the payload copied out of wasm memory. */
export interface DecodedFrame {
  readonly kind: "data" | "resize" | "group";
  readonly pane: number;
  readonly cols?: number;
  readonly rows?: number;
  readonly payload: Buffer;
}

/** A normalised OSC event. `payload` is a copy, never a wasm pointer. */
export interface OscEvent {
  readonly kind: "133:A" | "133:B" | "133:C" | "133:D" | "52:c" | "52:p";
  readonly exitCode?: number;
  readonly payload?: Buffer;
}

export type CoreWasmSource = string | Uint8Array | WebAssembly.Module;

export interface CoreBridgeOptions {
  /** Path, bytes or a compiled module. Defaults to packages/core/dist/core.wasm. */
  wasm?: CoreWasmSource;
}

interface CoreExports {
  readonly memory: WebAssembly.Memory;
  at_frame_decode(ptr: number, len: number): number;
  at_frame_pane(): number;
  at_frame_cols(): number;
  at_frame_rows(): number;
  at_frame_payload_ptr(): number;
  at_frame_payload_len(): number;
  at_frame_encode_data(pane: number, ptr: number, len: number): number;
  at_frame_encode_resize(pane: number, cols: number, rows: number): number;
  at_frame_encode_group(group: number, ptr: number, len: number): number;
  at_out_ptr(): number;
  at_out_len(): number;
  at_osc_parse(ptr: number, len: number): number;
  at_osc_exit_code(): number;
  at_osc_payload_ptr(): number;
  at_osc_payload_len(): number;
  at_clipboard_ptr(): number;
  at_clipboard_len(): number;
  at_primary_ptr(): number;
  at_primary_len(): number;
  at_buf_append(ptr: number, len: number): number;
  at_buf_lines(): number;
  at_buf_line_ptr(index: number): number;
  at_buf_line_len(index: number): number;
  at_buf_clear(): void;
  at_buf_error(): number;
  sure_abi_version(): number;
}

const FRAME_KINDS = ["data", "resize", "group"] as const;
const OSC_133 = ["", "133:A", "133:B", "133:C", "133:D"] as const;
const OSC_52 = { 5: "52:c", 6: "52:p" } as const;

function abort(..._args: unknown[]): never {
  throw new Error("wasm core aborted");
}

function asBytes(value: Uint8Array | Buffer): Buffer {
  return Buffer.isBuffer(value)
    ? value
    : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

async function loadWasm(source: CoreWasmSource | undefined): Promise<CoreWasmSource> {
  if (source === undefined) return readFile(defaultCoreWasmPath);
  if (typeof source === "string") return readFile(source);
  return source;
}

/**
 * Host-owned bridge over the zero-I/O terminal core.
 *
 * One bridge owns one wasm instance. A pane owns one bridge so its scrollback
 * is independent; the server may also keep a bridge for frame validation.
 */
export class CoreBridge {
  readonly #handle: CoreHandle<WebAssembly.Instance>;
  readonly #exports: CoreExports;
  readonly #memory: WebAssembly.Memory;
  #scratchPtr = 0;
  #scratchCapacity = 0;
  #scratchMemorySize = 0;
  #closed = false;

  private constructor(handle: CoreHandle<WebAssembly.Instance>) {
    this.#handle = handle;
    this.#exports = (handle as unknown as { instance: { exports: CoreExports } }).instance
      .exports;
    this.#memory = this.#exports.memory;
    if (!(this.#memory instanceof WebAssembly.Memory)) {
      throw new TermError("E_ABI_MISMATCH", "core does not export its linear memory");
    }
    for (const name of [
      "at_frame_decode",
      "at_frame_pane",
      "at_frame_cols",
      "at_frame_rows",
      "at_frame_payload_ptr",
      "at_frame_payload_len",
      "at_frame_encode_data",
      "at_frame_encode_resize",
      "at_frame_encode_group",
      "at_out_ptr",
      "at_out_len",
      "at_osc_parse",
      "at_osc_exit_code",
      "at_osc_payload_ptr",
      "at_osc_payload_len",
      "at_clipboard_ptr",
      "at_clipboard_len",
      "at_primary_ptr",
      "at_primary_len",
      "at_buf_append",
      "at_buf_lines",
      "at_buf_line_ptr",
      "at_buf_line_len",
      "at_buf_clear",
      "at_buf_error",
    ]) {
      if (typeof (this.#exports as unknown as Record<string, unknown>)[name] !== "function") {
        throw new TermError("E_ABI_MISMATCH", `core is missing export ${name}`);
      }
    }
  }

  /** Mount the core, complete the `sure_*` handshake and return a bridge. */
  static async open(options: CoreBridgeOptions = {}): Promise<CoreBridge> {
    try {
      const wasm = await loadWasm(options.wasm);
      const handle = await mountWasmCore<WebAssembly.Instance>({
        wasmBytes: wasm,
        instantiate: async (module, imports) =>
          WebAssembly.instantiate(module, {
            ...imports,
            env: { abort },
          }),
        onEffect: () => ({}),
      });
      return new CoreBridge(handle);
    } catch (error) {
      if (error instanceof TermError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      const code = /ABI|import|instantiate/i.test(message) ? "E_ABI_MISMATCH" : "E_INIT_FAILED";
      throw new TermError(code, "the terminal core could not be mounted", { cause: error });
    }
  }

  /** ABI version reported during the mount handshake. */
  get abiVersion(): number | string {
    return this.#handle.abiVersion;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Copy `bytes` into the end of linear memory and return the range. */
  #write(bytes: Uint8Array): { ptr: number; len: number } {
    if (bytes.length === 0) return { ptr: 0, len: 0 };
    const memory = this.#memory;
    const currentSize = memory.buffer.byteLength;
    // Re-anchor only if something else grew memory; otherwise extend the
    // existing scratch by the delta instead of abandoning whole page runs.
    if (this.#scratchPtr === 0 || this.#scratchMemorySize !== currentSize) {
      this.#scratchPtr = currentSize;
      this.#scratchCapacity = 0;
    }
    if (this.#scratchCapacity < bytes.length) {
      const extra = bytes.length - this.#scratchCapacity;
      const pages = Math.max(1, Math.ceil(extra / 65536));
      try {
        memory.grow(pages);
      } catch (error) {
        throw new TermError("E_CORE_MEMORY", "the core could not grow its input region", {
          cause: error,
        });
      }
      this.#scratchCapacity += pages * 65536;
      this.#scratchMemorySize = memory.buffer.byteLength;
    }
    new Uint8Array(memory.buffer, this.#scratchPtr, bytes.length).set(bytes);
    return { ptr: this.#scratchPtr, len: bytes.length };
  }

  #read(ptr: number, len: number): Buffer {
    if (ptr < 0 || len < 0 || ptr + len > this.#memory.buffer.byteLength) {
      throw new TermError("E_CORE_MEMORY", "the core returned an out-of-bounds range");
    }
    return Buffer.from(new Uint8Array(this.#memory.buffer, ptr, len));
  }

  #out(): Buffer {
    return this.#read(this.#exports.at_out_ptr(), this.#exports.at_out_len());
  }

  #live(): CoreExports {
    if (this.#closed) {
      throw new TermError("E_CORE_CLOSED", "the core bridge is closed");
    }
    return this.#exports;
  }

  /** Encode `0x00 pane bytes` through the core encoder. */
  encodeData(pane: number, bytes: Uint8Array): Buffer {
    const exports = this.#live();
    if (!Number.isInteger(pane) || pane < 0 || pane > 255) {
      throw new TermError("E_FRAME_INVALID", "pane must be an integer in 0..255");
    }
    if (bytes.length > MAX_FRAME_PAYLOAD) {
      throw new TermError("E_FRAME_INVALID", "data frame is too large");
    }
    const input = asBytes(bytes);
    const region = this.#write(input);
    if (exports.at_frame_encode_data(pane, region.ptr, region.len) !== 0) {
      throw new TermError("E_FRAME_INVALID", "the core rejected a data frame");
    }
    return this.#out();
  }

  /** Encode `0x01 pane cols-be rows-be`. */
  encodeResize(pane: number, cols: number, rows: number): Buffer {
    const exports = this.#live();
    if (!Number.isInteger(pane) || pane < 0 || pane > 255) {
      throw new TermError("E_FRAME_INVALID", "pane must be an integer in 0..255");
    }
    if (!Number.isInteger(cols) || cols < 0 || cols > 65535 || !Number.isInteger(rows) || rows < 0 || rows > 65535) {
      throw new TermError("E_FRAME_INVALID", "cols and rows must be integers in 0..65535");
    }
    if (exports.at_frame_encode_resize(pane, cols, rows) !== 0) {
      throw new TermError("E_FRAME_INVALID", "the core rejected a resize frame");
    }
    return this.#out();
  }

  /** Encode `0x02 group bytes`. */
  encodeGroup(group: number, bytes: Uint8Array): Buffer {
    const exports = this.#live();
    if (!Number.isInteger(group) || group < 0 || group > 255) {
      throw new TermError("E_FRAME_INVALID", "group must be an integer in 0..255");
    }
    if (bytes.length > MAX_FRAME_PAYLOAD) {
      throw new TermError("E_FRAME_INVALID", "group frame is too large");
    }
    const input = asBytes(bytes);
    const region = this.#write(input);
    if (exports.at_frame_encode_group(group, region.ptr, region.len) !== 0) {
      throw new TermError("E_FRAME_INVALID", "the core rejected a group frame");
    }
    return this.#out();
  }

  /** Decode one frame through the core decoder, copying the payload out. */
  decodeFrame(bytes: Uint8Array): DecodedFrame {
    const exports = this.#live();
    const region = this.#write(asBytes(bytes));
    const kind = exports.at_frame_decode(region.ptr, region.len);
    if (kind < 0 || kind > 2) {
      throw new TermError("E_FRAME_INVALID", "the core rejected a frame");
    }
    const payload = this.#read(
      exports.at_frame_payload_ptr(),
      exports.at_frame_payload_len(),
    );
    const frame: DecodedFrame = {
      kind: FRAME_KINDS[kind]!,
      pane: exports.at_frame_pane(),
      payload,
    };
    if (frame.kind === "resize") {
      return {
        ...frame,
        cols: exports.at_frame_cols(),
        rows: exports.at_frame_rows(),
      };
    }
    return frame;
  }

  /**
   * Append one scrollback line through the bounded core buffer.
   * @throws TermError E_BUFFER_LIMIT when the 2000-line/1 MiB budget is full
   */
  appendLine(bytes: Uint8Array): void {
    const exports = this.#live();
    if (bytes.length > MAX_LINE_BYTES) {
      throw new TermError("E_BUFFER_LIMIT", "the scrollback buffer is full", {
        status: 507,
        details: { limit: 2000 },
      });
    }
    const region = this.#write(asBytes(bytes));
    if (exports.at_buf_append(region.ptr, region.len) !== 0) {
      throw new TermError("E_BUFFER_LIMIT", "the scrollback buffer is full", {
        status: 507,
        details: { limit: 2000 },
      });
    }
  }

  /** Copy every buffered line out of the core; LF/CR are not included. */
  bufferLines(): Buffer[] {
    const exports = this.#live();
    const count = exports.at_buf_lines();
    const lines: Buffer[] = [];
    for (let index = 0; index < count; index += 1) {
      lines.push(
        this.#read(exports.at_buf_line_ptr(index), exports.at_buf_line_len(index)),
      );
    }
    return lines;
  }

  /** Reset the bounded scrollback and its error slot. */
  clearBuffer(): void {
    this.#live().at_buf_clear();
  }

  /** Current core buffer error slot (1 means E_BUFFER_LIMIT). */
  bufferError(): number {
    return this.#live().at_buf_error();
  }

  /** Parse one complete OSC 133/52 sequence; null when it is not one. */
  parseOsc(bytes: Uint8Array): OscEvent | null {
    const exports = this.#live();
    const region = this.#write(asBytes(bytes));
    const kind = exports.at_osc_parse(region.ptr, region.len);
    if (kind >= 1 && kind <= 4) {
      const event: OscEvent = {
        kind: OSC_133[kind]! as OscEvent["kind"],
        payload: this.#read(
          exports.at_osc_payload_ptr(),
          exports.at_osc_payload_len(),
        ),
      };
      if (kind === 4) {
        return { ...event, exitCode: exports.at_osc_exit_code() };
      }
      return event;
    }
    if (kind === 5 || kind === 6) {
      const ptr = kind === 5 ? exports.at_clipboard_ptr() : exports.at_primary_ptr();
      const len = kind === 5 ? exports.at_clipboard_len() : exports.at_primary_len();
      return { kind: OSC_52[kind], payload: this.#read(ptr, len) };
    }
    return null;
  }

  /** Release the helper handle. Later calls raise E_CORE_CLOSED. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#handle.close();
  }
}
