// SPDX-License-Identifier: MIT
// Public host-node surface. M2a implements the security and port foundation:
// SQLite store, encrypted vault, local auth, write fencing, PTY, SSH and a
// deterministic brain. M2b-1 adds the core bridge, loopback HTTP server and
// binary WebSocket relay. The CLI verbs, /__update and SEA packaging are
// M2b-2 and are not exported here.

export * from "./ports.js";
export {
  CoreBridge,
  defaultCoreWasmPath,
  type CoreBridgeOptions,
  type CoreWasmSource,
  type DecodedFrame,
  type OscEvent,
} from "./core-bridge.js";
export {
  startHostServer,
  type HostServerHandle,
  type HostServerOptions,
} from "./server.js";
export {
  BUFFER_DEFAULT_LIMIT,
  BUFFER_DOCUMENT_CSS,
  BUFFER_MAX_LIMIT,
  BUFFER_PAGE_ROWS,
  buildBufferLayout,
  clampBufferLimit,
  renderBufferDocument,
  sliceBuffer,
  truncationNotice,
  type BufferDocumentInput,
  type BufferSlice,
} from "./buffer-export.js";
export {
  applyTermUpdate,
  checkTermUpdate,
  downloadTermUpdate,
  resolveUpdateManifestUrl,
  updateIsPackaged,
  DEFAULT_UPDATE_URL,
  UPDATE_URL_ENV,
  type TermUpdateApply,
  type TermUpdateCheck,
  type TermUpdateDownload,
  type TermUpdateOptions,
} from "./update.js";
export {
  TERM_APP_NAME,
  TERM_VERSION,
  currentBuild,
  versionLine,
} from "./version.js";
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
  ApprovalStore,
  APPROVAL_DEFAULT_TTL_MS,
  APPROVAL_MAX_PENDING,
  type ApprovalExecution,
  type ApprovalInput,
  type ApprovalStoreOptions,
  type ApprovalSummary,
} from "./approvals.js";
export {
  TermAuth,
  createTermAuth,
  authDeniedEvent,
  type AuthSession,
  type TermAuthOptions,
  type AuthDeniedEvent,
} from "./auth.js";
export { WriteFence } from "./fencing.js";
export { createPtyPort, loadNodePty, type CreatePtyPortOptions } from "./pty.js";
export {
  createSshPort,
  MemoryHostKeyStore,
  StoreHostKeyStore,
  hostKeyFingerprint,
  type CreateSshPortOptions,
  type HostKeyStore,
  type SshClientConfig,
  type SshClientFactory,
  type SshClientLike,
  type SshStreamLike,
} from "./ssh.js";
export { FakeBrain, createFakeBrain } from "./brain.js";
export {
  acquireHostLock,
  clearLockFile,
  clearRuntimeFile,
  controlToken,
  probeRuntime,
  readRuntimeFile,
  runtimeForCli,
  writeRuntimeFile,
  LOCK_FILE,
  RUNTIME_FILE,
  type HostLock,
  type RuntimeFile,
} from "./control.js";
export {
  DEFAULT_HOST_SETTINGS,
  SETTING_KEYS,
  describeSettings,
  getHostSettings,
  updateHostSettings,
  validateSetting,
  type ApprovalOnDetach,
  type FontScaleMode,
  type GeometryMode,
  type HostSettings,
  type SettingKey,
} from "./settings-policy.js";
export {
  SessionManager,
  type CreateSessionInput,
  type ScreenQuery,
  type ScreenResult,
  type SessionGeometry,
  type SessionState,
  type SessionSummary,
  type WaitOptions,
  type WaitResult,
} from "./sessions.js";
