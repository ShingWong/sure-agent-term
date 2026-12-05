// SPDX-License-Identifier: MIT
// Approval queue: summaries never carry the body, approve takes exactly once,
// deny discards, expiry is deterministic and a full queue is bounded.

import { test } from "node:test";
import assert from "node:assert/strict";

import { ApprovalStore, APPROVAL_DEFAULT_TTL_MS } from "../dist/index.js";

const BODY = ["echo", "approved", "body"].join(" ");

function storeAt(clock, ttlMs = 1000) {
  return new ApprovalStore({ ttlMs, now: () => clock.value, maxPending: 2 });
}

function request(overrides = {}) {
  return {
    scriptletId: 7,
    sessionId: "ses_test",
    pane: 3,
    name: "Deploy check",
    body: BODY,
    ...overrides,
  };
}

test("a pending summary never contains the scriptlet body", () => {
  const clock = { value: 1000 };
  const approvals = storeAt(clock);
  const summary = approvals.create(request());

  assert.match(summary.id, /^apr_/);
  assert.deepEqual(Object.keys(summary).sort(), [
    "createdAt",
    "id",
    "name",
    "pane",
    "scriptletId",
    "sessionId",
  ]);
  assert.equal(JSON.stringify(summary).includes(BODY), false);
  assert.equal(JSON.stringify(approvals.list()).includes(BODY), false);
  assert.equal(approvals.ttlMs, 1000);
});

test("closing a pane cancels only its pending approvals", () => {
  const clock = { value: 1000 };
  const approvals = storeAt(clock);
  const first = approvals.create(request({ pane: 3 }));
  const second = approvals.create(request({ pane: 4, scriptletId: 8 }));
  assert.equal(approvals.cancelForPane(3), 1);
  assert.deepEqual(approvals.list().map((item) => item.id), [second.id]);
  assert.equal(approvals.cancelForPane(3), 0);
  assert.equal(approvals.list().some((item) => item.id === first.id), false);
});

test("closing a session cancels only its pending approvals", () => {
  const clock = { value: 1000 };
  const approvals = storeAt(clock);
  const first = approvals.create(request({ sessionId: "ses_a", pane: 3 }));
  const second = approvals.create(request({ sessionId: "ses_b", pane: 4, scriptletId: 8 }));
  assert.equal(approvals.cancelSession("ses_a"), 1);
  assert.deepEqual(approvals.list().map((item) => item.id), [second.id]);
  assert.equal(approvals.cancelSession("ses_a"), 0);
  assert.equal(approvals.list().some((item) => item.id === first.id), false);
});

test("take returns the body once and removes the approval", () => {
  const clock = { value: 1000 };
  const approvals = storeAt(clock);
  const summary = approvals.create(request());

  const taken = approvals.take(summary.id);
  assert.equal(taken.body, BODY);
  assert.equal(taken.pane, 3);
  assert.equal(taken.scriptletId, 7);
  assert.equal(taken.sessionId, "ses_test");
  assert.equal(approvals.size(), 0);
  assert.throws(
    () => approvals.take(summary.id),
    (error) => error.code === "E_APPROVAL_NOT_FOUND" && error.status === 409,
  );
});

test("deny removes without returning the body", () => {
  const clock = { value: 1000 };
  const approvals = storeAt(clock);
  const summary = approvals.create(request());
  const denied = approvals.deny(summary.id);

  assert.equal(JSON.stringify(denied).includes(BODY), false);
  assert.equal(approvals.size(), 0);
  assert.throws(
    () => approvals.deny(summary.id),
    (error) => error.code === "E_APPROVAL_NOT_FOUND" && error.status === 409,
  );
});

test("approvals expire after the TTL and unknown ids are 409", () => {
  const clock = { value: 1000 };
  const approvals = storeAt(clock, 500);
  const summary = approvals.create(request());

  clock.value += 499;
  assert.equal(approvals.size(), 1);
  clock.value += 1;
  assert.equal(approvals.size(), 0);
  assert.deepEqual(approvals.list(), []);
  assert.throws(
    () => approvals.take(summary.id),
    (error) => error.code === "E_APPROVAL_NOT_FOUND" && error.status === 409,
  );
  assert.throws(
    () => approvals.take("apr_missing"),
    (error) => error.code === "E_APPROVAL_NOT_FOUND" && error.status === 409,
  );
});

test("the pending queue is bounded", () => {
  const clock = { value: 1000 };
  const approvals = storeAt(clock);
  approvals.create(request({ scriptletId: 1 }));
  approvals.create(request({ scriptletId: 2 }));
  assert.throws(
    () => approvals.create(request({ scriptletId: 3 })),
    (error) => error.code === "E_APPROVAL_LIMIT" && error.status === 429,
  );
});

test("the default TTL is five minutes", () => {
  assert.equal(APPROVAL_DEFAULT_TTL_MS, 5 * 60 * 1000);
  assert.equal(new ApprovalStore().ttlMs, APPROVAL_DEFAULT_TTL_MS);
});
