// SPDX-License-Identifier: MIT
// Lazy bridge to @xterm/headless + @xterm/addon-serialize. The packages are
// CommonJS at runtime, so Node ESM must use the default export; keeping the
// import inside this module also keeps them off the CLI startup path.
export interface SerializeOptions {
  readonly scrollback?: number;
  readonly range?: { readonly start: number; readonly end: number };
  readonly excludeModes?: boolean;
  readonly excludeAltBuffer?: boolean;
}

export interface HeadlessBufferLine {
  translateToString(trimRight?: boolean, startColumn?: number, endColumn?: number): string;
}

export interface HeadlessBuffer {
  readonly type: "normal" | "alternate";
  readonly cursorX: number;
  readonly cursorY: number;
  readonly viewportY: number;
  readonly baseY: number;
  readonly length: number;
  getLine(y: number): HeadlessBufferLine | undefined;
}

export interface HeadlessBufferNamespace {
  readonly active: HeadlessBuffer;
  readonly normal: HeadlessBuffer;
  readonly alternate: HeadlessBuffer;
}

export interface HeadlessTerminal {
  readonly cols: number;
  readonly rows: number;
  readonly buffer: HeadlessBufferNamespace;
  readonly modes: { readonly bracketedPasteMode: boolean };
  readonly parser: {
    registerCsiHandler(
      id: { prefix?: string; final: string },
      callback: (params: Array<number | number[]>) => boolean,
    ): { dispose(): void };
  };
  write(data: string | Uint8Array, callback?: () => void): void;
  resize(cols: number, rows: number): void;
  clear(): void;
  reset(): void;
  dispose(): void;
}

export interface HeadlessSerializeAddon {
  serialize(options?: SerializeOptions): string;
}

export interface HeadlessEmulator {
  readonly terminal: HeadlessTerminal;
  readonly serializeAddon: HeadlessSerializeAddon;
  /**
   * Serialize with the shared options. The cursor-visibility suffix is applied
   * by the caller only for full snapshots, not for `view=screen` output.
   */
  serialize(options?: SerializeOptions): string;
  /** True when the latest DEC ?25 mode was hide. */
  readonly cursorHidden: boolean;
  dispose(): void;
}

interface CommonJsModule<T> {
  default?: T;
}

export async function createHeadlessEmulator(
  cols: number,
  rows: number,
): Promise<HeadlessEmulator> {
  const headlessModule = (await import("@xterm/headless")) as unknown as
    | { Terminal: new (options: Record<string, unknown>) => HeadlessTerminal }
    | CommonJsModule<{ Terminal: new (options: Record<string, unknown>) => HeadlessTerminal }>;
  const serializeModule = (await import("@xterm/addon-serialize")) as unknown as
    | { SerializeAddon: new () => HeadlessSerializeAddon }
    | CommonJsModule<{ SerializeAddon: new () => HeadlessSerializeAddon }>;
  const Terminal =
    "Terminal" in headlessModule ? headlessModule.Terminal : headlessModule.default?.Terminal;
  const SerializeAddon =
    "SerializeAddon" in serializeModule
      ? serializeModule.SerializeAddon
      : serializeModule.default?.SerializeAddon;
  if (Terminal === undefined || SerializeAddon === undefined) {
    throw new Error("headless emulator packages did not expose Terminal/SerializeAddon");
  }
  const terminal = new Terminal({
    cols,
    rows,
    scrollback: 2000,
    allowProposedApi: true,
  });
  const serializeAddon = new SerializeAddon();
  let cursorHidden = false;
  const disposables = [
    terminal.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => {
      if (params[0] === 25) cursorHidden = false;
      return false;
    }),
    terminal.parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) => {
      if (params[0] === 25) cursorHidden = true;
      return false;
    }),
  ];
  // The addon expects to be loaded through the terminal's public loadAddon API.
  (terminal as unknown as { loadAddon(addon: HeadlessSerializeAddon): void }).loadAddon(
    serializeAddon,
  );
  return {
    terminal,
    serializeAddon,
    get cursorHidden() {
      return cursorHidden;
    },
    serialize(options) {
      return serializeAddon.serialize(options);
    },
    dispose() {
      for (const disposable of disposables) {
        try {
          disposable.dispose();
        } catch {
          // The terminal may already be gone.
        }
      }
      terminal.dispose();
    },
  };
}
