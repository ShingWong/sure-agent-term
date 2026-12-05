// SPDX-License-Identifier: MIT
// The three-way close prompt used by both tab close and split-pane close.
// It owns only the dialog; main.ts owns the detach/kill API calls and the
// partial-failure policy.

import { byId } from "./dom";

export type CloseChoice = "kill" | "detach" | "cancel";

export interface ClosePrompt {
  readonly title: string;
  readonly sessionCount: number;
  readonly detail?: string;
}

export interface CloseDialog {
  ask(prompt: ClosePrompt): Promise<CloseChoice>;
  isOpen(): boolean;
  close(): void;
}

export function createCloseDialog(): CloseDialog {
  const dialog = byId<HTMLDialogElement>("close-session-dialog");
  const title = byId<HTMLElement>("close-session-title");
  const summary = byId<HTMLElement>("close-session-summary");
  const cancel = byId<HTMLButtonElement>("close-session-cancel");
  const detach = byId<HTMLButtonElement>("close-session-detach");
  const kill = byId<HTMLButtonElement>("close-session-kill");

  let pending: ((choice: CloseChoice) => void) | null = null;

  function settle(choice: CloseChoice): void {
    const resolve = pending;
    pending = null;
    if (typeof dialog.close === "function" && dialog.open) dialog.close();
    else dialog.removeAttribute("open");
    resolve?.(choice);
  }

  cancel.addEventListener("click", () => settle("cancel"));
  detach.addEventListener("click", () => settle("detach"));
  kill.addEventListener("click", () => settle("kill"));
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    settle("cancel");
  });
  dialog.addEventListener("close", () => {
    if (pending !== null) settle("cancel");
  });

  function ask(prompt: ClosePrompt): Promise<CloseChoice> {
    title.textContent = prompt.title;
    const sessions = `${prompt.sessionCount} running session${
      prompt.sessionCount === 1 ? "" : "s"
    }`;
    summary.textContent =
      prompt.detail ?? `${sessions} in this terminal. Detach keeps it running in the background.`;
    if (typeof dialog.showModal === "function") {
      try {
        dialog.showModal();
      } catch {
        dialog.setAttribute("open", "");
      }
    } else {
      dialog.setAttribute("open", "");
    }
    queueMicrotask(() => cancel.focus());
    return new Promise<CloseChoice>((resolve) => {
      pending = resolve;
    });
  }

  return {
    ask,
    isOpen: () => dialog.open,
    close: () => settle("cancel"),
  };
}
