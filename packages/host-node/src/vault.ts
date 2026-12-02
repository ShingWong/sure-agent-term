// SPDX-License-Identifier: MIT
// Vault: AES-256-GCM records sealed with a scrypt-derived key. The key exists
// only in this process's memory. SQLite stores base64 ciphertext/iv/tag in the
// `secrets` table; there is no plaintext fallback and no key in the database.
//
// KDF parameters (documented in docs/design.md):
//   scrypt N=16384, r=8, p=1, key length 32 bytes, random 16-byte salt.
// A per-vault salt and an encrypted verifier live in the `settings` table. The
// verifier lets unlock() reject a wrong passphrase before any record is read;
// it contains a fixed marker, never a user secret.

import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCallback } from "node:crypto";

import { TermError } from "./errors.js";
import type { TermStore } from "./store.js";

const KEY_BYTES = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;
const SALT_KEY = "vault.kdf.salt";
const VERIFIER_KEY = "vault.verifier";
const VERIFIER_MARKER = "sure-agent-term:vault:v1";


function b64(value: Uint8Array): string {
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64");
}

function unb64(value: string): Buffer {
  try {
    return Buffer.from(value, "base64");
  } catch (error) {
    throw new TermError("E_VAULT_DECRYPT", "vault record is not valid base64", { cause: error });
  }
}

function scryptAsync(
  passphrase: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    scryptCallback(passphrase, salt, keylen, options, (error, key) => {
      if (error) reject(error);
      else resolvePromise(key);
    });
  });
}

function validName(name: string): string {
  if (typeof name !== "string" || name.trim().length === 0) {
    throw new TermError("E_VAULT_DECRYPT", "vault record name must be non-empty");
  }
  return name;
}

/**
 * Encrypted local vault backed by TermStore.
 *
 * Lifecycle: construct, `unlock(passphrase)`, read/write, `lock()`. A second
 * `unlock` while unlocked is allowed and replaces the in-memory key.
 */
export class Vault {
  readonly #store: TermStore;
  #key: Buffer | null = null;

  constructor(store: TermStore) {
    this.#store = store;
  }

  get locked(): boolean {
    return this.#key === null;
  }

  async unlock(passphrase: string): Promise<void> {
    if (typeof passphrase !== "string" || passphrase.length === 0) {
      throw new TermError("E_VAULT_DECRYPT", "a passphrase is required");
    }

    let saltText = this.#store.settings.get(SALT_KEY);
    if (saltText === null) {
      if (this.#store.secrets.list().length > 0) {
        throw new TermError("E_VAULT_DECRYPT", "vault salt is missing");
      }
      saltText = b64(randomBytes(SALT_BYTES));
      this.#store.settings.set(SALT_KEY, saltText);
    }

    const salt = unb64(saltText);
    if (salt.length !== SALT_BYTES) {
      throw new TermError("E_VAULT_DECRYPT", "vault salt has the wrong length");
    }

    // Async scrypt keeps a hostile passphrase guess from freezing every
    // attached terminal; the key is zeroized on every failure path.
    const key = await scryptAsync(passphrase, salt, KEY_BYTES, {
      N: SCRYPT.N,
      r: SCRYPT.r,
      p: SCRYPT.p,
      maxmem: SCRYPT.maxmem,
    });

    try {
      const verifier = this.#store.settings.get(VERIFIER_KEY);
      if (verifier === null) {
        if (this.#store.secrets.list().length > 0) {
          throw new TermError("E_VAULT_DECRYPT", "vault verifier is missing");
        }
        this.#store.settings.set(VERIFIER_KEY, this.#sealWith(key, VERIFIER_MARKER, VERIFIER_KEY));
        this.#replaceKey(key);
        return;
      }

      const marker = this.#openWith(key, verifier, VERIFIER_KEY);
      if (!marker.equals(Buffer.from(VERIFIER_MARKER, "utf8"))) {
        throw new TermError("E_VAULT_DECRYPT", "vault verifier did not match");
      }
      this.#replaceKey(key);
    } catch (error) {
      key.fill(0);
      throw error;
    }
  }

  async lock(): Promise<void> {
    if (this.#key) this.#key.fill(0);
    this.#key = null;
  }

  async get(name: string): Promise<Uint8Array | null> {
    const recordName = validName(name);
    const key = this.#unlockedKey();
    const record = this.#store.secrets.get(recordName);
    if (record === null) return null;

    const plaintext = this.#openWith(
      key,
      `${record.iv}.${record.tag}.${record.ciphertext}`,
      recordName,
    );
    const out = new Uint8Array(plaintext);
    plaintext.fill(0);
    return out;
  }

  async set(name: string, value: Uint8Array | string): Promise<void> {
    const recordName = validName(name);
    const key = this.#unlockedKey();
    const bytes =
      typeof value === "string"
        ? Buffer.from(value, "utf8")
        : value instanceof Uint8Array
          ? value
          : null;
    if (bytes === null) {
      throw new TermError("E_VAULT_DECRYPT", "vault value must be a Uint8Array or string");
    }
    const sealed = this.#sealWith(key, bytes, recordName).split(".");
    if (sealed.length !== 3) throw new TermError("E_VAULT_DECRYPT", "sealed record is malformed");
    this.#store.secrets.put(recordName, sealed[2], sealed[0], sealed[1]);
  }

  async delete(name: string): Promise<boolean> {
    this.#unlockedKey();
    return this.#store.secrets.delete(validName(name));
  }

  async list(): Promise<string[]> {
    this.#unlockedKey();
    return this.#store.secrets.list().map((record) => record.name);
  }

  #unlockedKey(): Buffer {
    if (this.#key === null) {
      throw new TermError("E_VAULT_LOCKED", "the vault is locked");
    }
    return this.#key;
  }

  #replaceKey(key: Buffer): void {
    if (this.#key) this.#key.fill(0);
    this.#key = key;
  }

  #sealWith(key: Buffer, plaintext: Uint8Array | string, aad: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const input =
      typeof plaintext === "string"
        ? Buffer.from(plaintext, "utf8")
        : Buffer.from(plaintext); // copy: never zeroize the caller's buffer
    const body = Buffer.concat([cipher.update(input), cipher.final()]);
    input.fill(0);
    const tag = cipher.getAuthTag();
    return `${b64(iv)}.${b64(tag)}.${b64(body)}`;
  }

  #openWith(key: Buffer, sealed: string, aad: string): Buffer {
    const [ivText, tagText, bodyText] = sealed.split(".");
    if (!ivText || !tagText || bodyText === undefined) {
      throw new TermError("E_VAULT_DECRYPT", "vault record is malformed");
    }
    const iv = unb64(ivText);
    const tag = unb64(tagText);
    const body = unb64(bodyText);
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
      throw new TermError("E_VAULT_DECRYPT", "vault record has an invalid nonce or tag");
    }
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
      decipher.setAAD(Buffer.from(aad, "utf8"));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(body), decipher.final()]);
    } catch (error) {
      throw new TermError("E_VAULT_DECRYPT", "vault record failed authentication", {
        cause: error,
      });
    }
  }
}
