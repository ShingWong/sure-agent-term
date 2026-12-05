// SPDX-License-Identifier: MIT
// Pure per-tab split tree for the M4 multi-tab console. A tab owns zero or one
// split root; each leaf is one xterm pane. Everything here is immutable and
// zero-DOM so `node --test` can cover every layout edge case without a browser.
//
// Geometry convention: a "horizontal" split lays its two children side by side
// (left = first, right = second) and a "vertical" split stacks them (top =
// first, bottom = second). `ratio` is the first child's share of the major
// axis and is clamped to [MIN_SPLIT_RATIO, MAX_SPLIT_RATIO].

export type SplitDirection = "horizontal" | "vertical";
export type FocusDirection = "left" | "right" | "up" | "down";

export const MAX_PANES_PER_TAB = 4;
export const MIN_SPLIT_RATIO = 0.15;
export const MAX_SPLIT_RATIO = 0.85;
export const DEFAULT_SPLIT_RATIO = 0.5;

export type SplitNode =
  | {
      readonly type: "leaf";
      readonly paneKey: string;
      readonly sessionId: string | null;
    }
  | {
      readonly type: "split";
      readonly direction: SplitDirection;
      readonly ratio: number;
      readonly first: SplitNode;
      readonly second: SplitNode;
    };

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type SplitResult =
  | { readonly ok: true; readonly root: SplitNode }
  | { readonly ok: false; readonly reason: "limit" | "not_found" };

export function createLeaf(paneKey: string, sessionId: string | null = null): SplitNode {
  return { type: "leaf", paneKey, sessionId };
}

export function clampRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return DEFAULT_SPLIT_RATIO;
  return Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, ratio));
}

export function listLeaves(node: SplitNode): SplitNode[] {
  if (node.type === "leaf") return [node];
  return [...listLeaves(node.first), ...listLeaves(node.second)];
}

export function countLeaves(node: SplitNode): number {
  if (node.type === "leaf") return 1;
  return countLeaves(node.first) + countLeaves(node.second);
}

export function findLeaf(node: SplitNode, paneKey: string): SplitNode | null {
  if (node.type === "leaf") return node.paneKey === paneKey ? node : null;
  return findLeaf(node.first, paneKey) ?? findLeaf(node.second, paneKey);
}

export function splitLeaf(
  node: SplitNode,
  targetPaneKey: string,
  direction: SplitDirection,
  newPaneKey: string,
  newSessionId: string | null = null,
): SplitResult {
  if (countLeaves(node) >= MAX_PANES_PER_TAB) {
    return { ok: false, reason: "limit" };
  }
  const next = splitAt(node, targetPaneKey, direction, newPaneKey, newSessionId);
  return next === null ? { ok: false, reason: "not_found" } : { ok: true, root: next };
}

function splitAt(
  node: SplitNode,
  targetPaneKey: string,
  direction: SplitDirection,
  newPaneKey: string,
  newSessionId: string | null,
): SplitNode | null {
  if (node.type === "leaf") {
    if (node.paneKey !== targetPaneKey) return null;
    return {
      type: "split",
      direction,
      ratio: DEFAULT_SPLIT_RATIO,
      first: node,
      second: createLeaf(newPaneKey, newSessionId),
    };
  }
  const first = splitAt(node.first, targetPaneKey, direction, newPaneKey, newSessionId);
  if (first !== null) return { ...node, first };
  const second = splitAt(node.second, targetPaneKey, direction, newPaneKey, newSessionId);
  if (second !== null) return { ...node, second };
  return null;
}

/**
 * Remove one leaf and promote the surviving sibling. Returns null when the
 * removed leaf was the last one in the tab.
 */
export function removeLeaf(node: SplitNode, targetPaneKey: string): SplitNode | null {
  if (node.type === "leaf") {
    return node.paneKey === targetPaneKey ? null : node;
  }
  const first = removeLeaf(node.first, targetPaneKey);
  const second = removeLeaf(node.second, targetPaneKey);
  if (first === null && second === null) return null;
  if (first === null) return second;
  if (second === null) return first;
  if (first === node.first && second === node.second) return node;
  return { ...node, first, second };
}

export function updateLeafSession(
  node: SplitNode,
  paneKey: string,
  sessionId: string | null,
): SplitNode {
  if (node.type === "leaf") {
    return node.paneKey === paneKey ? { ...node, sessionId } : node;
  }
  const first = updateLeafSession(node.first, paneKey, sessionId);
  const second = updateLeafSession(node.second, paneKey, sessionId);
  if (first === node.first && second === node.second) return node;
  return { ...node, first, second };
}

export function setSplitRatio(
  node: SplitNode,
  path: readonly ("first" | "second")[],
  ratio: number,
): SplitNode {
  const clamped = clampRatio(ratio);
  if (path.length === 0) {
    return node.type === "split" ? { ...node, ratio: clamped } : node;
  }
  if (node.type === "leaf") return node;
  const [head, ...rest] = path;
  if (head === "first") {
    return { ...node, first: setSplitRatio(node.first, rest, clamped) };
  }
  return { ...node, second: setSplitRatio(node.second, rest, clamped) };
}

/**
 * The rectangle of every leaf in a normalised 0..1 coordinate space. This is
 * the single source of truth for both `moveFocus` and the DOM renderer.
 */
export function leafRects(node: SplitNode): Map<string, Rect> {
  const rects = new Map<string, Rect>();
  walk(node, { x: 0, y: 0, width: 1, height: 1 }, rects);
  return rects;
}

function walk(node: SplitNode, rect: Rect, into: Map<string, Rect>): void {
  if (node.type === "leaf") {
    into.set(node.paneKey, rect);
    return;
  }
  const ratio = clampRatio(node.ratio);
  if (node.direction === "horizontal") {
    walk(
      node.first,
      { ...rect, width: rect.width * ratio },
      into,
    );
    walk(
      node.second,
      { ...rect, x: rect.x + rect.width * ratio, width: rect.width * (1 - ratio) },
      into,
    );
  } else {
    walk(
      node.first,
      { ...rect, height: rect.height * ratio },
      into,
    );
    walk(
      node.second,
      { ...rect, y: rect.y + rect.height * ratio, height: rect.height * (1 - ratio) },
      into,
    );
  }
}

interface Candidate {
  readonly paneKey: string;
  readonly distance: number;
  readonly offset: number;
  readonly x: number;
  readonly y: number;
}

const EPSILON = 1e-9;

/** Deterministic geometric neighbour lookup; falls back to the current key. */
export function moveFocus(
  node: SplitNode,
  currentPaneKey: string,
  direction: FocusDirection,
): string {
  const rects = leafRects(node);
  const current = rects.get(currentPaneKey);
  if (current === undefined) return currentPaneKey;
  const candidates: Candidate[] = [];
  for (const [paneKey, rect] of rects) {
    if (paneKey === currentPaneKey) continue;
    const candidate = neighbour(current, rect, direction, paneKey);
    if (candidate !== null) candidates.push(candidate);
  }
  if (candidates.length === 0) return currentPaneKey;
  candidates.sort((left, right) => {
    if (left.distance !== right.distance) return left.distance - right.distance;
    if (left.offset !== right.offset) return left.offset - right.offset;
    if (left.y !== right.y) return left.y - right.y;
    if (left.x !== right.x) return left.x - right.x;
    return left.paneKey.localeCompare(right.paneKey);
  });
  return candidates[0]!.paneKey;
}

function neighbour(
  current: Rect,
  rect: Rect,
  direction: FocusDirection,
  paneKey: string,
): Candidate | null {
  const currentLeft = current.x;
  const currentRight = current.x + current.width;
  const currentTop = current.y;
  const currentBottom = current.y + current.height;
  const rectLeft = rect.x;
  const rectRight = rect.x + rect.width;
  const rectTop = rect.y;
  const rectBottom = rect.y + rect.height;
  const verticalOverlap = Math.min(currentBottom, rectBottom) - Math.max(currentTop, rectTop);
  const horizontalOverlap = Math.min(currentRight, rectRight) - Math.max(currentLeft, rectLeft);
  const centerY = (rect.y + rect.height / 2) - (current.y + current.height / 2);
  const centerX = (rect.x + rect.width / 2) - (current.x + current.width / 2);
  if (direction === "left") {
    if (verticalOverlap <= EPSILON) return null;
    if (rectRight > currentLeft + EPSILON) return null;
    return {
      paneKey,
      distance: currentLeft - rectRight,
      offset: Math.abs(centerY),
      x: rect.x,
      y: rect.y,
    };
  }
  if (direction === "right") {
    if (verticalOverlap <= EPSILON) return null;
    if (rectLeft < currentRight - EPSILON) return null;
    return {
      paneKey,
      distance: rectLeft - currentRight,
      offset: Math.abs(centerY),
      x: rect.x,
      y: rect.y,
    };
  }
  if (direction === "up") {
    if (horizontalOverlap <= EPSILON) return null;
    if (rectBottom > currentTop + EPSILON) return null;
    return {
      paneKey,
      distance: currentTop - rectBottom,
      offset: Math.abs(centerX),
      x: rect.x,
      y: rect.y,
    };
  }
  if (horizontalOverlap <= EPSILON) return null;
  if (rectTop < currentBottom - EPSILON) return null;
  return {
    paneKey,
    distance: rectTop - currentBottom,
    offset: Math.abs(centerX),
    x: rect.x,
    y: rect.y,
  };
}

/** The exact JSON shape saved in `TabMeta`; no secrets, no scrollback. */
export function serializeSplitTree(node: SplitNode): SplitNode {
  return node;
}

function validPaneKey(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Rebuild a persisted tree. Malformed branches are dropped by promoting the
 * valid sibling; the result is null when nothing survives, when a pane key is
 * duplicated, or when the tree has more than four leaves.
 */
export function deserializeSplitTree(raw: unknown): SplitNode | null {
  const seen = new Set<string>();
  const parsed = parseNode(raw, seen, 0);
  if (parsed === null) return null;
  if (countLeaves(parsed) > MAX_PANES_PER_TAB) return null;
  return parsed;
}

function parseNode(raw: unknown, seen: Set<string>, depth: number): SplitNode | null {
  if (depth > 16 || typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.type === "leaf") {
    const paneKey = record.paneKey;
    if (!validPaneKey(paneKey) || seen.has(paneKey)) return null;
    seen.add(paneKey);
    const sessionId =
      typeof record.sessionId === "string" && record.sessionId.length > 0
        ? record.sessionId
        : null;
    return { type: "leaf", paneKey, sessionId };
  }
  if (record.type !== "split") return null;
  if (record.direction !== "horizontal" && record.direction !== "vertical") return null;
  const first = parseNode(record.first, seen, depth + 1);
  const second = parseNode(record.second, seen, depth + 1);
  if (first === null && second === null) return null;
  if (first === null) return second;
  if (second === null) return first;
  return {
    type: "split",
    direction: record.direction,
    ratio: clampRatio(typeof record.ratio === "number" ? record.ratio : DEFAULT_SPLIT_RATIO),
    first,
    second,
  };
}
