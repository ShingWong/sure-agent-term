// SPDX-License-Identifier: MIT
// FakeBrain behaviour: deterministic ingest/query, stable ordering, bounds,
// empty queries and instance isolation.

import { test } from "node:test";
import assert from "node:assert/strict";

import { FakeBrain, createFakeBrain } from "../dist/index.js";

function turn(id, text, paneId = 0) {
  return { id, paneId, role: "assistant", text, at: "2026-01-01T00:00:00.000Z" };
}

test("ingests turns and queries matching siblings", async () => {
  const brain = new FakeBrain();
  await brain.ingestTurn(turn("a", "alpha beta"));
  await brain.ingestTurn(turn("b", "alpha"));
  await brain.ingestTurn(turn("c", "gamma"));

  const results = await brain.querySiblings({ text: "alpha" });
  assert.deepEqual(results.map((item) => item.id), ["a", "b"]);
  assert.deepEqual(results[0], { id: "a", text: "alpha beta", score: 1 });
});

test("orders by score then id, identically across calls", async () => {
  const brain = new FakeBrain();
  await brain.ingestTurn(turn("b", "alpha beta"));
  await brain.ingestTurn(turn("a", "alpha beta"));
  await brain.ingestTurn(turn("c", "alpha"));

  const first = await brain.querySiblings({ text: "alpha beta" });
  const second = await brain.querySiblings({ text: "alpha beta" });
  assert.deepEqual(first, second);
  assert.deepEqual(first.map((item) => [item.id, item.score]), [
    ["a", 2],
    ["b", 2],
    ["c", 1],
  ]);
});

test("rejects invalid limits/pane ids and tokenizes Unicode", async () => {
  const brain = new FakeBrain();
  await assert.rejects(
    brain.querySiblings({ text: "x", limit: -1 }),
    (error) => error.code === "E_BRAIN_INVALID",
  );
  await assert.rejects(
    brain.ingestTurn(turn("bad", "x", 1.5)),
    (error) => error.code === "E_BRAIN_INVALID",
  );
  await brain.ingestTurn(turn("unicode", "café résumé"));
  const results = await brain.querySiblings({ text: "CAFÉ" });
  assert.deepEqual(results.map((item) => item.id), ["unicode"]);
});

test("bounds the default result set and respects an explicit limit", async () => {
  const brain = new FakeBrain();
  for (let index = 1; index <= 12; index += 1) {
    const id = `t${String(index).padStart(2, "0")}`;
    await brain.ingestTurn(turn(id, "match"));
  }
  const byDefault = await brain.querySiblings({ text: "match" });
  assert.equal(byDefault.length, 8);
  assert.deepEqual(byDefault.map((item) => item.id), [
    "t01",
    "t02",
    "t03",
    "t04",
    "t05",
    "t06",
    "t07",
    "t08",
  ]);
  assert.equal((await brain.querySiblings({ text: "match", limit: 3 })).length, 3);
  assert.deepEqual(await brain.querySiblings({ text: "match", limit: 0 }), []);
});

test("an empty query returns nothing", async () => {
  const brain = createFakeBrain();
  await brain.ingestTurn(turn("a", "alpha"));
  assert.deepEqual(await brain.querySiblings({ text: "" }), []);
  assert.deepEqual(await brain.querySiblings({ text: "   " }), []);
  assert.deepEqual(await brain.querySiblings({ text: "nope" }), []);
});

test("re-ingesting an id replaces the turn instead of duplicating it", async () => {
  const brain = new FakeBrain();
  await brain.ingestTurn(turn("a", "first value"));
  await brain.ingestTurn(turn("a", "second value"));
  assert.deepEqual(await brain.querySiblings({ text: "first" }), []);
  assert.deepEqual((await brain.querySiblings({ text: "second" })).map((item) => item.id), ["a"]);
});

test("instances do not share memory", async () => {
  const one = new FakeBrain();
  const two = new FakeBrain();
  await one.ingestTurn(turn("a", "alpha"));
  assert.equal((await one.querySiblings({ text: "alpha" })).length, 1);
  assert.deepEqual(await two.querySiblings({ text: "alpha" }), []);
});

test("rejects malformed turns and queries with E_BRAIN_INVALID", async () => {
  const brain = new FakeBrain();
  await assert.rejects(
    brain.ingestTurn({ id: "", text: "x", paneId: 0, role: "assistant", at: "now" }),
    (error) => error.code === "E_BRAIN_INVALID",
  );
  await assert.rejects(
    brain.ingestTurn({ id: "a", text: "x", paneId: 0, role: "invalid", at: "now" }),
    (error) => error.code === "E_BRAIN_INVALID",
  );
  await assert.rejects(
    brain.querySiblings({ text: 42 }),
    (error) => error.code === "E_BRAIN_INVALID",
  );
});
