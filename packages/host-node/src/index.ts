// SPDX-License-Identifier: MIT
// Public host-node surface. M2a implements the security and port foundation:
// SQLite store, encrypted vault, local auth, write fencing, PTY, SSH and a
// deterministic brain. The CLI server, WebSocket relay and SEA packaging are
// M2b and are not exported here.

export * from "./ports.js";
export { TermError, isTermError } from "./errors.js";
export {
  TermStore,
  type HostRecord,
  type HostInput,
  type GroupRecord,
  type SecretRecord,
  type SecretInput,
  type ScriptletRecord,
  type ScriptletInput,
  type TermStoreOptions,
} from "./store.js";
export { Vault } from "./vault.js";
export {
  TermAuth,
  createTermAuth,
  authDeniedEvent,
  type AuthSession,
  type TermAuthOptions,
  type AuthDeniedEvent,
} from "./auth.js";
export { WriteFence } from "./fencing.js";
export { createPtyPort, type CreatePtyPortOptions } from "./pty.js";
export {
  createSshPort,
  MemoryHostKeyStore,
  hostKeyFingerprint,
  type CreateSshPortOptions,
  type HostKeyStore,
  type SshClientConfig,
  type SshClientFactory,
  type SshClientLike,
  type SshStreamLike,
} from "./ssh.js";
export { FakeBrain, createFakeBrain } from "./brain.js";
