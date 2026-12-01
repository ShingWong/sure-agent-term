// SPDX-License-Identifier: MIT
// Vault behaviour: AES-256-GCM round-trip, independent records, wrong
// passphrase, tamper detection, lock/unlock, no plaintext and file mode.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TermStore, Vault } from "../dist/index.js";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-term-vault-"));
  const store = new TermStore({ home: dir });
  const vault = new Vault(store);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, vault };
}

function code(expected) {
  return (error) => error.code === expected;
}

test("locked vault rejects reads with E_VAULT_LOCKED", async (t) => {
  const { vault } = fixture(t);
  await assert.rejects(vault.get("missing"), code("E_VAULT_LOCKED"));
  await assert.rejects(vault.set("missing", Buffer.from("x")), code("E_VAULT_LOCKED"));
  await assert.rejects(vault.list(), code("E_VAULT_LOCKED"));
  await assert.rejects(vault.delete("missing"), code("E_VAULT_LOCKED"));
});

test("round-trips bytes and lists names", async (t) => {
  const { vault } = fixture(t);
  await vault.unlock("correct horse battery staple");
  const value = Buffer.from([0, 1, 2, 250, 251, 252]);
  await vault.set("alpha", value);
  assert.deepEqual(Buffer.from(await vault.get("alpha")), value);
  await vault.set("empty", new Uint8Array());
  assert.deepEqual(Buffer.from(await vault.get("empty")), Buffer.alloc(0));
  await vault.set("string", "utf8 value");
  assert.equal(Buffer.from(await vault.get("string")).toString(), "utf8 value");
  assert.equal(await vault.get("absent"), null);
  assert.deepEqual(await vault.list(), ["alpha", "empty", "string"]);
  assert.equal(await vault.delete("alpha"), true);
  assert.equal(await vault.delete("alpha"), false);
  assert.equal(await vault.get("alpha"), null);
});

test("records are independent, fresh nonces and bound to the name", async (t) => {
  const { store, vault } = fixture(t);
  await vault.unlock("passphrase-1");
  await vault.set("one", Buffer.from("same"));
  await vault.set("two", Buffer.from("same"));
  const one = store.secrets.get("one");
  const two = store.secrets.get("two");
  assert.notEqual(one.iv, two.iv);
  assert.notEqual(one.ciphertext, two.ciphertext);
  assert.deepEqual(Buffer.from(await vault.get("one")), Buffer.from("same"));
  assert.deepEqual(Buffer.from(await vault.get("two")), Buffer.from("same"));

  // Copying the sealed record under another name must fail the AAD check.
  store.secrets.put("copy", one.ciphertext, one.iv, one.tag);
  await assert.rejects(vault.get("copy"), code("E_VAULT_DECRYPT"));
  assert.deepEqual(await vault.list(), ["copy", "one", "two"]);
});

test("wrong passphrase is E_VAULT_DECRYPT and leaves the vault locked", async (t) => {
  const { vault } = fixture(t);
  await vault.unlock("right passphrase");
  await vault.set("alpha", Buffer.from("value"));
  await vault.lock();
  assert.equal(vault.locked, true);

  await assert.rejects(vault.unlock("wrong passphrase"), code("E_VAULT_DECRYPT"));
  assert.equal(vault.locked, true);
  await assert.rejects(vault.get("alpha"), code("E_VAULT_LOCKED"));

  await vault.unlock("right passphrase");
  assert.equal(vault.locked, false);
  assert.deepEqual(Buffer.from(await vault.get("alpha")), Buffer.from("value"));
});

test("tampered ciphertext and tag fail authentication", async (t) => {
  const { store, vault } = fixture(t);
  await vault.unlock("passphrase-2");
  await vault.set("alpha", Buffer.from("value"));

  const record = store.secrets.get("alpha");
  const bytes = Buffer.from(record.ciphertext, "base64");
  bytes[0] ^= 0xff;
  store.secrets.put("alpha", bytes.toString("base64"), record.iv, record.tag);
  await assert.rejects(vault.get("alpha"), code("E_VAULT_DECRYPT"));

  const fresh = store.secrets.get("alpha");
  const tag = Buffer.from(fresh.tag, "base64");
  tag[0] ^= 0xff;
  store.secrets.put("alpha", fresh.ciphertext, fresh.iv, tag.toString("base64"));
  await assert.rejects(vault.get("alpha"), code("E_VAULT_DECRYPT"));
});

test("lock zeroes access and unlock restores it", async (t) => {
  const { vault } = fixture(t);
  await vault.unlock("passphrase-3");
  await vault.set("alpha", Buffer.from("value"));
  await vault.lock();
  await assert.rejects(vault.get("alpha"), code("E_VAULT_LOCKED"));
  await vault.unlock("passphrase-3");
  assert.deepEqual(Buffer.from(await vault.get("alpha")), Buffer.from("value"));
});

test("the database contains no plaintext secret and is mode 0600", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sure-term-vault-"));
  const store = new TermStore({ home: dir });
  const vault = new Vault(store);
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const marker = "PLAINTEXT-MARKER-6f2c1d";
  const passphrase = "PASSPHRASE-MARKER-8a4b";
  await vault.unlock(passphrase);
  await vault.set("marker", Buffer.from(marker));
  assert.deepEqual(Buffer.from(await vault.get("marker")), Buffer.from(marker));
  store.close();

  const files = ["sure.db", "sure.db-wal", "sure.db-shm"].filter((name) =>
    existsSync(join(dir, name)),
  );
  for (const file of files) {
    const bytes = readFileSync(join(dir, file));
    assert.equal(bytes.includes(Buffer.from(marker)), false, `${file} leaked the secret`);
    assert.equal(bytes.includes(Buffer.from(passphrase)), false, `${file} leaked the passphrase`);
  }
  if (process.platform !== "win32") {
    assert.equal(statSync(join(dir, "sure.db")).mode & 0o777, 0o600);
  }
});
