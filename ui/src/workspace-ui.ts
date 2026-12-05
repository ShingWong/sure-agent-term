// SPDX-License-Identifier: MIT
// DOM renderers for the M4 workspace: the tab strip and the per-tab split
// tree. panes are owned by session-client; this module only moves the existing
// pane elements into flex containers and reports user intent back to main.

import {
  MAX_SPLIT_RATIO,
  MIN_SPLIT_RATIO,
  clampRatio,
  type SplitNode,
} from "./splits";

export interface TabStripView {
  readonly id: string;
  readonly title: string;
  readonly badge: string | number | null;
  readonly status: string;
  readonly dirty: boolean;
  readonly closable: boolean;
  readonly pinned: boolean;
}

export interface TabStripHandlers {
  onActivate(id: string): void;
  onClose(id: string): void;
  onKeyDown(event: KeyboardEvent, index: number, id: string): void;
}

export function renderTabStrip(
  strip: HTMLElement,
  tabs: readonly TabStripView[],
  activeId: string | null,
  handlers: TabStripHandlers,
): void {
  const fragment = document.createDocumentFragment();
  for (const [index, tab] of tabs.entries()) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "sure-tab";
    button.id = `tab-${tab.id}`;
    button.dataset.tabId = tab.id;
    button.dataset.pinned = String(tab.pinned);
    button.dataset.closable = String(tab.closable);
    button.setAttribute("role", "tab");
    button.setAttribute("aria-controls", `tab-panel-${tab.id}`);
    button.setAttribute("aria-selected", String(tab.id === activeId));
    button.tabIndex = tab.id === activeId ? 0 : -1;
    if (tab.status.length > 0) button.dataset.status = tab.status;

    const title = document.createElement("span");
    title.className = "sure-tab__title";
    title.textContent = tab.title;
    title.title = tab.title;
    button.append(title);

    if (tab.badge !== null) {
      const badge = document.createElement("span");
      badge.className = "sure-tab__badge";
      badge.textContent = String(tab.badge);
      badge.setAttribute("aria-hidden", "true");
      button.append(badge);
    }
    if (tab.dirty) {
      const dirty = document.createElement("span");
      dirty.className = "sure-tab__dirty";
      dirty.setAttribute("aria-label", "Unsaved changes");
      button.append(dirty);
    }
    if (tab.closable) {
      const close = document.createElement("span");
      close.className = "sure-tab__close";
      close.textContent = "×";
      close.setAttribute("role", "button");
      close.setAttribute("aria-label", `Close ${tab.title}`);
      close.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        handlers.onClose(tab.id);
      });
      button.append(close);
    }

    button.addEventListener("click", () => handlers.onActivate(tab.id));
    button.addEventListener("keydown", (event) => handlers.onKeyDown(event, index, tab.id));
    fragment.append(button);
  }
  strip.replaceChildren(fragment);
  if (activeId !== null) {
    const active = strip.querySelector<HTMLElement>(`[data-tab-id="${activeId}"]`);
    active?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}

export interface SplitRenderHandlers {
  paneElement(paneKey: string): HTMLElement | null;
  onRatio(path: readonly ("first" | "second")[], ratio: number): void;
}

export function renderSplitTree(
  container: HTMLElement,
  root: SplitNode,
  handlers: SplitRenderHandlers,
): void {
  container.replaceChildren(buildNode(root, [], handlers));
}

function buildNode(
  node: SplitNode,
  path: readonly ("first" | "second")[],
  handlers: SplitRenderHandlers,
): HTMLElement {
  if (node.type === "leaf") {
    const pane = handlers.paneElement(node.paneKey);
    if (pane !== null) return pane;
    const missing = document.createElement("div");
    missing.className = "sure-pane sure-pane--missing";
    missing.textContent = "Pane is not available.";
    return missing;
  }

  const split = document.createElement("div");
  split.className = `sure-split sure-split--${node.direction}`;
  const first = document.createElement("div");
  first.className = "sure-split__child sure-split__first";
  const second = document.createElement("div");
  second.className = "sure-split__child sure-split__second";
  const divider = document.createElement("div");
  divider.className = "sure-split__divider";
  divider.setAttribute("role", "separator");
  divider.tabIndex = 0;
  divider.setAttribute(
    "aria-orientation",
    node.direction === "horizontal" ? "vertical" : "horizontal",
  );

  const ratio = clampRatio(node.ratio);
  applyRatio(first, second, ratio);

  first.append(buildNode(node.first, [...path, "first"], handlers));
  second.append(buildNode(node.second, [...path, "second"], handlers));

  attachDividerDrag(split, first, second, divider, path, handlers);
  split.append(first, divider, second);
  return split;
}

function applyRatio(first: HTMLElement, second: HTMLElement, ratio: number): void {
  first.style.flex = `${ratio} 1 0`;
  second.style.flex = `${1 - ratio} 1 0`;
}

function pointerRatio(
  split: HTMLElement,
  clientX: number,
  clientY: number,
): number {
  const rect = split.getBoundingClientRect();
  const direction = getComputedStyle(split).flexDirection;
  if (direction === "column") {
    return rect.height <= 0 ? 0.5 : (clientY - rect.top) / rect.height;
  }
  return rect.width <= 0 ? 0.5 : (clientX - rect.left) / rect.width;
}

function attachDividerDrag(
  split: HTMLElement,
  first: HTMLElement,
  second: HTMLElement,
  divider: HTMLElement,
  path: readonly ("first" | "second")[],
  handlers: SplitRenderHandlers,
): void {
  let dragging = false;
  let ratio = Number.parseFloat(first.style.flex) || 0.5;

  const update = (clientX: number, clientY: number): void => {
    ratio = clampRatio(pointerRatio(split, clientX, clientY));
    applyRatio(first, second, ratio);
  };

  divider.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    dragging = true;
    divider.setPointerCapture(event.pointerId);
    divider.classList.add("is-dragging");
  });
  divider.addEventListener("pointermove", (event) => {
    if (!dragging) return;
    update(event.clientX, event.clientY);
  });
  const finish = (event: PointerEvent): void => {
    if (!dragging) return;
    dragging = false;
    divider.classList.remove("is-dragging");
    if (divider.hasPointerCapture(event.pointerId)) {
      divider.releasePointerCapture(event.pointerId);
    }
    handlers.onRatio(path, clampRatio(ratio));
  };
  divider.addEventListener("pointerup", finish);
  divider.addEventListener("pointercancel", finish);

  divider.addEventListener("keydown", (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const direction = getComputedStyle(split).flexDirection;
    const step = event.shiftKey ? 0.1 : 0.02;
    const decrease = direction === "column" ? "ArrowUp" : "ArrowLeft";
    const increase = direction === "column" ? "ArrowDown" : "ArrowRight";
    if (event.key !== decrease && event.key !== increase) return;
    event.preventDefault();
    ratio = clampRatio(ratio + (event.key === increase ? step : -step));
    applyRatio(first, second, ratio);
    handlers.onRatio(path, ratio);
  });
}

/** Touch the constants so the bundler keeps the shared clamp contract. */
export const SPLIT_RATIO_BOUNDS = { min: MIN_SPLIT_RATIO, max: MAX_SPLIT_RATIO } as const;
