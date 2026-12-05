// SPDX-License-Identifier: MIT
// Clipboard UI: selection copy, PRIMARY/CLIPBOARD paste, the multi-line
// confirmation dialog and the LAN-HTTP textarea fallback. The pure routing
// lives in clipboard.ts; this module owns the browser interaction.

import { byId } from "./dom";
import { errorMessage } from "./http";
import {
  ClipboardState,
  clipboardReadStrategy,
  clipboardWriteStrategy,
  needsPasteConfirmation,
  pasteSummary,
  sanitisePaste,
} from "./clipboard";
import { notify, setStatus } from "./status";
import type { PaneState, ShellState } from "./main";

const pasteDialog = byId<HTMLDialogElement>("paste-confirm");
const pasteDialogSummary = byId<HTMLElement>("paste-confirm-summary");
const pasteDialogPreview = byId<HTMLElement>("paste-confirm-preview");
const pasteDialogRemember = byId<HTMLInputElement>("paste-confirm-remember");
const pasteDialogAccept = byId<HTMLButtonElement>("paste-confirm-accept");
const pasteDialogCancel = byId<HTMLButtonElement>("paste-confirm-cancel");
const pasteFallbackDialog = byId<HTMLDialogElement>("paste-fallback");
const pasteFallbackText = byId<HTMLTextAreaElement>("paste-fallback-text");
const pasteFallbackSend = byId<HTMLButtonElement>("paste-fallback-send");
const pasteFallbackCancel = byId<HTMLButtonElement>("paste-fallback-cancel");

let pasteConfirmationRemembered = false;
let pendingPasteResolve: ((confirmed: boolean) => void) | null = null;
let pasteFallbackTarget: PaneState | null = null;

export interface ClipboardUiDeps {
  readonly state: ShellState;
  readonly clipboard: ClipboardState;
  /** The focused pane across the active tab, used by Copy Whole defaults. */
  readonly activePane: () => PaneState | null;
}

export interface ClipboardUi {
  bind(): void;
  copySelection(pane: PaneState): Promise<void>;
  copyWholeActivePane(pane?: PaneState | null): Promise<void>;
  writeClipboard(text: string, quiet?: boolean): Promise<boolean>;
  pasteText(pane: PaneState, raw: string, source: string): Promise<void>;
  readAndPaste(pane: PaneState): Promise<void>;
  resolvePasteConfirmation(confirmed: boolean): void;
  closeFallback(): void;
  isDialogOpen(): boolean;
  closeDialogs(): void;
}

export function createClipboardUi(deps: ClipboardUiDeps): ClipboardUi {
  const { clipboard } = deps;
  function legacyCopy(text: string): boolean {
    const area = document.createElement("textarea");
    area.value = text;
    area.className = "sure-clipboard-fallback";
    document.body.append(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    area.remove();
    return ok;
  }

  async function writeClipboard(text: string, quiet = false): Promise<boolean> {
    let ok = false;
    if (clipboardWriteStrategy(window) === "clipboard") {
      try {
        await navigator.clipboard.writeText(text);
        ok = true;
      } catch {
        ok = false;
      }
    }
    if (!ok) ok = legacyCopy(text);
    clipboard.write("clipboard", text);
    if (!ok && !quiet) {
      notify(
        "error",
        "The browser refused clipboard access. Use Copy Whole and paste manually, or serve the console over localhost/HTTPS.",
      );
    }
    return ok;
  }

  async function copySelection(pane: PaneState): Promise<void> {
    const text = pane.terminal.getSelection();
    if (text.length === 0) {
      setStatus("Nothing is selected in this pane.", "info");
      notify("info", "Nothing is selected; select text or use Copy Whole.");
      return;
    }
    const ok = await writeClipboard(text);
    if (ok) setStatus(`Copied ${text.length} character(s) to the clipboard.`, "success");
  }

  async function copyWholeActivePane(
    pane: PaneState | null = deps.activePane(),
  ): Promise<void> {
    if (pane === null) return;
    const text = allBufferLines(pane.terminal).join("\n").replace(/\n+$/, "");
    if (text.length === 0) {
      setStatus("This pane has no output to copy.", "info");
      notify("info", "This pane has no output to copy.");
      return;
    }
    const ok = await writeClipboard(text);
    if (ok) setStatus(`Copied the whole buffer (${text.length} characters).`, "success");
  }

  function openPasteFallback(pane: PaneState): void {
    pasteFallbackTarget = pane;
    pasteFallbackText.value = "";
    if (typeof pasteFallbackDialog.showModal === "function") {
      try {
        pasteFallbackDialog.showModal();
      } catch {
        pasteFallbackDialog.setAttribute("open", "");
      }
    } else {
      pasteFallbackDialog.setAttribute("open", "");
    }
    queueMicrotask(() => pasteFallbackText.focus());
  }

  async function readAndPaste(pane: PaneState): Promise<void> {
    if (clipboardReadStrategy(window) === "textarea") {
      setStatus("The Clipboard API is unavailable here; paste into the fallback box.", "info");
      openPasteFallback(pane);
      return;
    }
    try {
      const text = await navigator.clipboard.readText();
      await pasteText(pane, text, "clipboard");
    } catch {
      setStatus("Clipboard read was denied; paste into the fallback box.", "info");
      openPasteFallback(pane);
    }
  }

  async function pasteText(pane: PaneState, raw: string, source: string): Promise<void> {
    const text = sanitisePaste(raw);
    if (text.length === 0) {
      setStatus(`The ${source} is empty; nothing was pasted.`, "info");
      return;
    }
    if (needsPasteConfirmation(text, pasteConfirmationRemembered)) {
      setStatus(`E_PASTE_MULTILINE: confirm a ${pasteSummary(text)} paste.`, "info");
      notify("info", `E_PASTE_MULTILINE: confirm the ${pasteSummary(text)} paste.`, "toast");
      const confirmed = await askPasteConfirmation(text);
      if (!confirmed) {
        setStatus("Multi-line paste cancelled.", "info");
        return;
      }
    }
    deliverPaste(pane, text, source);
  }

  function deliverPaste(pane: PaneState, text: string, source: string): void {
    if (pane.disposed) return;
    try {
      pane.terminal.paste(text);
      pane.terminal.focus();
      setStatus(`Pasted ${pasteSummary(text)} from ${source}.`, "success");
    } catch (error) {
      notify("error", `Paste failed: ${errorMessage(error)}`);
    }
  }

  function askPasteConfirmation(text: string): Promise<boolean> {
    pasteDialogSummary.textContent = `${pasteSummary(text)} from the clipboard.`;
    pasteDialogPreview.textContent = text.length > 600 ? `${text.slice(0, 600)}…` : text;
    pasteDialogRemember.checked = false;
    if (typeof pasteDialog.showModal === "function") {
      try {
        pasteDialog.showModal();
      } catch {
        pasteDialog.setAttribute("open", "");
      }
    } else {
      pasteDialog.setAttribute("open", "");
    }
    queueMicrotask(() => pasteDialogCancel.focus());
    return new Promise<boolean>((resolve) => {
      pendingPasteResolve = resolve;
    });
  }

  function resolvePasteConfirmation(confirmed: boolean): void {
    if (confirmed && pasteDialogRemember.checked) pasteConfirmationRemembered = true;
    const resolve = pendingPasteResolve;
    pendingPasteResolve = null;
    if (typeof pasteDialog.close === "function" && pasteDialog.open) pasteDialog.close();
    else pasteDialog.removeAttribute("open");
    resolve?.(confirmed);
  }

  function closeFallback(): void {
    pasteFallbackTarget = null;
    if (typeof pasteFallbackDialog.close === "function" && pasteFallbackDialog.open) {
      pasteFallbackDialog.close();
    } else {
      pasteFallbackDialog.removeAttribute("open");
    }
  }

  function isDialogOpen(): boolean {
    return pasteDialog.open || pasteFallbackDialog.open;
  }

  function closeDialogs(): void {
    if (typeof pasteDialog.close === "function" && pasteDialog.open) pasteDialog.close();
    closeFallback();
  }

  function bind(): void {
    pasteDialogAccept.addEventListener("click", () => resolvePasteConfirmation(true));
    pasteDialogCancel.addEventListener("click", () => resolvePasteConfirmation(false));
    pasteDialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      resolvePasteConfirmation(false);
    });
    pasteDialog.addEventListener("close", () => {
      if (pendingPasteResolve !== null) {
        const resolve = pendingPasteResolve;
        pendingPasteResolve = null;
        resolve(false);
      }
    });
    pasteFallbackSend.addEventListener("click", () => {
      const target = pasteFallbackTarget;
      const text = pasteFallbackText.value;
      closeFallback();
      if (target !== null) void pasteText(target, text, "fallback box");
    });
    pasteFallbackCancel.addEventListener("click", closeFallback);
    pasteFallbackDialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      closeFallback();
    });
    pasteFallbackDialog.addEventListener("close", () => {
      pasteFallbackTarget = null;
      pasteFallbackText.value = "";
    });
  }

  return {
    bind,
    copySelection,
    copyWholeActivePane,
    writeClipboard,
    pasteText,
    readAndPaste,
    resolvePasteConfirmation,
    closeFallback,
    isDialogOpen,
    closeDialogs,
  };
}

function allBufferLines(terminal: PaneState["terminal"]): string[] {
  const buffer = terminal.buffer.active;
  const lines: string[] = [];
  for (let index = 0; index < buffer.length; index += 1) {
    const line = buffer.getLine(index);
    lines.push(line === undefined ? "" : line.translateToString(true));
  }
  return lines;
}
