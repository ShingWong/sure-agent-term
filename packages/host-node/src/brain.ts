// SPDX-License-Identifier: MIT
// FakeBrain: a deterministic in-memory BrainPort for tests and offline use. It
// has no network, clock or global state, returns stable ordering and bounds the
// result count. The real Positronic adapter is M4.

import { TermError } from "./errors.js";
import type { BrainPort, BrainQuery, BrainSibling, BrainTurn, FakeBrainPort } from "./ports.js";

const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 100;

function tokens(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter((word) => word.length > 0);
  return new Set(words);
}

function boundedLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 0) {
    throw new TermError("E_BRAIN_INVALID", "brain query limit must be a non-negative integer");
  }
  return Math.min(MAX_LIMIT, limit);
}

export class FakeBrain implements FakeBrainPort {
  readonly deterministic = true as const;
  readonly #turns = new Map<string, BrainTurn>();

  async ingestTurn(turn: BrainTurn): Promise<void> {
    if (
      turn === null ||
      typeof turn !== "object" ||
      typeof turn.id !== "string" ||
      turn.id.length === 0 ||
      typeof turn.text !== "string" ||
      typeof turn.paneId !== "number" ||
      !Number.isInteger(turn.paneId) ||
      turn.paneId < 0 ||
      !["user", "assistant", "system"].includes(turn.role) ||
      typeof turn.at !== "string"
    ) {
      throw new TermError("E_BRAIN_INVALID", "brain turn has the wrong shape");
    }
    // Replace by id so replaying a turn never duplicates a sibling.
    this.#turns.set(turn.id, { ...turn });
  }

  async querySiblings(query: BrainQuery): Promise<readonly BrainSibling[]> {
    if (query === null || typeof query !== "object" || typeof query.text !== "string") {
      throw new TermError("E_BRAIN_INVALID", "brain query has the wrong shape");
    }
    const wanted = tokens(query.text);
    const limit = boundedLimit(query.limit);
    if (wanted.size === 0 || limit === 0) return [];

    const scored: Array<BrainSibling & { score: number }> = [];
    for (const turn of this.#turns.values()) {
      const have = tokens(turn.text);
      let score = 0;
      for (const word of wanted) {
        if (have.has(word)) score += 1;
      }
      if (score > 0) {
        scored.push({ id: turn.id, text: turn.text, score });
      }
    }

    // Stable even when scores tie: score descending, then id ascending.
    scored.sort((a, b) => (b.score - a.score) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return scored.slice(0, limit).map(({ id, text, score }) => ({ id, text, score }));
  }
}

/** Factory form for dependency injection. */
export function createFakeBrain(): FakeBrainPort {
  return new FakeBrain();
}
