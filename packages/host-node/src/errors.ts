// SPDX-License-Identifier: MIT
// Stable host-side error codes. Every public failure in packages/host-node
// carries one of these codes; docs/errors.md is the contract for their meaning.

/** A host-side failure with a stable, documented code. */
export class TermError extends Error {
  readonly code: string;
  readonly status?: number;
  /** Fence details, also present in `details` for structured consumers. */
  readonly expected?: number;
  readonly got?: number;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: string,
    message: string,
    options: {
      status?: number;
      expected?: number;
      got?: number;
      details?: Readonly<Record<string, unknown>>;
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "TermError";
    this.code = code;
    this.status = options.status;
    this.expected = options.expected;
    this.got = options.got;
    this.details = options.details;
  }
}

/** True when `error` is a TermError with the given code. */
export function isTermError(error: unknown, code?: string): error is TermError {
  return error instanceof TermError && (code === undefined || error.code === code);
}
