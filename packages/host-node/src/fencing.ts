// SPDX-License-Identifier: MIT
// WriteFence: per-pane monotonic sequence numbers. A write is accepted only
// when it is the next expected sequence; a duplicate, an older number or a gap
// is rejected with E_STALE_WRITE/409 so the caller can resynchronise.
//
// The fence is intentionally in-memory. It guards a live pane session, not
// durable state; a restarted pane starts a new sequence.

import { TermError } from "./errors.js";

export class WriteFence {
  readonly #last = new Map<number, number>();

  /** Last accepted sequence for a pane, or 0 when nothing has been accepted. */
  last(pane: number): number {
    return this.#last.get(pane) ?? 0;
  }

  /**
   * Accept `seq` for `pane` when it is exactly the next number.
   * @returns true on success
   * @throws TermError E_STALE_WRITE (status 409) with expected/got details
   */
  accept(pane: number, seq: number): true {
    if (!Number.isInteger(pane) || pane < 0) {
      throw new TermError("E_STALE_WRITE", "pane must be a non-negative integer", {
        status: 409,
        expected: 0,
        got: seq,
        details: { expected: 0, got: seq },
      });
    }
    const last = this.#last.get(pane) ?? 0;
    const expected = last + 1;
    if (!Number.isInteger(seq) || seq !== expected) {
      const reason = !Number.isInteger(seq) ? "invalid" : seq < expected ? "duplicate" : "gap";
      throw new TermError("E_STALE_WRITE", `stale write for pane ${pane}: ${reason}`, {
        status: 409,
        expected,
        got: seq,
        details: { pane, expected, got: seq, reason },
      });
    }
    this.#last.set(pane, seq);
    return true;
  }

  /** Forget a pane's sequence; the next accepted number is 1 again. */
  reset(pane: number): void {
    this.#last.delete(pane);
  }

  /**
   * Advance the pane by one for a host-initiated write (an approved or auto
   * scriptlet). The returned sequence is the one the host consumed; the next
   * client sequence is `reserved + 1`. Broadcast that number so a connected
   * UI can resynchronise instead of being rejected as stale.
   */
  hostWrite(pane: number): number {
    if (!Number.isInteger(pane) || pane < 0) {
      throw new TermError("E_STALE_WRITE", "pane must be a non-negative integer", {
        status: 409,
        expected: 0,
        got: 0,
        details: { expected: 0, got: 0 },
      });
    }
    const seq = (this.#last.get(pane) ?? 0) + 1;
    this.#last.set(pane, seq);
    return seq;
  }
}
