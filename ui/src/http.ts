// SPDX-License-Identifier: MIT
// Authenticated host API client. The shell adds the CSRF header on every
// request; the host owns the cookie, Origin/Host checks and JSON contract.

export interface HttpError extends Error {
  status?: number;
  body?: Record<string, unknown> | null;
}

export async function api(
  path: string,
  options: { method?: string; body?: unknown } = {},
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = { "x-sure-term": "1" };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  let response: Response;
  try {
    response = await fetch(path, {
      method: options.method ?? "GET",
      credentials: "same-origin",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  } catch (error) {
    const failure = new Error("the host could not be reached") as HttpError;
    (failure as { cause?: unknown }).cause = error;
    throw failure;
  }
  const text = await response.text();
  let body: Record<string, unknown> | null = null;
  if (text.length > 0) {
    try {
      const parsed: unknown = JSON.parse(text);
      body =
        typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
    } catch {
      body = null;
    }
  }
  if (!response.ok) {
    const message =
      body !== null && typeof body.message === "string"
        ? body.message
        : `request failed with status ${response.status}`;
    const failure = new Error(message) as HttpError;
    failure.status = response.status;
    failure.body = body;
    throw failure;
  }
  return body ?? {};
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  return "unexpected error";
}

export function adminConfiguredFrom(error: unknown): boolean | null {
  const body = (error as HttpError).body;
  const details = body?.details;
  if (typeof details !== "object" || details === null) return null;
  const value = (details as Record<string, unknown>).adminConfigured;
  return typeof value === "boolean" ? value : null;
}

export function missingAdminMessage(): string {
  return "No local admin is configured. Set SURE_TERM_ADMIN_EMAIL and SURE_TERM_ADMIN_PASSWORD, restart the host, then sign in.";
}
