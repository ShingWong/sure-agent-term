// SPDX-License-Identifier: MIT
// TermAuth: a thin host wrapper around sure-state's createSimpleAuth. It adds a
// bootstrap local admin, a stable E_AUTH_DENIED code, an auth:denied event
// payload helper and the rule that passwords and tokens are never logged.
//
// Sessions live in memory in M2 (createSimpleAuth's MemorySessionStore). A host
// restart therefore signs every session out; clients must log in again. The
// M2b server documents the same behaviour at the WebSocket boundary.

import { createSimpleAuth } from "@shing.wong/sure-state";
import type {
  AuthAdapter,
  AuthEventPayload,
  Identity,
  SimpleAuthOptions,
  Session,
} from "@shing.wong/sure-state";

import { TermError } from "./errors.js";

export interface AuthSession {
  readonly token: string;
  readonly identity: Identity;
  readonly expiresAt: number;
}

export interface TermAuthOptions {
  /** Environment source; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Inject a configured adapter (tests/embedding). */
  adapter?: AuthAdapter;
  /** Session lifetime; createSimpleAuth defaults to 24 hours. */
  sessionMaxAgeMs?: number;
  /** Password policy passed to createSimpleAuth for bootstrap registration. */
  passwordPolicy?: SimpleAuthOptions["passwordPolicy"];
}

/** The payload shape the product layer will map onto an `error` event. */
export interface AuthDeniedEvent {
  readonly kind: "auth:denied";
  readonly identity: Identity | null;
  readonly action: string;
  readonly entityType?: string;
  readonly reason: string;
  readonly timestamp: number;
}

export function authDeniedEvent(
  identity: Identity | null,
  action: string,
  reason: string,
  entityType?: string,
): AuthDeniedEvent {
  return { kind: "auth:denied", identity, action, entityType, reason, timestamp: Date.now() };
}

function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

function adminEmailFromEnv(env: NodeJS.ProcessEnv): string | null {
  const raw = env.SURE_TERM_ADMIN_EMAIL;
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  return normaliseEmail(raw);
}

function asAuthSession(session: Session): AuthSession {
  return {
    token: session.token,
    identity: session.identity,
    expiresAt: session.expiresAt,
  };
}

/**
 * Password and token logging is a security defect. TermAuth itself never calls
 * console; this helper exists so the denial path can be tested the same way.
 */
export class TermAuth {
  readonly #adapter: AuthAdapter;
  readonly #adminEmail: string | null;

  private constructor(adapter: AuthAdapter, adminEmail: string | null) {
    this.#adapter = adapter;
    this.#adminEmail = adminEmail;
  }

  /**
   * Create the adapter, bootstrap a local admin when both
   * SURE_TERM_ADMIN_EMAIL and SURE_TERM_ADMIN_PASSWORD are set, and return the
   * wrapper. The bootstrap session is logged out immediately: it exists only to
   * register the user.
   */
  static async create(options: TermAuthOptions = {}): Promise<TermAuth> {
    const env = options.env ?? process.env;
    const adminEmail = adminEmailFromEnv(env);
    const adapter =
      options.adapter ??
      createSimpleAuth({
        sessions: { maxAgeMs: options.sessionMaxAgeMs },
        passwordPolicy: options.passwordPolicy,
      });

    if (adminEmail !== null) {
      const password = env.SURE_TERM_ADMIN_PASSWORD;
      if (typeof password !== "string" || password.length === 0) {
        throw new TermError(
          "E_AUTH_CONFIG",
          "SURE_TERM_ADMIN_EMAIL is set but SURE_TERM_ADMIN_PASSWORD is missing",
        );
      }
      try {
        const session = await adapter.register({ email: adminEmail, password });
        await adapter.logout(session.token);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/already registered/i.test(message)) {
          throw new TermError("E_AUTH_CONFIG", "local admin bootstrap failed", { cause: error });
        }
      }
      // The password has done its one job (bootstrap). Keeping it in the host
      // environment would hand it to every local PTY and any env dump.
      if (env === process.env) delete env.SURE_TERM_ADMIN_PASSWORD;
    }

    return new TermAuth(adapter, adminEmail);
  }

  /** True when SURE_TERM_ADMIN_EMAIL was set at bootstrap time. */
  get adminConfigured(): boolean {
    return this.#adminEmail !== null;
  }

  /** True when the identity is the bootstrapped local admin. */
  #isAdmin(identity: Identity | null): boolean {
    if (identity === null || this.#adminEmail === null) return false;
    const email = identity.metadata?.email;
    return typeof email === "string" && normaliseEmail(email) === this.#adminEmail;
  }

  #elevate(identity: Identity): Identity {
    if (!this.#isAdmin(identity) || identity.roles.includes("admin")) return identity;
    return { ...identity, roles: [...identity.roles, "admin"] };
  }

  async login(email: string, password: string): Promise<AuthSession> {
    if (typeof email !== "string" || typeof password !== "string") {
      throw new TermError("E_AUTH_DENIED", "authentication denied", { status: 401 });
    }
    try {
      const session = await this.#adapter.login({ email: normaliseEmail(email), password });
      return asAuthSession({ ...session, identity: this.#elevate(session.identity) });
    } catch (error) {
      throw new TermError("E_AUTH_DENIED", "authentication denied", {
        status: 401,
        cause: error,
      });
    }
  }

  async logout(token: string): Promise<void> {
    if (typeof token !== "string" || token.length === 0) return;
    await this.#adapter.logout(token);
  }

  /** Return the live session or null. Expired sessions are removed by sure-state. */
  async session(token: string): Promise<AuthSession | null> {
    if (typeof token !== "string" || token.length === 0) return null;
    const session = await this.#adapter.getSession(token);
    if (session === null) return null;
    return asAuthSession({ ...session, identity: this.#elevate(session.identity) });
  }

  /** Return the identity or null. */
  async identity(token: string): Promise<Identity | null> {
    if (typeof token !== "string" || token.length === 0) return null;
    const identity = await this.#adapter.authenticate(token);
    return identity === null ? null : this.#elevate(identity);
  }

  /** Adapter event subscription, forwarded for the M2b event bridge. */
  on<E extends keyof AuthEventPayload>(
    event: E,
    handler: (payload: AuthEventPayload[E]) => void,
  ): () => void {
    return this.#adapter.on(event, handler as never);
  }
}

/** Factory alias for callers that prefer a function over a static method. */
export async function createTermAuth(options: TermAuthOptions = {}): Promise<TermAuth> {
  return TermAuth.create(options);
}
