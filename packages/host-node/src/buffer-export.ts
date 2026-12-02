// SPDX-License-Identifier: MIT
// Bounded live-buffer slices and exports for the host HTTP API.
//
// The M2 CLI buffer reads a capture file; the running pane owns a CoreBridge
// buffer. This module is the pure host-side half: it clamps offsets/limits,
// reports `truncated` honestly, and projects a printable HTML document with
// `@shing.wong/sure-document`. It performs no I/O.

import { renderDocument } from "@shing.wong/sure-document";

/** Default `limit` for `/api/buffer` and `/api/buffer/export`. */
export const BUFFER_DEFAULT_LIMIT = 500;
/** Hard ceiling for a single slice; larger requests are clamped. */
export const BUFFER_MAX_LIMIT = 2000;
/** Rows per printed sheet. Keeps a table inside the printable body. */
export const BUFFER_PAGE_ROWS = 50;

export interface BufferSlice {
  readonly pane: number;
  readonly lines: string[];
  readonly total: number;
  readonly truncated: boolean;
  readonly offset: number;
}

export interface BufferDocumentInput extends BufferSlice {
  /** A short label, never interpreted as markup. */
  readonly title?: string;
}

/**
 * Clamp a requested export limit. A non-finite value falls back to the
 * default; values below 1 become 1; values above the ceiling are clamped.
 */
export function clampBufferLimit(value: number): number {
  if (!Number.isFinite(value)) return BUFFER_DEFAULT_LIMIT;
  if (value < 1) return 1;
  return Math.min(Math.floor(value), BUFFER_MAX_LIMIT);
}

/** Slice one bounded window out of the complete line list. */
export function sliceBuffer(
  pane: number,
  allLines: readonly string[],
  offset: number,
  limit: number,
): BufferSlice {
  const total = allLines.length;
  if (!Number.isInteger(offset) || offset < 0) {
    throw new RangeError("offset must be a non-negative integer");
  }
  if (offset > total) {
    throw new RangeError(`offset ${offset} is past the end of ${total} line(s)`);
  }
  const safeLimit = clampBufferLimit(limit);
  const lines = allLines.slice(offset, offset + safeLimit);
  const truncated = offset > 0 || offset + lines.length < total;
  return { pane, lines: [...lines], total, truncated, offset };
}

/** The one `@truncated_notice` line shown when a window omits output. */
export function truncationNotice(input: {
  lines: number;
  total: number;
  offset: number;
  truncated: boolean;
}): string | null {
  if (!input.truncated) return null;
  const first = input.lines === 0 ? input.offset : input.offset + 1;
  const last = input.offset + input.lines;
  return `@truncated_notice: showing lines ${first}-${last} of ${input.total}; export is bounded.`;
}

/**
 * Build the sure-document layout for a buffer slice. The layout is plain data
 * so it can be asserted without a browser; `renderBufferDocument` projects it.
 */
export function buildBufferLayout(input: BufferDocumentInput): {
  layout: Record<string, unknown>;
  data: { params: Record<string, string> };
} {
  const total = input.total;
  const notice = truncationNotice({
    lines: input.lines.length,
    total,
    offset: input.offset,
    truncated: input.truncated,
  });
  const chunks: string[][] = [];
  for (let at = 0; at < input.lines.length; at += BUFFER_PAGE_ROWS) {
    chunks.push(input.lines.slice(at, at + BUFFER_PAGE_ROWS));
  }
  if (chunks.length === 0) chunks.push([]);

  const panels = chunks.map((chunk, pageIndex) => {
    const elements: Record<string, unknown>[] = [];
    let y = 36;
    if (pageIndex === 0 && notice !== null) {
      elements.push({
        kind: "text",
        x: 36,
        y,
        w: 540,
        h: 12,
        size: 8,
        expr: "@truncated_notice",
      });
      y += 16;
    }
    if (chunk.length === 0) {
      elements.push({
        kind: "text",
        x: 36,
        y,
        w: 540,
        h: 14,
        size: 9,
        text: "(the live buffer is empty)",
      });
    } else {
      elements.push({
        kind: "table",
        x: 36,
        y,
        w: 540,
        h: 720 - (y - 36),
        columns: [{ label: "Output", field: "line" }],
        rows: chunk.map((line) => ({ line })),
        repeatHeader: true,
      });
    }
    return [{ elements }];
  });

  const title = input.title ?? "sure-agent-term live buffer";
  const layout: Record<string, unknown> = {
    sheet: {
      size: "letter",
      orientation: "portrait",
      margins: 36,
      typography: { fontFamily: "mono", fontSize: 9, lineHeight: 12 },
    },
    bands: [
      {
        elements: [
          {
            kind: "header",
            zones: {
              left: title,
              center: `pane ${input.pane}`,
              right: `${input.lines.length} of ${total} line(s)`,
            },
            rule: true,
          },
          {
            kind: "footer",
            zones: {
              left: notice === null ? "complete" : "bounded export",
              center: `offset ${input.offset}`,
            },
            rule: true,
          },
          { kind: "pageNumber", style: "arabic", total: true },
        ],
      },
    ],
    panels,
  };
  return {
    layout,
    data: { params: { truncated_notice: notice ?? "" } },
  };
}

/**
 * Print CSS for a generated document opened outside the shell (or inside the
 * print iframe). It only paints sure-document's documented classes; no data is
 * interpolated into it, so the HTML remains a trusted generated document.
 */
export const BUFFER_DOCUMENT_CSS = `<style>
:root{--text:#111;--surface:#fff;--border:#888;--muted:#555;--highlight:#ddd;--table-header:#eee;--table-header-ink:#111;--font-body:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--line-height:1.3}
html,body{margin:0;background:#fff;color:var(--text)}
.sure-document{font-family:var(--font-body);line-height:var(--line-height)}
.sure-document__sheet{position:relative;box-sizing:border-box;width:calc(var(--sure-sheet-w,612pt) * var(--sure-sheet-scale,1));min-height:calc(var(--sure-sheet-h,792pt) * var(--sure-sheet-scale,1));margin:0 auto var(--sure-sheet-gap,2rem);padding:var(--sure-sheet-margin,36pt);overflow:hidden;background:var(--surface);color:var(--text);border:1px solid var(--border);break-after:page;page-break-after:always}
.sure-document__sheet:last-child{margin-bottom:0;break-after:auto;page-break-after:auto}
.sure-document__header,.sure-document__footer{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));align-items:baseline;gap:.25rem 1rem;color:var(--muted);font-size:8pt;break-inside:avoid;page-break-inside:avoid}
.sure-document__header{padding-bottom:.25rem;border-bottom:1px solid var(--border)}
.sure-document__footer{padding-top:.25rem;border-top:1px solid var(--border)}
.sure-document__zone{min-width:0}
.sure-document__zone--center{text-align:center}
.sure-document__zone--right{text-align:right}
.sure-document__page{color:var(--muted);font-variant-numeric:tabular-nums}
.sure-table{width:100%;border-collapse:collapse;font-size:8pt}
.sure-table__header{text-align:left;padding:2pt 4pt;background:var(--table-header);color:var(--table-header-ink);border-bottom:1px solid var(--border);font-weight:600;text-transform:uppercase}
.sure-table__cell{padding:1pt 4pt;border-bottom:1px solid var(--highlight);white-space:pre-wrap;word-break:break-all}
@media print{.sure-document__sheet{width:auto;min-height:0;margin:0;padding:0;border:0;box-shadow:none;overflow:visible}}
</style>`;

/** Render a buffer slice as a printable HTML document. */
export function renderBufferDocument(input: BufferDocumentInput): string {
  const { layout, data } = buildBufferLayout(input);
  const result = renderDocument({ layout, data });
  return `<!doctype html>\n<meta charset="utf-8">\n${BUFFER_DOCUMENT_CSS}\n${result.html}`;
}
