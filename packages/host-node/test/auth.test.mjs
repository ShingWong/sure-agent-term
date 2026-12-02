// SPDX-License-Identifier: MIT
// TermAuth behaviour: bootstrap, login/deny/logout, session expiry and the
// guarantee that passwords and tokens are never written to the console.

import { test } from "node:test";
import assert from "node:assert/strict";

import { TermAuth, authDeniedEvent } from "../dist/index.js";

const EMAIL = "admin@example.com";
const PASSWORD = ["Local", "Admin", "1"].join("");

function env(extra = {}) {
  return {
    SURE_TERM_ADMIN_EMAIL: EMAIL,
    SURE_TERM_ADMIN_PASSWORD: PASSWORD,
    ...extra,
  };
}

function code(expected) {
  return (error) => error.code === expected;
}

test("bootstraps a local admin, logs in and elevates the role", async () => {
  const auth = await TermAuth.create({ env: env() });
  const session = await auth.login(EMAIL, PASSWORD);
  assert.equal(typeof session.token, "string");
  assert.ok(session.token.length > 0);
  assert.equal(session.identity.metadata.email, EMAIL);
  assert.deepEqual(session.identity.roles, ["user", "admin"]);
  assert.ok(session.expiresAt > Date.now());

  const live = await auth.session(session.token);
  assert.equal(live.token, session.token);
  assert.deepEqual(live.identity.roles, ["user", "admin"]);
  assert.deepEqual(await auth.identity(session.token), live.identity);
  assert.equal(await auth.session("not-a-token"), null);
  assert.equal(await auth.identity("not-a-token"), null);
});

test("removes the bootstrap password from the default host environment", async (t) => {
  const saved = {
    email: process.env.SURE_TERM_ADMIN_EMAIL,
    password: process.env.SURE_TERM_ADMIN_PASSWORD,
  };
  process.env.SURE_TERM_ADMIN_EMAIL = `bootstrap-${Date.now()}@example.com`;
  process.env.SURE_TERM_ADMIN_PASSWORD = "Bootstrap1";
  t.after(() => {
    if (saved.email === undefined) delete process.env.SURE_TERM_ADMIN_EMAIL;
    else process.env.SURE_TERM_ADMIN_EMAIL = saved.email;
    if (saved.password === undefined) delete process.env.SURE_TERM_ADMIN_PASSWORD;
    else process.env.SURE_TERM_ADMIN_PASSWORD = saved.password;
  });
  await TermAuth.create();
  assert.equal(process.env.SURE_TERM_ADMIN_PASSWORD, undefined);
});

test("denies a wrong password with E_AUTH_DENIED and no user enumeration", async () => {
  const auth = await TermAuth.create({ env: env() });
  await assert.rejects(auth.login(EMAIL, "WrongPass1"), code("E_AUTH_DENIED"));
  await assert.rejects(auth.login("nobody@example.com", "WrongPass1"), code("E_AUTH_DENIED"));
  const session = await auth.login(EMAIL, PASSWORD);
  assert.ok(session.token);
});

test("logout invalidates the session", async () => {
  const auth = await TermAuth.create({ env: env() });
  const session = await auth.login(EMAIL, PASSWORD);
  await auth.logout(session.token);
  assert.equal(await auth.session(session.token), null);
  assert.equal(await auth.identity(session.token), null);
  await auth.logout(session.token);
});

test("expired sessions are rejected", async () => {
  const auth = await TermAuth.create({ env: env(), sessionMaxAgeMs: 20 });
  const session = await auth.login(EMAIL, PASSWORD);
  assert.ok(await auth.session(session.token));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(await auth.session(session.token), null);
  assert.equal(await auth.identity(session.token), null);
});

test("bootstrap refuses a missing password rather than creating an open admin", async () => {
  await assert.rejects(
    TermAuth.create({ env: { SURE_TERM_ADMIN_EMAIL: EMAIL } }),
    code("E_AUTH_CONFIG"),
  );
});

test("missing admin env leaves the adapter empty", async () => {
  const auth = await TermAuth.create({ env: {} });
  await assert.rejects(auth.login(EMAIL, PASSWORD), code("E_AUTH_DENIED"));
});

test("never writes a password or token to the console", async () => {
  const captured = [];
  const methods = ["log", "info", "warn", "error", "debug"];
  const original = {};
  for (const method of methods) {
    original[method] = console[method];
    console[method] = (...args) => captured.push(args.map(String).join(" "));
  }
  try {
    const auth = await TermAuth.create({ env: env() });
    const session = await auth.login(EMAIL, PASSWORD);
    await auth.session(session.token);
    await auth.identity(session.token);
    await auth.logout(session.token);
    assert.equal(captured.join("\n").includes(PASSWORD), false);
    assert.equal(captured.join("\n").includes(session.token), false);
  } finally {
    for (const method of methods) console[method] = original[method];
  }
});

test("authDeniedEvent carries no credential material", () => {
  const identity = { id: "u1", roles: ["user"], metadata: { email: EMAIL } };
  const event = authDeniedEvent(identity, "pane.write", "not the owner", "pane");
  assert.equal(event.kind, "auth:denied");
  assert.equal(event.identity, identity);
  assert.equal(event.action, "pane.write");
  assert.equal(event.entityType, "pane");
  assert.equal(event.reason, "not the owner");
  assert.equal(typeof event.timestamp, "number");
  assert.equal("token" in event, false);
  assert.equal(JSON.stringify(event).includes(PASSWORD), false);
});
