// SPDX-License-Identifier: MIT
// Small table/action helpers shared by the settings panels.

import { element } from "./dom";

export function actionButton(
  label: string,
  className: "btn-primary" | "btn-secondary",
  run: () => void,
  disabled = false,
): HTMLButtonElement {
  const button = element("button", className, label);
  button.type = "button";
  button.disabled = disabled;
  button.addEventListener("click", run);
  return button;
}

export function actionCell(buttons: HTMLButtonElement[]): HTMLElement {
  const cell = element("div", "sure-settings__row-actions");
  cell.append(...buttons);
  return cell;
}
