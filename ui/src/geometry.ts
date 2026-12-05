// SPDX-License-Identifier: MIT
// Pure geometry and font-scaling math for the M4 console. The host owns the
// real PTY size; this module only decides what the browser should ask for and
// how large xterm may draw it. It never uses a CSS transform: scaling is a
// font-size change so xterm's mouse hit-testing stays exact.

export interface GeometryPreset {
  readonly id: string;
  readonly label: string;
  readonly cols: number;
  readonly rows: number;
}

export const GEOMETRY_PRESETS: readonly GeometryPreset[] = [
  { id: "80x24", label: "80 × 24 (Classic VT100)", cols: 80, rows: 24 },
  { id: "132x24", label: "132 × 24 (Wide)", cols: 132, rows: 24 },
  { id: "132x43", label: "132 × 43 (Large)", cols: 132, rows: 43 },
];

export type FontScaleMode = "none" | "fit-floor";

export interface FontScaleInput {
  readonly mode: "adaptive" | "fixed";
  readonly fontScale: FontScaleMode;
  readonly cols: number;
  readonly rows: number;
  readonly containerWidth: number;
  readonly containerHeight: number;
  readonly baseFontPx: number;
  readonly minFontPx: number;
  /** Measured cellWidth / fontSize ratio (fallback 0.6). */
  readonly cellWidthRatio?: number;
  /** Measured cellHeight / fontSize ratio (fallback 1.2). */
  readonly cellHeightRatio?: number;
}

export interface FontScaleResult {
  readonly fontSize: number;
  readonly contentWidth: number;
  readonly contentHeight: number;
  readonly scrollsX: boolean;
  readonly scrollsY: boolean;
}

const DEFAULT_CELL_WIDTH_RATIO = 0.6;
const DEFAULT_CELL_HEIGHT_RATIO = 1.2;
const EPSILON = 1e-6;

function positive(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function ratioOf(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function fit(input: FontScaleInput, fontSize: number): FontScaleResult {
  const cols = Math.max(1, Math.floor(input.cols));
  const rows = Math.max(1, Math.floor(input.rows));
  const widthRatio = ratioOf(input.cellWidthRatio, DEFAULT_CELL_WIDTH_RATIO);
  const heightRatio = ratioOf(input.cellHeightRatio, DEFAULT_CELL_HEIGHT_RATIO);
  const contentWidth = cols * fontSize * widthRatio;
  const contentHeight = rows * fontSize * heightRatio;
  return {
    fontSize,
    contentWidth,
    contentHeight,
    scrollsX: contentWidth > input.containerWidth + EPSILON,
    scrollsY: contentHeight > input.containerHeight + EPSILON,
  };
}

/**
 * Return the font size xterm should use for a fixed geometry.
 *
 * `adaptive` and `fontScale: "none"` keep the configured base size and report
 * overflow so `.sure-pane__scroll` can scroll. `fixed` + `fit-floor` picks the
 * largest integer size in `[minFontPx, baseFontPx]` whose cell grid fits both
 * axes, then lets the container scroll if even `minFontPx` is too large.
 */
export function computeFixedFontScale(input: FontScaleInput): FontScaleResult {
  const base = Math.max(1, positive(input.baseFontPx, 13));
  if (input.mode !== "fixed" || input.fontScale !== "fit-floor") {
    return fit(input, base);
  }
  const widthRatio = ratioOf(input.cellWidthRatio, DEFAULT_CELL_WIDTH_RATIO);
  const heightRatio = ratioOf(input.cellHeightRatio, DEFAULT_CELL_HEIGHT_RATIO);
  const cols = Math.max(1, Math.floor(input.cols));
  const rows = Math.max(1, Math.floor(input.rows));
  const floor = Math.min(base, Math.max(1, Math.floor(positive(input.minFontPx, 10))));
  for (let fontSize = Math.floor(base); fontSize >= floor; fontSize -= 1) {
    if (
      cols * fontSize * widthRatio <= input.containerWidth + EPSILON &&
      rows * fontSize * heightRatio <= input.containerHeight + EPSILON
    ) {
      return fit(input, fontSize);
    }
  }
  return fit(input, floor);
}

/** A compact menu label for a fixed geometry, e.g. `80×24 locked`. */
export function geometryLabel(cols: number, rows: number, locked: boolean): string {
  return `${Math.max(1, Math.floor(cols))}×${Math.max(1, Math.floor(rows))}${
    locked ? " locked" : ""
  }`;
}

/** The nearest preset for a size, or null when the size is custom. */
export function presetFor(cols: number, rows: number): GeometryPreset | null {
  return GEOMETRY_PRESETS.find((preset) => preset.cols === cols && preset.rows === rows) ?? null;
}
