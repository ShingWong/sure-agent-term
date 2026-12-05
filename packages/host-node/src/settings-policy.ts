// SPDX-License-Identifier: MIT
// Host settings policy: one validated shape shared by the HTTP API, the CLI
// and the SessionManager. Settings live in TermStore.settings, so every
// operation reads the current value instead of a startup cache.
import { TermError } from "./errors.js";
import type { TermStore } from "./store.js";

export type GeometryMode = "adaptive" | "fixed";
export type FontScaleMode = "none" | "fit-floor";
export type ApprovalOnDetach = "keep" | "cancel";

export interface HostSettings {
  readonly detachedIdleTtlSeconds: number;
  readonly maxDetachedSessions: number;
  readonly approvalOnDetach: ApprovalOnDetach;
  readonly geometryMode: GeometryMode;
  readonly geometryCols: number;
  readonly geometryRows: number;
  readonly geometryFontScale: FontScaleMode;
  readonly geometryMinFontPx: number;
}

export const SETTING_KEYS = {
  detachedIdleTtlSeconds: "session.detachedIdleTtlSeconds",
  maxDetachedSessions: "session.maxDetachedSessions",
  approvalOnDetach: "session.approvalOnDetach",
  geometryMode: "terminal.geometry.mode",
  geometryCols: "terminal.geometry.cols",
  geometryRows: "terminal.geometry.rows",
  geometryFontScale: "terminal.geometry.fontScale",
  geometryMinFontPx: "terminal.geometry.minFontPx",
} as const;

export type SettingKey = (typeof SETTING_KEYS)[keyof typeof SETTING_KEYS];

export const DEFAULT_HOST_SETTINGS: HostSettings = {
  detachedIdleTtlSeconds: 86400,
  maxDetachedSessions: 16,
  approvalOnDetach: "keep",
  geometryMode: "adaptive",
  geometryCols: 80,
  geometryRows: 24,
  geometryFontScale: "none",
  geometryMinFontPx: 10,
};

function invalid(key: string, message: string): TermError {
  return new TermError("E_SETTING_INVALID", `${key}: ${message}`, { status: 400 });
}

function integerSetting(
  key: string,
  value: unknown,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw invalid(key, `must be an integer in ${min}..${max}`);
  }
  return value;
}

function enumSetting<T extends string>(
  key: string,
  value: unknown,
  allowed: readonly T[],
): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw invalid(key, `must be one of ${allowed.join(", ")}`);
  }
  return value as T;
}

/** Validate one setting value; returns the stored string form. */
export function validateSetting(key: SettingKey, value: unknown): string {
  switch (key) {
    case SETTING_KEYS.detachedIdleTtlSeconds: {
      const parsed = integerSetting(key, value, 0, 604800);
      if (parsed !== 0 && parsed < 60) {
        throw invalid(key, "must be 0 or an integer in 60..604800");
      }
      return String(parsed);
    }
    case SETTING_KEYS.maxDetachedSessions:
      return String(integerSetting(key, value, 1, 64));
    case SETTING_KEYS.approvalOnDetach:
      return enumSetting(key, value, ["keep", "cancel"] as const);
    case SETTING_KEYS.geometryMode:
      return enumSetting(key, value, ["adaptive", "fixed"] as const);
    case SETTING_KEYS.geometryCols:
      return String(integerSetting(key, value, 20, 500));
    case SETTING_KEYS.geometryRows:
      return String(integerSetting(key, value, 5, 200));
    case SETTING_KEYS.geometryFontScale:
      return enumSetting(key, value, ["none", "fit-floor"] as const);
    case SETTING_KEYS.geometryMinFontPx:
      return String(integerSetting(key, value, 6, 18));
  }
}

function readInteger(
  store: TermStore,
  key: SettingKey,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = store.settings.get(key);
  if (raw === null) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

function readEnum<T extends string>(
  store: TermStore,
  key: SettingKey,
  fallback: T,
  allowed: readonly T[],
): T {
  const raw = store.settings.get(key);
  return typeof raw === "string" && allowed.includes(raw as T) ? (raw as T) : fallback;
}

/** Read the current host settings. Invalid stored values fall back safely. */
export function getHostSettings(store: TermStore): HostSettings {
  return {
    detachedIdleTtlSeconds: readInteger(
      store,
      SETTING_KEYS.detachedIdleTtlSeconds,
      DEFAULT_HOST_SETTINGS.detachedIdleTtlSeconds,
      0,
      604800,
    ),
    maxDetachedSessions: readInteger(
      store,
      SETTING_KEYS.maxDetachedSessions,
      DEFAULT_HOST_SETTINGS.maxDetachedSessions,
      1,
      64,
    ),
    approvalOnDetach: readEnum(
      store,
      SETTING_KEYS.approvalOnDetach,
      DEFAULT_HOST_SETTINGS.approvalOnDetach,
      ["keep", "cancel"] as const,
    ),
    geometryMode: readEnum(
      store,
      SETTING_KEYS.geometryMode,
      DEFAULT_HOST_SETTINGS.geometryMode,
      ["adaptive", "fixed"] as const,
    ),
    geometryCols: readInteger(
      store,
      SETTING_KEYS.geometryCols,
      DEFAULT_HOST_SETTINGS.geometryCols,
      20,
      500,
    ),
    geometryRows: readInteger(
      store,
      SETTING_KEYS.geometryRows,
      DEFAULT_HOST_SETTINGS.geometryRows,
      5,
      200,
    ),
    geometryFontScale: readEnum(
      store,
      SETTING_KEYS.geometryFontScale,
      DEFAULT_HOST_SETTINGS.geometryFontScale,
      ["none", "fit-floor"] as const,
    ),
    geometryMinFontPx: readInteger(
      store,
      SETTING_KEYS.geometryMinFontPx,
      DEFAULT_HOST_SETTINGS.geometryMinFontPx,
      6,
      18,
    ),
  };
}

/** Validate and persist a partial settings patch; returns the full current set. */
export function updateHostSettings(
  store: TermStore,
  patch: Record<string, unknown>,
): HostSettings {
  const writes: Array<[SettingKey, string]> = [];
  const mapping: Record<string, SettingKey> = {
    "session.detachedIdleTtlSeconds": SETTING_KEYS.detachedIdleTtlSeconds,
    "session.maxDetachedSessions": SETTING_KEYS.maxDetachedSessions,
    "session.approvalOnDetach": SETTING_KEYS.approvalOnDetach,
    "terminal.geometry.mode": SETTING_KEYS.geometryMode,
    "terminal.geometry.cols": SETTING_KEYS.geometryCols,
    "terminal.geometry.rows": SETTING_KEYS.geometryRows,
    "terminal.geometry.fontScale": SETTING_KEYS.geometryFontScale,
    "terminal.geometry.minFontPx": SETTING_KEYS.geometryMinFontPx,
  };
  for (const [key, value] of Object.entries(patch)) {
    const setting = mapping[key];
    if (setting === undefined) {
      throw invalid(key, "unknown setting");
    }
    writes.push([setting, validateSetting(setting, value)]);
  }
  for (const [key, value] of writes) store.settings.set(key, value);
  return getHostSettings(store);
}

/** Human/CLI view of every setting with its key, value and default. */
export function describeSettings(store: TermStore): Array<{
  key: SettingKey;
  value: string | number;
  default: string | number;
}> {
  const current = getHostSettings(store);
  return [
    {
      key: SETTING_KEYS.detachedIdleTtlSeconds,
      value: current.detachedIdleTtlSeconds,
      default: DEFAULT_HOST_SETTINGS.detachedIdleTtlSeconds,
    },
    {
      key: SETTING_KEYS.maxDetachedSessions,
      value: current.maxDetachedSessions,
      default: DEFAULT_HOST_SETTINGS.maxDetachedSessions,
    },
    {
      key: SETTING_KEYS.approvalOnDetach,
      value: current.approvalOnDetach,
      default: DEFAULT_HOST_SETTINGS.approvalOnDetach,
    },
    {
      key: SETTING_KEYS.geometryMode,
      value: current.geometryMode,
      default: DEFAULT_HOST_SETTINGS.geometryMode,
    },
    {
      key: SETTING_KEYS.geometryCols,
      value: current.geometryCols,
      default: DEFAULT_HOST_SETTINGS.geometryCols,
    },
    {
      key: SETTING_KEYS.geometryRows,
      value: current.geometryRows,
      default: DEFAULT_HOST_SETTINGS.geometryRows,
    },
    {
      key: SETTING_KEYS.geometryFontScale,
      value: current.geometryFontScale,
      default: DEFAULT_HOST_SETTINGS.geometryFontScale,
    },
    {
      key: SETTING_KEYS.geometryMinFontPx,
      value: current.geometryMinFontPx,
      default: DEFAULT_HOST_SETTINGS.geometryMinFontPx,
    },
  ];
}
