// SPDX-License-Identifier: MIT
// Login/logout view and the auth-session handoff. The host owns the cookie;
// this module only drives the local admin form and the console transition.

import { byId } from "./dom";
import {
  adminConfiguredFrom,
  api,
  errorMessage,
  missingAdminMessage,
  type HttpError,
} from "./http";
import { notify } from "./status";

const loginView = byId<HTMLElement>("login-view");
const loginForm = byId<HTMLFormElement>("login-form");
const loginEmail = byId<HTMLInputElement>("login-email");
const loginPassword = byId<HTMLInputElement>("login-password");
const loginError = byId<HTMLElement>("login-error");
const loginSubmit = byId<HTMLButtonElement>("login-submit");
const bootView = byId<HTMLElement>("boot-view");
const consoleView = byId<HTMLElement>("console-view");

export interface AuthUiDeps {
  loadConsole(): Promise<void>;
  stopConsole(): void;
  onLogout(): void;
}

export interface AuthUi {
  bind(): void;
  showLogin(message?: string): void;
  showConsole(): void;
  login(event: SubmitEvent): Promise<void>;
  logout(): Promise<void>;
}

export function createAuthUi(deps: AuthUiDeps): AuthUi {
  function showLogin(message?: string): void {
    deps.stopConsole();
    bootView.hidden = true;
    consoleView.hidden = true;
    loginView.hidden = false;
    if (message !== undefined && message.length > 0) {
      loginError.textContent = message;
      loginError.hidden = false;
    } else {
      loginError.textContent = "";
      loginError.hidden = true;
    }
    queueMicrotask(() => loginEmail.focus());
  }

  function showConsole(): void {
    bootView.hidden = true;
    loginView.hidden = true;
    consoleView.hidden = false;
  }

  async function login(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    loginSubmit.disabled = true;
    loginError.hidden = true;
    try {
      await api("/api/auth/login", {
        method: "POST",
        body: { email: loginEmail.value, password: loginPassword.value },
      });
      loginPassword.value = "";
      await deps.loadConsole();
    } catch (error) {
      const failure = error as HttpError;
      if (adminConfiguredFrom(error) === false) {
        loginError.textContent = missingAdminMessage();
      } else if (failure.status === 401) {
        loginError.textContent = "Email or password was not accepted.";
      } else {
        loginError.textContent = errorMessage(error);
      }
      loginError.hidden = false;
      notify("error", loginError.textContent);
    } finally {
      loginSubmit.disabled = false;
      loginPassword.focus();
    }
  }

  async function logout(): Promise<void> {
    deps.onLogout();
    try {
      await api("/api/vault/lock", { method: "POST" });
    } catch {
      // Locking is best-effort; the auth session still ends below.
    }
    try {
      await api("/api/auth/logout", { method: "POST" });
    } catch {
      // A dead host still signs the browser out locally.
    }
    showLogin("Signed out.");
  }

  function bind(): void {
    loginForm.addEventListener("submit", (event) => {
      void login(event);
    });
  }

  return { bind, showLogin, showConsole, login, logout };
}
