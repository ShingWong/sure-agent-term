// SPDX-License-Identifier: MIT
// Self-update boundary for sure-agent-term. The generic manifest check,
// streaming verified download and rename-based swap live in
// `@shing.wong/sure-wasm-helper/updater`; this module only supplies the
// product's names, its environment contract and its honesty rules:
//
//   * the default channel is the GitHub "latest release" manifest; an explicit
//     non-empty SURE_TERM_UPDATE_URL overrides it and an explicit empty value
//     disables updates;
//   * a source checkout (execPath is node) may check and download but must
//     refuse to replace the interpreter it is running on;
//   * only the packaged build may return `restarting: true`, and it does so
//     after the helper has spawned `apply-update`.

import { basename } from "node:path";
import { isSea } from "node:sea";

import {
  createSelfUpdater,
  type FetchLike,
  type SelfUpdater,
} from "@shing.wong/sure-wasm-helper/updater";

import { TERM_APP_NAME, TERM_VERSION, currentBuild } from "./version.js";

export const UPDATE_URL_ENV = "SURE_TERM_UPDATE_URL";
export const DEFAULT_UPDATE_URL =
  "https://github.com/ShingWong/sure-agent-term/releases/latest/download/latest.json";

export interface TermUpdateOptions {
  /** Manifest location. Defaults to SURE_TERM_UPDATE_URL or the GitHub latest release. */
  manifestUrl?: string;
  currentVersion?: string;
  currentBuild?: string;
  /** ISO timestamp of the running build (packaged mtime); downgrade guard. */
  currentBuiltAt?: string;
  /** Directory for downloaded payloads; defaults to the user's Downloads. */
  downloadsDir?: string;
  /** Injectable fetch for embedding; tests use a loopback HTTP server. */
  fetchImpl?: FetchLike;
  env?: NodeJS.ProcessEnv;
  platform?: string;
  /** Executable being replaced. Defaults to process.execPath. */
  execPath?: string;
  /** Arguments passed to the relaunched build. */
  relaunchArgs?: string[];
  /** Environment variable that carries the caller's original argv. */
  launchEnv?: string;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Resolve the manifest URL. Precedence: explicit non-empty option, explicit
 * non-empty env, GitHub latest-release default. An explicitly empty option or
 * env value disables updates rather than silently using the network.
 */
export function resolveUpdateManifestUrl(options: TermUpdateOptions = {}): string | null {
  if (options.manifestUrl !== undefined) {
    const value = options.manifestUrl.trim();
    return value.length > 0 ? value : null;
  }
  const env = options.env ?? process.env;
  if (Object.prototype.hasOwnProperty.call(env, UPDATE_URL_ENV)) {
    const raw = env[UPDATE_URL_ENV];
    return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
  }
  return DEFAULT_UPDATE_URL;
}

/**
 * True when this process is the packaged application rather than Node running
 * a source file. The suffix is the only honest signal: the packager starts the
 * real executable, while `node dist/index.js` starts node itself.
 */
export function updateIsPackaged(options: TermUpdateOptions = {}): boolean {
  if (options.execPath === undefined) return isSea();
  return !/^(node|nodejs)(\d[\w.-]*)?(\.exe)?$/i.test(basename(options.execPath));
}

function sanitizeUpdateError(message: string): string {
  return message.replace(/https?:\/\/[^\s)'"\]]+/gi, "[url]");
}

function updaterFor(options: TermUpdateOptions, manifestUrl: string): SelfUpdater {
  const env = options.env ?? process.env;
  return createSelfUpdater({
    appName: TERM_APP_NAME,
    manifestUrl,
    currentVersion: options.currentVersion ?? TERM_VERSION,
    currentBuild: options.currentBuild ?? currentBuild(env),
    ...(options.currentBuiltAt !== undefined ? { currentBuiltAt: options.currentBuiltAt } : {}),
    ...(options.downloadsDir !== undefined ? { downloadsDir: options.downloadsDir } : {}),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.execPath !== undefined ? { execPath: options.execPath } : {}),
    ...(options.relaunchArgs !== undefined ? { relaunchArgs: options.relaunchArgs } : {}),
    launchEnv: options.launchEnv ?? "SURE_TERM_LAUNCH_ARGS",
    env,
  });
}

function configError(): { ok: false; code: string; error: string } {
  return {
    ok: false,
    code: "E_UPDATE_CONFIG",
    error: `updates are disabled by an empty ${UPDATE_URL_ENV}; unset it to use the GitHub latest release`,
  };
}

export interface TermUpdateCheck {
  ok: boolean;
  current: string;
  currentVersion: string;
  currentBuild: string;
  latest: string;
  updateAvailable: boolean;
  selfUpdate: boolean;
  asset: { build: string; size: number; sha256: string } | null;
  code?: string;
  error?: string;
  reason?: string;
}

/** Check the configured manifest without downloading anything. */
export async function checkTermUpdate(
  options: TermUpdateOptions = {},
): Promise<TermUpdateCheck> {
  const manifestUrl = resolveUpdateManifestUrl(options);
  const env = options.env ?? process.env;
  const current = (options.currentBuild ?? currentBuild(env)) || (options.currentVersion ?? TERM_VERSION);
  const currentVersion = options.currentVersion ?? TERM_VERSION;
  const selfUpdate = updateIsPackaged(options);
  if (manifestUrl === null) {
    return {
      ok: false,
      current,
      currentVersion,
      currentBuild: current,
      latest: "",
      updateAvailable: false,
      selfUpdate,
      asset: null,
      code: "E_UPDATE_CONFIG",
      error: `updates are disabled by an empty ${UPDATE_URL_ENV}; unset it to use the GitHub latest release`,
    };
  }
  let info;
  try {
    info = await updaterFor(options, manifestUrl).check();
  } catch (error) {
    return {
      ok: false,
      current,
      currentVersion,
      currentBuild: current,
      latest: "",
      updateAvailable: false,
      selfUpdate,
      asset: null,
      code: "E_UPDATE_MANIFEST",
      error: sanitizeUpdateError(messageOf(error)),
    };
  }
  const result: TermUpdateCheck = {
    ok: info.ok,
    current: info.current,
    currentVersion,
    currentBuild: current,
    latest: info.latest,
    updateAvailable: info.updateAvailable,
    selfUpdate,
    asset:
      info.asset === null
        ? null
        : {
            build: info.asset.build ?? "",
            size: info.asset.size ?? 0,
            sha256: info.asset.sha256,
          },
  };
  if (info.code !== undefined) result.code = info.code;
  if (info.error !== undefined) result.error = info.error;
  if (info.reason !== undefined) result.reason = info.reason;
  return result;
}

export interface TermUpdateDownload {
  ok: boolean;
  path?: string;
  bytes?: number;
  size?: number;
  build?: string;
  sha256?: string;
  name?: string;
  code?: string;
  error?: string;
}

/** Download this platform's payload, verifying the manifest sha256. */
export async function downloadTermUpdate(
  options: TermUpdateOptions = {},
): Promise<TermUpdateDownload> {
  const manifestUrl = resolveUpdateManifestUrl(options);
  if (manifestUrl === null) return configError();
  try {
    const result = await updaterFor(options, manifestUrl).download();
    if (!result.ok || result.path === undefined) {
      return {
        ok: false,
        ...(result.code !== undefined ? { code: result.code } : {}),
        error: result.error ?? "download failed",
      };
    }
    return {
      ok: true,
      path: result.path,
      bytes: result.bytes,
      size: result.bytes,
      build: result.build,
      sha256: result.sha256,
      name: basename(result.path),
    };
  } catch (error) {
    return { ok: false, code: "E_UPDATE_DOWNLOAD", error: sanitizeUpdateError(messageOf(error)) };
  }
}

export interface TermUpdateApply {
  ok: boolean;
  restarting?: boolean;
  path?: string;
  target?: string;
  build?: string;
  code?: string;
  error?: string;
}

/**
 * Download, spawn the verified helper with `apply-update`, and report
 * `restarting`. Refuses outright when the running executable is node.
 */
export async function applyTermUpdate(
  options: TermUpdateOptions = {},
): Promise<TermUpdateApply> {
  if (!updateIsPackaged(options)) {
    return {
      ok: false,
      code: "E_UPDATE_SOURCE_CHECKOUT",
      error:
        "This host was started from source, not the packaged sure-agent-term binary, so it cannot replace itself. " +
        "Stop it and start the new build manually.",
    };
  }
  const manifestUrl = resolveUpdateManifestUrl(options);
  if (manifestUrl === null) return configError();
  try {
    const result = await updaterFor(options, manifestUrl).apply();
    if (!result.ok) {
      return {
        ok: false,
        ...(result.code !== undefined ? { code: result.code } : {}),
        error: result.error ?? "update failed",
      };
    }
    return {
      ok: true,
      restarting: true,
      path: result.path,
      target: result.target,
      build: result.build,
    };
  } catch (error) {
    return { ok: false, code: "E_UPDATE_APPLY", error: sanitizeUpdateError(messageOf(error)) };
  }
}
