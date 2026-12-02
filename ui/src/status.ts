// SPDX-License-Identifier: MIT
// Status and notification routing shared by the console and the settings
// panels. The host never supplies HTML here; every message is textContent.

import { showNotification } from "@shing.wong/sure-ui";

import { byId } from "./dom";

export type NotificationMode = "inline" | "toast" | "statusBar" | "sidePanel";
export type StatusLevel = "info" | "success" | "error";

export const NOTIFICATION_DURATION_MS = 4000;

const consoleStatus = byId<HTMLElement>("console-status");
let notificationSequence = 0;

export function notify(
  level: StatusLevel,
  message: string,
  mode: NotificationMode = level === "error" ? "toast" : "statusBar",
  duration = NOTIFICATION_DURATION_MS,
): void {
  notificationSequence += 1;
  try {
    showNotification({
      id: `sure-agent-term-${notificationSequence}`,
      mode,
      level,
      message,
      duration,
    });
  } catch {
    // Notifications are diagnostics; a missing DOM target must not break input.
  }
}

export function setStatus(text: string, kind: StatusLevel = "info"): void {
  consoleStatus.textContent = text;
  consoleStatus.dataset.level = kind;
}

export function setLinkStatus(link: "connecting" | "open" | "reconnecting" | "closed"): void {
  const label =
    link === "connecting"
      ? "Connecting to the relay…"
      : link === "open"
        ? "Relay connected"
        : link === "reconnecting"
          ? "Relay reconnecting…"
          : "Relay disconnected";
  const level: StatusLevel = link === "open" ? "success" : link === "closed" ? "error" : "info";
  setStatus(label, level);
  notify(level, label, "statusBar", NOTIFICATION_DURATION_MS);
}
