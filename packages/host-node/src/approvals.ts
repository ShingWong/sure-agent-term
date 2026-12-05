// SPDX-License-Identifier: MIT
// Pending scriptlet approvals. A semi-auto scriptlet run never writes to a
// pane: the host keeps the body in this in-memory queue until an authenticated
// caller approves or denies it. Bodies are never persisted and never returned
// in a summary, so the approval list is safe to render and log.
//
// Expiry is lazy: list/approve/deny sweep expired entries first. That keeps a
// host with no open UI from holding a body after its TTL. The clock is
// injectable so the expiry rule is deterministic in tests.

import { randomUUID } from "node:crypto";

import { TermError } from "./errors.js";

export const APPROVAL_DEFAULT_TTL_MS = 5 * 60 * 1000;
export const APPROVAL_MAX_PENDING = 128;

export interface ApprovalInput {
  scriptletId: number;
  /** Stable session id; survives detach/reattach under a new pane id. */
  sessionId: string;
  /** Current relay pane id, if the approval was created while attached. */
  pane?: number;
  name: string;
  body: string;
}

export interface ApprovalSummary {
  readonly id: string;
  readonly scriptletId: number;
  readonly sessionId: string;
  readonly pane: number | null;
  readonly name: string;
  readonly createdAt: string;
}

/** The body is returned only to the execution path that writes it once. */
export interface ApprovalExecution extends ApprovalSummary {
  readonly body: string;
}

interface ApprovalRecord extends ApprovalExecution {
  readonly expiresAt: number;
}

export interface ApprovalStoreOptions {
  /** Lifetime of a pending approval. Defaults to five minutes. */
  ttlMs?: number;
  /** Inclusive pending ceiling; a full queue rejects with E_APPROVAL_LIMIT. */
  maxPending?: number;
  /** Injectable clock (epoch milliseconds). */
  now?: () => number;
}

function positiveInteger(value: number | undefined, fallback: number, field: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) {
    throw new TermError("E_STORE_INVALID", `${field} must be a positive integer`, {
      status: 500,
    });
  }
  return value;
}

function notFound(id: string): TermError {
  return new TermError("E_APPROVAL_NOT_FOUND", `approval '${id}' does not exist or has expired`, {
    status: 409,
  });
}

/**
 * Queue of semi-auto runs awaiting an explicit approval.
 *
 * Each approval owns a snapshot of the scriptlet body taken when the run was
 * requested. Editing the scriptlet afterwards cannot change what an already
 * confirmed request will execute.
 */
export class ApprovalStore {
  readonly #ttlMs: number;
  readonly #maxPending: number;
  readonly #now: () => number;
  readonly #pending = new Map<string, ApprovalRecord>();

  constructor(options: ApprovalStoreOptions = {}) {
    this.#ttlMs = positiveInteger(options.ttlMs, APPROVAL_DEFAULT_TTL_MS, "ttlMs");
    this.#maxPending = positiveInteger(options.maxPending, APPROVAL_MAX_PENDING, "maxPending");
    this.#now = options.now ?? Date.now;
  }

  get ttlMs(): number {
    return this.#ttlMs;
  }

  /** Drop every expired record. Returns how many were removed. */
  sweep(): number {
    const at = this.#now();
    let removed = 0;
    for (const [id, record] of this.#pending) {
      if (at >= record.expiresAt) {
        this.#pending.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  /** Enqueue a semi-auto run and return the non-sensitive summary. */
  create(input: ApprovalInput): ApprovalSummary {
    this.sweep();
    if (this.#pending.size >= this.#maxPending) {
      throw new TermError(
        "E_APPROVAL_LIMIT",
        "too many scriptlet approvals are pending; approve or deny one first",
        { status: 429 },
      );
    }
    const createdAt = new Date(this.#now()).toISOString();
    const record: ApprovalRecord = {
      id: `apr_${randomUUID()}`,
      scriptletId: input.scriptletId,
      sessionId: input.sessionId,
      pane: input.pane ?? null,
      name: input.name,
      body: input.body,
      createdAt,
      expiresAt: this.#now() + this.#ttlMs,
    };
    this.#pending.set(record.id, record);
    return this.summary(record);
  }

  /** Pending summaries, oldest first. Expired records are swept first. */
  list(): ApprovalSummary[] {
    this.sweep();
    return [...this.#pending.values()]
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))
      .map((record) => this.summary(record));
  }

  /**
   * Remove and return an approval. The caller writes the body exactly once and
   * must not call this again for the same id: a second call is a 409.
   */
  /** Drop pending approvals bound to a pane that has closed. */
  cancelForPane(pane: number): number {
    let removed = 0;
    for (const [id, record] of this.#pending) {
      if (record.pane !== pane) continue;
      this.#pending.delete(id);
      removed += 1;
    }
    return removed;
  }

  /** Drop pending approvals bound to a session that ended or opted out. */
  cancelSession(sessionId: string): number {
    let removed = 0;
    for (const [id, record] of this.#pending) {
      if (record.sessionId !== sessionId) continue;
      this.#pending.delete(id);
      removed += 1;
    }
    return removed;
  }

  take(id: string): ApprovalExecution {
    this.sweep();
    const record = this.#pending.get(id);
    if (record === undefined) throw notFound(id);
    this.#pending.delete(id);
    return {
      id: record.id,
      scriptletId: record.scriptletId,
      sessionId: record.sessionId,
      pane: record.pane,
      name: record.name,
      createdAt: record.createdAt,
      body: record.body,
    };
  }

  /** Discard an approval without writing anything. */
  deny(id: string): ApprovalSummary {
    this.sweep();
    const record = this.#pending.get(id);
    if (record === undefined) throw notFound(id);
    this.#pending.delete(id);
    return this.summary(record);
  }

  /** Pending count after a sweep; used by the server and tests. */
  size(): number {
    this.sweep();
    return this.#pending.size;
  }

  private summary(record: ApprovalRecord): ApprovalSummary {
    return {
      id: record.id,
      scriptletId: record.scriptletId,
      sessionId: record.sessionId,
      pane: record.pane,
      name: record.name,
      createdAt: record.createdAt,
    };
  }
}
