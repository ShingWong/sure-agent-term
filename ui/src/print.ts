// SPDX-License-Identifier: MIT
// Pure print/export layout for the M3b-1 console. `renderBufferDocument` uses
// `@shing.wong/sure-document` for printable HTML; the shell puts that trusted
// generated document into a print iframe via `srcdoc`.

import { renderDocument } from "@shing.wong/sure-document";

/** Default line window for "Print Buffer"; the host enforces the ceiling. */
export const PRINT_DEFAULT_LIMIT = 500;
/** Absolute print/export ceiling; the host clamps the same way. */
export const PRINT_MAX_LIMIT = 2000;
/** Rows per printed sheet. */
export const PRINT_PAGE_ROWS = 50;

export function clampPrintLimit(value: number): number {
  if (!Number.isFinite(value)) return PRINT_DEFAULT_LIMIT;
  if (value < 1) return 1;
  return Math.min(Math.floor(value), PRINT_MAX_LIMIT);
}

export interface BufferDocumentInput {
  readonly pane: number | null;
  readonly lines: readonly string[];
  readonly total?: number;
  readonly truncated?: boolean;
  readonly offset?: number;
  readonly title?: string;
}

/** The one `@truncated_notice` line a bounded document carries. */
export function truncationNotice(input: {
  readonly lines: number;
  readonly total: number;
  readonly offset: number;
  readonly truncated: boolean;
}): string | null {
  if (!input.truncated) return null;
  const first = input.lines === 0 ? input.offset : input.offset + 1;
  const last = input.offset + input.lines;
  return `@truncated_notice: showing lines ${first}-${last} of ${input.total}; print is bounded.`;
}

/**
 * Build the declarative sure-document layout. This is pure data: tests assert
 * the sheet, panels, notice expression and page splitting without a browser.
 */
export function buildBufferLayout(input: BufferDocumentInput): {
  layout: Record<string, unknown>;
  data: { params: Record<string, string> };
} {
  const total = input.total ?? input.lines.length;
  const offset = input.offset ?? 0;
  const truncated = input.truncated ?? false;
  const notice = truncationNotice({
    lines: input.lines.length,
    total,
    offset,
    truncated,
  });

  const chunks: string[][] = [];
  for (let at = 0; at < input.lines.length; at += PRINT_PAGE_ROWS) {
    chunks.push(input.lines.slice(at, at + PRINT_PAGE_ROWS));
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
        text: input.total === 0 ? "(the buffer is empty)" : "(no lines in this window)",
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

  return {
    layout: {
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
                left: input.title ?? "sure-agent-term print",
                center: input.pane === null ? "local pane" : `pane ${input.pane}`,
                right: `${input.lines.length} of ${total} line(s)`,
              },
              rule: true,
            },
            {
              kind: "footer",
              zones: {
                left: notice === null ? "complete" : "bounded print",
                center: `offset ${offset}`,
              },
              rule: true,
            },
            { kind: "pageNumber", style: "arabic", total: true },
          ],
        },
      ],
      panels,
    },
    data: { params: { truncated_notice: notice ?? "" } },
  };
}

/**
 * A minimal static print stylesheet. It interpolates no data; the document
 * body remains sure-document's escaped output.
 */
export const PRINT_CSS = `<style>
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

/** Render a printable HTML document for an iframe `srcdoc`. */
export function renderBufferDocument(input: BufferDocumentInput): string {
  const { layout, data } = buildBufferLayout(input);
  const result = renderDocument({ layout, data });
  return `<!doctype html>\n<meta charset="utf-8">\n${PRINT_CSS}\n${result.html}`;
}

/**
 * The structural subset of xterm's buffer API used by Print Screen. xterm's
 * `IBuffer` has no `rows` member: the viewport height belongs to the terminal,
 * so the caller passes it explicitly.
 */
export interface TerminalBufferLike {
  readonly viewportY: number;
  readonly length: number;
  getLine(index: number): { translateToString(trimRight?: boolean): string } | undefined;
}

/** Exactly the rows currently visible in a pane, not the whole scrollback. */
export function visibleBufferLines(buffer: TerminalBufferLike, viewportRows: number): string[] {
  const start = Math.max(0, Math.floor(buffer.viewportY));
  const rows = Number.isFinite(viewportRows) ? Math.max(0, Math.floor(viewportRows)) : 0;
  const count = Math.max(0, Math.min(rows, buffer.length - start));
  const lines: string[] = [];
  for (let index = start; index < start + count; index += 1) {
    const line = buffer.getLine(index);
    lines.push(line === undefined ? "" : line.translateToString(true));
  }
  return lines;
}
