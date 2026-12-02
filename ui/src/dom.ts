// SPDX-License-Identifier: MIT
// Small DOM, storage and message-reading helpers shared by the shell modules.
// No product state and no network: these are the pieces every panel needs.

export function byId<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (node === null) throw new Error(`missing element #${id}`);
  return node as T;
}

export function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== undefined) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function readString(message: Record<string, unknown>, key: string): string | null {
  const value = message[key];
  return typeof value === "string" ? value : null;
}

export function readInteger(message: Record<string, unknown>, key: string): number | null {
  const value = message[key];
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

export function storageGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function storageSet(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // A blocked storage API must not block the shell.
  }
}

export function cssVar(name: string, fallback: string): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value.length > 0 ? value : fallback;
}
