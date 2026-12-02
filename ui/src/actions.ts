// SPDX-License-Identifier: MIT
// Toolbar action descriptors for the M3b-1 console. The sure-factor 0.6.3
// contract is exact: title and aria-label are `<Description> (<Shortcut>)`.

import { menuLabel } from "./protocol.ts";

export interface ConsoleAction {
  readonly action: string;
  readonly icon: string;
  readonly description: string;
  readonly shortcut: string;
}

export const CONSOLE_ACTIONS: readonly ConsoleAction[] = [
  { action: "copy-whole", icon: "⧉", description: "Copy Whole", shortcut: "Ctrl+Shift+A" },
  { action: "clear", icon: "⌫", description: "Clear", shortcut: "Ctrl+Shift+L" },
  { action: "export", icon: "⇩", description: "Export Buffer", shortcut: "Ctrl+Shift+E" },
  { action: "print-screen", icon: "⎙", description: "Print Screen", shortcut: "Ctrl+Shift+P" },
  { action: "print-buffer", icon: "⎙", description: "Print Buffer", shortcut: "Ctrl+Alt+P" },
];

export function actionLabel(action: ConsoleAction): string {
  return menuLabel(action.description, action.shortcut);
}

export const EXPORT_FORMATS = ["txt", "json", "html"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export function exportMime(format: ExportFormat): string {
  if (format === "json") return "application/json;charset=utf-8";
  if (format === "html") return "text/html;charset=utf-8";
  return "text/plain;charset=utf-8";
}

export function exportFilename(pane: number | null, format: ExportFormat): string {
  return `sure-agent-term-pane-${pane ?? "local"}.${format}`;
}
