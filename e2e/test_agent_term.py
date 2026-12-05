# SPDX-License-Identifier: MIT
"""Committed, deterministic browser matrix for sure-agent-term (M3c).

The runner owns process startup/teardown; this module only drives the UI once
through ``sure-web-testing``'s ``BrowserManager``. The same login is reused for
every step because the host's simple-auth adapter rate-limits repeated logins.

No external network is used: the host, relay, release manifest, payload and
download directory all live under the runner's temporary tree.
"""

from __future__ import annotations

import glob
import json
import os
import time

UI_URL = os.environ["SURE_TERM_E2E_UI_URL"]
ADMIN_EMAIL = os.environ["SURE_TERM_E2E_ADMIN_EMAIL"]
ADMIN_PASSWORD = os.environ["SURE_TERM_E2E_ADMIN_PASSWORD"]
UPDATE_URL = os.environ["SURE_TERM_E2E_UPDATE_URL"]
UPDATE_SHA = os.environ["SURE_TERM_E2E_UPDATE_SHA"]
UPDATE_BUILD = os.environ["SURE_TERM_E2E_UPDATE_BUILD"]
DOWNLOADS = os.environ["SURE_TERM_E2E_DOWNLOADS"]

CLIPBOARD_INIT = """
window.__clipboard = { text: "", writes: [], reads: 0 };
Object.defineProperty(navigator, "clipboard", {
  configurable: true,
  value: {
    writeText: async (text) => {
      window.__clipboard.text = text;
      window.__clipboard.writes.push(text);
    },
    readText: async () => {
      window.__clipboard.reads += 1;
      return window.__clipboard.text;
    },
  },
});
"""

PRINT_INIT = """
window.__printCalls = [];
window.addEventListener("message", (event) => {
  if (event.data && event.data.__surePrint) window.__printCalls.push(event.data);
});
window.print = function () {
  try { window.parent.postMessage({ __surePrint: true }, "*"); } catch (error) {}
};
"""

SOCKET_INIT = """
window.__sockets = [];
const OriginalWebSocket = window.WebSocket;
class CapturedWebSocket extends OriginalWebSocket {
  constructor(...args) {
    super(...args);
    window.__sockets.push(this);
  }
}
window.WebSocket = CapturedWebSocket;
"""

TOOLBAR_LABELS = {
    "copy-whole": "Copy Whole (Ctrl+Shift+A)",
    "clear": "Clear (Ctrl+Shift+L)",
    "export": "Export Buffer (Ctrl+Shift+E)",
    "print-screen": "Print Screen (Ctrl+Shift+P)",
    "print-buffer": "Print Buffer (Ctrl+Alt+P)",
}


def _ok(result: dict, what: str) -> dict:
    if result.get("status") != "ok":
        raise AssertionError(f"{what}: {result.get('error', result)}")
    return result


def _ev(mgr, script: str):
    return _ok(mgr.evaluate(script), "evaluate")["data"]["result"]


def _poll(fn, predicate=bool, timeout: float = 10.0, interval: float = 0.1, message: str = ""):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        try:
            last = fn()
            if predicate(last):
                return last
        except Exception as error:  # noqa: BLE001 - retry transient DOM/timeout states
            # An exception is never a satisfied assertion. The previous code
            # evaluated the default bool() predicate outside this block, so a
            # caught exception object made the poll report success.
            last = error
        time.sleep(interval)
    raise AssertionError(f"{message or 'condition not met'} (last={last!r})")


def _body_text(mgr) -> str:
    return _ev(mgr, "document.body.innerText")


def _wait_body(mgr, needle: str, timeout: float = 10.0) -> str:
    return _poll(
        lambda: _body_text(mgr),
        lambda text: needle in text,
        timeout=timeout,
        message=f"body never contained {needle!r}",
    )


def _api(mgr, path: str):
    return _ev(mgr, f"fetch({json.dumps(path)}, {{credentials: 'same-origin'}}).then(r => r.json())")


def _buffer_lines(mgr, pane_id: int):
    body = _api(mgr, f"/api/buffer?pane={pane_id}&limit=2000")
    return body.get("lines", [])


def _panes(mgr):
    return _api(mgr, "/api/panes").get("panes", [])


def _sessions(mgr):
    return _api(mgr, "/api/sessions").get("sessions", [])


def _tab_count(mgr) -> int:
    return _ev(mgr, "document.querySelectorAll('.sure-tab').length")


def _active_pane_count(mgr) -> int:
    return _ev(
        mgr,
        "document.querySelectorAll('.sure-tabs__panel:not([hidden]) .sure-pane').length",
    )


def _wait_active_running(mgr, timeout: float = 20.0) -> str:
    return _poll(
        lambda: _ev(
            mgr,
            """() => {
              const pane = document.querySelector('.sure-pane.is-active');
              if (!pane) return '';
              const panel = pane.closest('.sure-tabs__panel');
              if (!panel || panel.hidden) return '';
              return pane.querySelector('.sure-pane__status')?.textContent ?? '';
            }""",
        ),
        lambda text: text.startswith("running"),
        timeout=timeout,
        message="active pane did not attach",
    )


def _type(mgr, page, command: str) -> None:
    page.locator(".sure-pane.is-active .sure-pane__terminal").click()
    page.keyboard.type(command + "\n")


def _install_realistic_clipboard(mgr) -> None:
    _ev(
        mgr,
        """
        window.__clipboard = { text: "", writes: [], reads: 0 };
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: async (text) => {
              window.__clipboard.text = text;
              window.__clipboard.writes.push(text);
            },
            readText: async () => {
              window.__clipboard.reads += 1;
              return window.__clipboard.text;
            },
          },
        });
        true;
        """,
    )


def run_all_tests(mgr) -> list[tuple[str, str, str]]:
    results: list[tuple[str, str, str]] = []

    def step(name: str, fn) -> None:
        print(f"\n  -- {name} --")
        try:
            detail = fn()
            results.append((name, "PASS", "" if detail is None else str(detail)))
            print(f"  PASS {name}")
        except Exception as error:  # noqa: BLE001 - report every step
            results.append((name, "FAIL", str(error)))
            print(f"  FAIL {name}: {error}")

    page = None

    def launch():
        nonlocal page
        _ok(mgr.launch(headless=True, viewport={"width": 1280, "height": 900}), "launch")
        page = mgr.get_page()
        page.on("dialog", lambda dialog: dialog.accept())
        page.add_init_script(CLIPBOARD_INIT)
        page.add_init_script(PRINT_INIT)
        page.add_init_script(SOCKET_INIT)
        return "chromium headless, 1280x900"

    step("launch browser", launch)

    def load_login():
        _ok(mgr.goto(UI_URL), "goto")
        _ok(mgr.wait_for("#login-email"), "login form")
        assert mgr.get_attribute("#login-view", "hidden")["data"]["value"] is None
        assert _ev(mgr, "document.querySelector('#login-view').offsetParent !== null")
        return UI_URL

    step("load login view", load_login)

    def sign_in():
        _ok(mgr.fill("#login-email", ADMIN_EMAIL), "email")
        _ok(mgr.fill("#login-password", ADMIN_PASSWORD), "password")
        _ok(mgr.click("#login-submit"), "submit")
        _poll(
            lambda: _ev(mgr, "document.querySelector('#console-view').hidden === false"),
            timeout=20,
            message="console never opened",
        )
        _wait_body(mgr, "Relay connected", timeout=15)
        _poll(lambda: _tab_count(mgr), lambda count: count == 1, timeout=10, message="initial tab did not open")
        assert _active_pane_count(mgr) == 1
        return "one relay socket, one tab and pane"

    step("sign in", sign_in)

    def toolbar_labels():
        buttons = _ev(
            mgr,
            "Object.fromEntries([...document.querySelectorAll('#console-actions [data-action]')]"
            ".map(b => [b.dataset.action, {title: b.title, aria: b.getAttribute('aria-label')}]))",
        )
        assert buttons["approvals"]["title"] == "Approvals (Ctrl+Shift+R)"
        assert buttons["approvals"]["aria"] == "Approvals (Ctrl+Shift+R)"
        for action, expected in TOOLBAR_LABELS.items():
            assert buttons[action]["title"] == expected, (action, buttons[action])
            assert buttons[action]["aria"] == expected, (action, buttons[action])
        return f"{len(TOOLBAR_LABELS)} exact shortcut labels"

    step("toolbar title/aria-label contract", toolbar_labels)

    def pane_matrix():
        assert _tab_count(mgr) == 1
        assert _active_pane_count(mgr) == 1

        _ok(mgr.click('[data-action="new-tab"]'), "new tab")
        _poll(
            lambda: _tab_count(mgr) == 2
            and _ev(mgr, "document.querySelectorAll('.sure-pane').length") == 2,
            timeout=15,
            message="second tab did not open",
        )
        _wait_active_running(mgr)
        _type(mgr, page, "printf 'TAB_TWO\\n'")
        _poll(
            lambda: "TAB_TWO" in page.locator(".sure-pane.is-active .xterm-rows").inner_text(),
            timeout=8,
        )

        # Switch to the first tab: the hidden xterm is refit, never disposed.
        page.locator(".sure-tab").first.click()
        _poll(
            lambda: _active_pane_count(mgr),
            lambda count: count == 1,
            timeout=8,
            message="first tab did not become the only visible pane",
        )
        geometry = _ev(
            mgr,
            """() => {
              const screen = document.querySelector(
                '.sure-tabs__panel:not([hidden]) .xterm-screen');
              const rect = screen.getBoundingClientRect();
              return { width: rect.width, height: rect.height };
            }""",
        )
        assert geometry["width"] > 0 and geometry["height"] > 0, geometry
        _type(mgr, page, "printf 'TAB_ONE\\n'")
        _poll(
            lambda: "TAB_ONE" in page.locator(".sure-pane.is-active .xterm-rows").inner_text(),
            timeout=8,
        )

        page.locator(".sure-tab").nth(1).click()
        _poll(
            lambda: "TAB_TWO" in page.locator(".sure-pane.is-active .xterm-rows").inner_text(),
            timeout=8,
            message="hidden tab lost its xterm contents",
        )

        # Split right inside the second tab and verify the pane geometry.
        _ok(mgr.click('[data-action="split-right"]'), "split right")
        _poll(
            lambda: _active_pane_count(mgr),
            lambda count: count == 2,
            timeout=12,
            message="split did not create a second pane",
        )
        _wait_active_running(mgr)
        flex = _ev(
            mgr,
            "getComputedStyle(document.querySelector('.sure-tabs__panel:not([hidden]) .sure-split--horizontal')).flexDirection",
        )
        assert flex == "row", flex
        sizes = _ev(
            mgr,
            """() => [...document.querySelectorAll(
              '.sure-tabs__panel:not([hidden]) .xterm-screen')]
              .map(e => { const r = e.getBoundingClientRect(); return [r.width, r.height]; })""",
        )
        assert all(width > 0 and height > 0 for width, height in sizes), sizes

        # Alt+Arrow moves split focus from pane chrome, never from inside xterm.
        page.locator(".sure-pane.is-active .sure-pane__header").click()
        page.keyboard.press("Alt+ArrowLeft")
        _poll(
            lambda: _ev(
                mgr,
                "[...document.querySelectorAll('.sure-tabs__panel:not([hidden]) .sure-pane')]"
                ".findIndex(e => e.classList.contains('is-active'))",
            ),
            lambda index: index == 0,
            timeout=6,
            message="split focus did not move left",
        )

        # Background output on an inactive tab raises a badge, not dirty state.
        _type(mgr, page, "sleep 2; printf 'BACKGROUND_MARKER\\n'")
        page.locator(".sure-tab").first.click()
        _poll(
            lambda: _ev(
                mgr,
                "document.querySelectorAll('.sure-tab')[1]?.querySelector('.sure-tab__badge')?.textContent ?? ''",
            ),
            lambda value: value == "•",
            timeout=12,
            message="background activity badge did not appear",
        )
        page.locator(".sure-tab").nth(1).click()
        _poll(
            lambda: _ev(
                mgr,
                "document.querySelectorAll('.sure-tab')[1]?.querySelector('.sure-tab__badge')?.textContent ?? ''",
            ),
            lambda value: value == "",
            timeout=8,
            message="activity badge did not clear on activation",
        )

        # Three-way close prompt: Cancel keeps the tab, Kill closes it.
        page.locator(".sure-tab").nth(1).locator(".sure-tab__close").click()
        _poll(
            lambda: _ev(mgr, "document.querySelector('#close-session-dialog').open"),
            timeout=8,
            message="close dialog did not open (cancel case)",
        )
        page.locator("#close-session-cancel").click()
        assert _tab_count(mgr) == 2
        page.locator(".sure-tab").nth(1).locator(".sure-tab__close").click()
        _poll(
            lambda: _ev(mgr, "document.querySelector('#close-session-dialog').open"),
            timeout=8,
            message="close dialog did not open (kill case)",
        )
        page.locator("#close-session-kill").click()
        _poll(
            lambda: _tab_count(mgr) == 1 and _active_pane_count(mgr) == 1,
            timeout=15,
            message="killed tab did not close",
        )
        _poll(lambda: len(_panes(mgr)) == 1, timeout=10)
        return "2 tabs, hidden-tab refit, split row, Alt+Arrow focus, badge, cancel/kill"

    step("multi-tab create, split, hidden-tab refit and close prompt", pane_matrix)

    def detach_attach():
        _ok(mgr.click('[data-action="new-tab"]'), "new tab for detach")
        _poll(
            lambda: _tab_count(mgr) == 2,
            timeout=10,
            message="detach tab did not open",
        )
        _wait_active_running(mgr)
        _type(mgr, page, "printf 'DETACH_ATTACH_MARKER\\n'")
        _poll(
            lambda: "DETACH_ATTACH_MARKER"
            in page.locator(".sure-pane.is-active .xterm-rows").inner_text(),
            timeout=8,
            message="detach marker did not render",
        )

        page.locator(".sure-tab").nth(1).locator(".sure-tab__close").click()
        _poll(
            lambda: _ev(mgr, "document.querySelector('#close-session-dialog').open"),
            timeout=8,
            message="detach close dialog did not open",
        )
        page.locator("#close-session-detach").click()
        _poll(lambda: _tab_count(mgr) == 1, timeout=15, message="detached tab did not close")

        page.locator('[data-action="settings"]').click()
        page.locator("#settings-tab-sessions").click()
        detached_row = page.locator("#sessions-list tr").filter(has_text="detached").first
        _poll(
            lambda: detached_row.count(),
            lambda count: count == 1,
            timeout=10,
            message="detached session did not appear in Settings -> Sessions",
        )
        detached_row.get_by_role("button", name="Attach").click()
        _poll(
            lambda: _ev(mgr, "document.querySelector('#settings-overlay').hidden"),
            lambda hidden: hidden is True,
            timeout=10,
            message="Settings stayed open after Attach",
        )
        _poll(lambda: _tab_count(mgr) == 2, timeout=15, message="Attach did not open a tab")
        _poll(
            lambda: "DETACH_ATTACH_MARKER"
            in page.locator(".sure-pane.is-active .xterm-rows").inner_text(),
            timeout=20,
            message="Attach did not restore the detached snapshot",
        )

        page.locator(".sure-tab").nth(1).locator(".sure-tab__close").click()
        _poll(
            lambda: _ev(mgr, "document.querySelector('#close-session-dialog').open"),
            timeout=8,
            message="reattached close dialog did not open",
        )
        page.locator("#close-session-kill").click()
        _poll(lambda: _tab_count(mgr) == 1, timeout=15, message="reattached tab did not close")
        return "Detach -> Sessions -> Attach restored the marker without a reload"

    step("same-session Detach -> Settings -> Sessions -> Attach", detach_attach)

    def host_defaults_roundtrip():
        def generation() -> int:
            return int(
                _ev(
                    mgr,
                    "document.querySelector('#terminal-host-settings-host')?.dataset.generation ?? '0'",
                )
            )

        page.locator('[data-action="settings"]').click()
        generation_before = generation()
        page.locator("#settings-tab-terminal").click()
        _poll(
            generation,
            lambda value: value > generation_before,
            timeout=10,
            message="host defaults form did not render",
        )
        assert page.locator("#host-max-detached").input_value() == "16"
        page.fill("#host-max-detached", "12")
        page.click("#host-settings-save")
        _poll(
            lambda: _api(mgr, "/api/settings")["settings"]["maxDetachedSessions"],
            lambda value: value == 12,
            timeout=10,
            message="host maxDetachedSessions did not reach the API",
        )
        assert page.locator("#host-max-detached").input_value() == "12"
        page.locator("#settings-close").click()

        reopened_from = generation()
        page.locator('[data-action="settings"]').click()
        page.locator("#settings-tab-terminal").click()
        _poll(
            generation,
            lambda value: value > reopened_from,
            timeout=10,
            message="host defaults form did not refresh after reopen",
        )
        assert page.locator("#host-max-detached").input_value() == "12"
        page.fill("#host-max-detached", "16")
        page.click("#host-settings-save")
        _poll(
            lambda: _api(mgr, "/api/settings")["settings"]["maxDetachedSessions"],
            lambda value: value == 16,
            timeout=10,
            message="host maxDetachedSessions did not restore via the API",
        )
        assert page.locator("#host-max-detached").input_value() == "16"
        page.locator("#settings-close").click()
        return "host defaults Save persisted 12 and restored 16"

    step("Settings -> Terminal host-defaults Save round-trip", host_defaults_roundtrip)

    def baseline_output():
        _type(mgr, page, "printf 'EXPORT_ALPHA\\nEXPORT_BETA\\n'")
        _poll(lambda: "EXPORT_BETA" in page.locator(".sure-pane.is-active .xterm-rows").inner_text(), timeout=8)
        pane_id = _panes(mgr)[0]["id"]
        _poll(lambda: "EXPORT_ALPHA" in "\n".join(_buffer_lines(mgr, pane_id)), timeout=8)
        return f"pane {pane_id}"

    step("terminal output reaches the live buffer", baseline_output)

    def geometry_and_alt_screen():
        def attached_geometry():
            attached = [s for s in _sessions(mgr) if s["state"] == "attached"]
            return attached[0]["geometry"] if attached else None

        page.locator('[data-action="settings"]').click()
        page.locator("#settings-tab-terminal").click()
        _poll(lambda: page.locator("#geometry-apply").count(), lambda count: count == 1, timeout=10)
        page.select_option("#geometry-mode", "fixed")
        page.select_option("#geometry-preset", "80x24")
        page.click("#geometry-apply")
        geometry = _poll(
            attached_geometry,
            lambda value: value is not None
            and value["mode"] == "fixed"
            and value["cols"] == 80
            and value["rows"] == 24,
            timeout=10,
            message="fixed geometry did not reach the host",
        )
        page.set_viewport_size({"width": 1600, "height": 1000})
        time.sleep(0.5)
        assert attached_geometry()["cols"] == 80 and attached_geometry()["rows"] == 24

        page.select_option("#geometry-font-scale", "fit-floor")
        page.fill("#geometry-min-font", "10")
        page.click("#geometry-apply")
        _poll(
            attached_geometry,
            lambda value: value is not None and value["fontScale"] == "fit-floor",
            timeout=10,
            message="fit-floor did not persist",
        )
        page.set_viewport_size({"width": 700, "height": 500})
        time.sleep(0.5)
        scroll = _ev(
            mgr,
            """() => {
              const box = document.querySelector('.sure-pane.is-active .sure-pane__scroll');
              return { width: box.scrollWidth, client: box.clientWidth,
                       height: box.scrollHeight, clientHeight: box.clientHeight };
            }""",
        )
        assert scroll["width"] > 0 and scroll["height"] > 0, scroll

        page.select_option("#geometry-mode", "adaptive")
        page.click("#geometry-apply")
        _poll(
            attached_geometry,
            lambda value: value is not None and value["mode"] == "adaptive",
            timeout=10,
            message="adaptive geometry did not restore",
        )
        page.set_viewport_size({"width": 1280, "height": 900})
        page.locator("#settings-close").click()

        _type(mgr, page, "printf '\\033[?1049h'")
        time.sleep(0.4)
        session_id = next(
            (session["id"] for session in _sessions(mgr) if session["state"] == "attached"),
            None,
        )
        assert session_id is not None, "no attached session for the ANSI check"
        ansi = _ev(
            mgr,
            "fetch('/api/sessions/"
            + session_id
            + "/screen?view=screen&ansi=1', {credentials: 'same-origin'})"
            ".then(async r => ({status: r.status, body: await r.json()}))",
        )
        assert ansi["status"] == 409, ansi
        assert ansi["body"]["code"] == "E_BUFFER_ALT_SCREEN", ansi
        page.locator('[data-action="clear"]').click()
        _poll(
            lambda: _body_text(mgr),
            lambda text: "full-screen app" in text,
            timeout=8,
            message="alternate-screen clear toast did not appear",
        )
        _type(mgr, page, "printf '\\033[?1049l'")
        return f"fixed {geometry['cols']}x{geometry['rows']}, fit-floor, alt-screen 409 + clear toast"

    step("geometry lock, fit-floor and alternate-screen clear toast", geometry_and_alt_screen)

    def clipboard_copy():
        _type(mgr, page, "printf 'EXPORT_ALPHA\\nEXPORT_BETA\\n'")
        _poll(
            lambda: "EXPORT_BETA" in page.locator(".sure-pane.is-active .xterm-rows").inner_text(),
            timeout=8,
        )
        rows = page.locator(".sure-pane.is-active .xterm-rows > div").filter(has_text="EXPORT_ALPHA")
        assert rows.count() >= 1, f"no EXPORT_ALPHA row (rows={rows.count()})"
        row = rows.last
        box = row.bounding_box()
        assert box is not None
        page.mouse.move(box["x"] + 1, box["y"] + box["height"] / 2)
        page.mouse.down()
        page.mouse.move(box["x"] + box["width"] * 0.6, box["y"] + box["height"] / 2, steps=10)
        page.mouse.up()
        page.keyboard.press("Control+Shift+C")
        selected = _poll(
            lambda: _ev(mgr, "window.__clipboard.text"),
            lambda text: "PORT_ALPHA" in text or "EXPORT_ALPHA" in text,
            message="selection was not copied",
        )

        page.locator('[data-action="copy-whole"]').click()
        whole = _poll(
            lambda: _ev(mgr, "window.__clipboard.text"),
            lambda text: "EXPORT_ALPHA" in text and "EXPORT_BETA" in text,
            message="copy whole did not capture both lines",
        )
        assert _ev(mgr, "window.__clipboard.writes.length") >= 2, (
            f"clipboard writes={_ev(mgr, 'window.__clipboard.writes.length')} "
            f"text={_ev(mgr, 'window.__clipboard.text')!r}"
        )
        return f"selection {selected[:24]!r}, whole {len(whole)} chars"

    step("selection copy and Copy Whole", clipboard_copy)

    def clipboard_paste():
        _install_realistic_clipboard(mgr)
        _ev(mgr, r"""window.__clipboard.text = "printf 'PASTED_MARKER\\n'";""")
        page.locator(".sure-pane.is-active .sure-pane__terminal").click()
        page.keyboard.press("Control+Shift+V")
        page.keyboard.press("Enter")
        _poll(lambda: "PASTED_MARKER" in page.locator(".sure-pane.is-active .xterm-rows").inner_text(), timeout=8)

        _ev(mgr, r"""window.__clipboard.text = "printf 'MULTI_A\\n'\nprintf 'MULTI_B\\n'";""")
        page.keyboard.press("Control+Shift+V")
        _poll(
            lambda: _ev(mgr, "document.querySelector('#paste-confirm').open"),
            timeout=6,
            message="multi-line confirmation did not open",
        )
        assert "MULTI_A" in _ev(mgr, "document.querySelector('#paste-confirm-preview').textContent")
        page.locator("#paste-confirm-accept").click()
        _poll(lambda: "MULTI_B" in page.locator(".sure-pane.is-active .xterm-rows").inner_text(), timeout=8)

        _ev(
            mgr,
            "Object.defineProperty(navigator, 'clipboard', {configurable: true, value: undefined}); true;",
        )
        page.locator(".sure-pane.is-active .sure-pane__terminal").click()
        page.keyboard.press("Control+Shift+V")
        _poll(
            lambda: _ev(mgr, "document.querySelector('#paste-fallback').open"),
            timeout=6,
            message="textarea fallback did not open",
        )
        page.locator("#paste-fallback-text").fill("printf 'FALLBACK_MARKER\\n'")
        page.locator("#paste-fallback-send").click()
        page.keyboard.press("Enter")
        _poll(lambda: "FALLBACK_MARKER" in page.locator(".sure-pane.is-active .xterm-rows").inner_text(), timeout=8)
        _install_realistic_clipboard(mgr)
        return "single, multi-line confirmation, textarea fallback"

    step("clipboard paste, multi-line confirm and textarea fallback", clipboard_paste)

    def relay_reconnect():
        before = len(_panes(mgr))
        assert before == 1
        _ev(
            mgr,
            "(() => {"
            "  const status = document.querySelector('#console-status');"
            "  window.__statusHistory = [];"
            "  const observer = new MutationObserver(() => window.__statusHistory.push(status.textContent));"
            "  observer.observe(status, {childList: true, subtree: true, characterData: true});"
            "  window.__statusObserver = observer;"
            "  return true;"
            "})()",
        )
        _ev(mgr, "window.__sockets.filter(s => s.readyState === 1).pop().close()")
        _poll(
            lambda: _ev(mgr, "window.__statusHistory"),
            lambda history: any(
                "disconnected" in text or "reconnecting" in text for text in history
            ),
            timeout=5,
            message="disconnect was not shown",
        )
        _poll(
            lambda: _ev(mgr, "document.querySelector('#console-status').textContent"),
            lambda text: text == "Relay connected",
            timeout=15,
            message="relay did not reconnect",
        )
        _poll(lambda: len(_panes(mgr)) == 1, timeout=10, message="pane was not reallocated")
        assert len(_ev(mgr, "window.__sockets")) >= 2
        _ev(mgr, "window.__statusObserver.disconnect(); true;")
        return "client close -> reconnecting -> connected, pane reallocated"

    step("relay disconnect and reconnect", relay_reconnect)

    def status_routing():
        # Sticky command-failure sidePanel through a real OSC 133 D;1 sequence.
        _type(mgr, page, "printf '\\033]133;D;1\\a'")
        side = _poll(
            lambda: _ev(mgr, "[...document.querySelectorAll('.side-panel__item')].map(e => e.innerText)"),
            lambda items: any("exited command with status 1" in item for item in items),
            timeout=8,
            message="sticky sidePanel did not appear",
        )
        _ev(mgr, "document.querySelector('.side-panel')?.remove(); true;")

        # A fresh pane has an empty write queue, so an injected out-of-order
        # write exercises the host 409 stale response and the client toast.
        _ok(mgr.click('[data-action="split-right"]'), "second pane for stale")
        _poll(lambda: _active_pane_count(mgr) == 2, timeout=10)
        pane_id = _panes(mgr)[-1]["id"]
        _ev(
            mgr,
            "(() => { const socket = window.__sockets.filter(s => s.readyState === 1).pop(); "
            f"socket.send(JSON.stringify({{type: 'write', pane: {pane_id}, seq: 42, b64: 'eA=='}})); "
            "return true; })()",
        )
        _poll(
            lambda: _body_text(mgr),
            lambda text: "stale sequence" in text,
            timeout=8,
            message="stale toast did not appear",
        )
        page.locator(".sure-pane.is-active .sure-pane__close").click()
        _poll(lambda: _ev(mgr, "document.querySelector('#close-session-dialog').open"), timeout=8)
        page.locator("#close-session-kill").click()
        _poll(lambda: _active_pane_count(mgr) == 1, timeout=15)
        _poll(lambda: len(_panes(mgr)) == 1, timeout=10)
        return f"sidePanel {side[0][:40]!r}, stale toast"

    step("sticky failure sidePanel and stale toast", status_routing)

    def buffer_limit():
        _type(mgr, page, "seq 1 2100")
        pane_id = _panes(mgr)[0]["id"]
        body = _poll(
            lambda: _api(mgr, f"/api/buffer?pane={pane_id}&limit=2000"),
            lambda data: data.get("total") == 2000,
            timeout=15,
            message="rolling buffer did not keep 2000 lines",
        )
        assert any(line.strip() == "2100" for line in body["lines"]), body["lines"][-3:]
        page.locator('[data-action="clear"]').click()
        _poll(
            lambda: _api(mgr, f"/api/buffer?pane={pane_id}&limit=2000").get("total"),
            lambda total: total == 0,
            timeout=8,
            message="clear did not reset the host buffer",
        )
        return f"rolling total {body['total']}"

    step("rolling scrollback and clear", buffer_limit)

    def export_and_print():
        _type(mgr, page, "printf 'EXPORT_ALPHA\\nEXPORT_BETA\\n'")
        _poll(lambda: "EXPORT_BETA" in page.locator(".sure-pane.is-active .xterm-rows").inner_text(), timeout=8)

        print_before = _ev(mgr, "window.__printCalls.length")
        page.locator('[data-action="print-screen"]').click()
        _poll(lambda: _ev(mgr, "window.__printCalls.length"), lambda n: n > print_before, timeout=8, message="Print Screen did not invoke print")
        screen = _ev(
            mgr,
            "[...document.querySelectorAll('iframe.sure-print-frame')].filter(f => f.title === 'Print screen').pop().srcdoc",
        )
        assert "EXPORT_ALPHA" in screen and "EXPORT_BETA" in screen
        assert "@truncated_notice" not in screen

        exported = {}
        for fmt in ("txt", "json", "html"):
            with page.expect_download(timeout=15000) as download:
                page.locator('[data-action="export"]').click()
                page.locator(f'#export-menu [data-format="{fmt}"]').click()
            item = download.value
            text = open(item.path(), encoding="utf-8").read()
            assert "EXPORT_ALPHA" in text and "EXPORT_BETA" in text, fmt
            if fmt == "json":
                parsed = json.loads(text)
                assert parsed["truncated"] is False and parsed["total"] >= 2
            if fmt == "html":
                assert "<table" in text
            exported[fmt] = len(text)

        _type(mgr, page, "seq 1 620")
        _poll(lambda: "619" in page.locator(".sure-pane.is-active .xterm-rows").inner_text(), timeout=10)
        print_before = _ev(mgr, "window.__printCalls.length")
        page.locator('[data-action="print-buffer"]').click()
        _poll(lambda: _ev(mgr, "window.__printCalls.length"), lambda n: n > print_before, timeout=10, message="Print Buffer did not invoke print")
        buffer_doc = _ev(
            mgr,
            "[...document.querySelectorAll('iframe.sure-print-frame')].filter(f => f.title === 'Print buffer').pop().srcdoc",
        )
        assert "EXPORT_ALPHA" in buffer_doc
        assert "@truncated_notice: showing lines 1-500" in buffer_doc
        return f"txt/json/html {exported}, Print Screen + truncated Print Buffer"

    step("live buffer export, Print Screen and Print Buffer", export_and_print)

    def scriptlet_approvals():
        page.locator('[data-action="clear"]').click()
        page.locator('[data-action="settings"]').click()
        page.locator("#settings-tab-scriptlets").click()
        page.locator("#scriptlet-add").click()
        _poll(lambda: _ev(mgr, "document.querySelector('#form-modal').open"), timeout=6)
        page.locator("#field-name").fill("Approval check")
        page.locator("#field-mode").select_option("semi-auto")
        page.locator("#field-body").fill("printf 'APPROVED_MARKER\\n'\n")
        page.locator('#form-modal button[type="submit"]').click()
        _poll(lambda: "Approval check" in page.locator("#scriptlets-list").inner_text(), timeout=8)

        page.locator("#scriptlets-list button", has_text="Run").first.click()
        _poll(lambda: _ev(mgr, "document.querySelector('#approval-modal').open"), timeout=8)
        summary = page.locator("#approval-summary").inner_text()
        assert "Approval check" in summary and ("pane" in summary or "session" in summary)
        assert "APPROVED_MARKER" not in page.locator("#approval-modal").inner_text()
        badge = _poll(
            lambda: _ev(mgr, "document.querySelector('[data-action=approvals] .sure-menu__badge')?.innerText ?? ''"),
            lambda value: value == "1",
            message="approval badge did not reach 1",
        )
        page.locator("#approval-approve").click()
        pane_id = _panes(mgr)[0]["id"]
        approved = _poll(
            lambda: [line for line in _buffer_lines(mgr, pane_id) if line == "APPROVED_MARKER"],
            lambda lines: len(lines) == 1,
            timeout=10,
            message="approved body did not arrive exactly once",
        )
        _poll(
            lambda: _ev(mgr, "document.querySelector('[data-action=approvals] .sure-menu__badge')?.innerText ?? ''"),
            lambda value: value == "",
            message="badge did not clear after approval",
        )

        page.locator("#scriptlet-add").click()
        _poll(lambda: _ev(mgr, "document.querySelector('#form-modal').open"), timeout=6)
        page.locator("#field-name").fill("Deny check")
        page.locator("#field-mode").select_option("semi-auto")
        page.locator("#field-body").fill("printf 'DENIED_MARKER\\n'\n")
        page.locator('#form-modal button[type="submit"]').click()
        _poll(lambda: "Deny check" in page.locator("#scriptlets-list").inner_text(), timeout=8)
        page.locator("#scriptlets-list button", has_text="Run").nth(1).click()
        _poll(lambda: _ev(mgr, "document.querySelector('#approval-modal').open"), timeout=8)
        denied_badge = _poll(
            lambda: _ev(mgr, "document.querySelector('[data-action=approvals] .sure-menu__badge')?.innerText ?? ''"),
            lambda value: value == "1",
            message="deny badge did not reach 1",
        )
        page.locator("#approval-deny").click()
        time.sleep(0.6)
        assert [line for line in _buffer_lines(mgr, pane_id) if line == "DENIED_MARKER"] == []
        _poll(
            lambda: _ev(mgr, "document.querySelector('[data-action=approvals] .sure-menu__badge')?.innerText ?? ''"),
            lambda value: value == "",
            message="badge did not clear after denial",
        )
        page.locator("#settings-close").click()
        return f"approve {approved}, deny none, badge {badge}->{denied_badge}"

    step("scriptlet semi-auto approve/deny and badge", scriptlet_approvals)

    def updates():
        page.locator('[data-action="settings"]').click()
        page.locator("#settings-tab-updates").click()
        _poll(
            lambda: page.locator("#update-latest").inner_text(),
            lambda latest: latest == UPDATE_BUILD,
            timeout=12,
            message="mock manifest was not checked",
        )
        summary = page.locator("#update-summary").inner_text()
        assert UPDATE_BUILD in summary and "available" in summary
        assert page.locator("#update-available").inner_text() == "Yes"
        assert page.locator("#update-configured").inner_text() == "Configured"

        page.locator("#update-download").click()
        _poll(
            lambda: page.locator("#update-result").inner_text(),
            lambda text: "downloaded" in text,
            timeout=15,
            message="download did not complete",
        )
        downloaded = glob.glob(os.path.join(DOWNLOADS, "*"))
        assert downloaded, "download file was not written inside the isolated HOME"

        page.locator("#update-apply").click()
        _poll(lambda: _ev(mgr, "document.querySelector('#update-confirm').open"), timeout=6)
        _poll(
            lambda: page.locator("#update-live-warning").inner_text(),
            lambda text: "active/detached session" in text,
            timeout=6,
            message="live session warning was not shown",
        )
        page.locator("#update-confirm-apply").click()
        _poll(
            lambda: page.locator("#update-result").inner_text(),
            lambda text: "started from source" in text or "cannot replace itself" in text,
            timeout=10,
            message="source-run apply refusal was not shown",
        )
        assert _ev(mgr, "fetch('/api/health').then(r => r.status)") == 200

        text = _body_text(mgr)
        storage = _ev(mgr, "JSON.stringify({...localStorage}) + ' ' + JSON.stringify({...sessionStorage})")
        assert UPDATE_URL not in text and UPDATE_URL not in storage
        assert UPDATE_SHA not in text and UPDATE_SHA not in storage
        assert "Downloads" not in text and "Downloads" not in storage
        page.locator("#settings-close").click()
        return f"check/download {UPDATE_BUILD}, apply refused, no URL/sha/path in state"

    step("Settings -> Updates with a local mock manifest", updates)

    def logout():
        page.locator('[data-action="logout"]').click()
        _poll(
            lambda: _ev(mgr, "document.querySelector('#login-view').hidden === false"),
            timeout=10,
            message="logout did not return to login",
        )
        assert _ev(mgr, "fetch('/api/auth/session').then(r => r.status)") == 401
        return "session cleared"

    def review_clipboard_and_theme():
        # Terminal-first themes are at the top and CRT is the fresh default.
        options = _ev(
            mgr,
            "[...document.querySelectorAll('#theme-select option')].map(o => [o.value, o.textContent])",
        )
        assert options[:4] == [
            ["crt", "CRT"],
            ["amber", "Amber"],
            ["green", "Green"],
            ["white", "White"],
        ], options[:6]
        assert _ev(mgr, "document.querySelector('#theme-select').value") == "crt"
        for name, bg in [("amber", "rgb(18, 12, 0)"), ("green", "rgb(4, 18, 6)"), ("white", "rgb(13, 15, 20)")]:
            page.select_option("#theme-select", name)
            state = _poll(
                lambda: _ev(
                    mgr,
                    """() => {
                      const c = document.querySelector('#console-view');
                      const s = getComputedStyle(c);
                      return { phosphor: c.dataset.phosphor, scanlines: c.dataset.scanlines,
                               bg: s.backgroundColor };
                    }""",
                ),
                lambda value: value["phosphor"] == name and value["scanlines"] == "true",
                timeout=6,
                message=f"{name} phosphor did not apply",
            )
            assert state["bg"] == bg, (name, state)
        page.select_option("#theme-select", "crt")
        _poll(
            lambda: _ev(mgr, "document.querySelector('#console-view').dataset.phosphor"),
            lambda value: value == "theme",
            timeout=6,
        )

        # Independent phosphor/scanline controls live in Settings -> Terminal.
        page.click('[data-action="settings"]')
        page.click("#settings-tab-terminal")
        _poll(
            lambda: page.locator("#terminal-form-host select").count(),
            lambda count: count == 2,
            timeout=6,
            message="terminal settings form did not render",
        )
        page.select_option('#terminal-form-host select[name="phosphor"]', "amber")
        page.select_option('#terminal-form-host select[name="scanlines"]', "off")
        _poll(
            lambda: _ev(
                mgr,
                """() => {
                  const c = document.querySelector('#console-view');
                  return { phosphor: c.dataset.phosphor, scanlines: c.dataset.scanlines };
                }""",
            ),
            lambda value: value == {"phosphor": "amber", "scanlines": "false"},
            timeout=6,
            message="terminal appearance controls did not apply",
        )
        page.locator("#settings-close").click()

        # Base themes clear the phosphor override and swap CSS live.
        page.select_option("#theme-select", "nord")
        _poll(
            lambda: mgr.get_attribute("#theme-link", "href")["data"]["value"],
            lambda value: "nord.css" in value,
            timeout=6,
            message="theme stylesheet did not switch",
        )
        page.select_option("#theme-select", "positronic")
        _poll(
            lambda: mgr.get_attribute("#theme-link", "href")["data"]["value"],
            lambda value: "positronic.css" in value,
            timeout=6,
        )

        # PuTTY mode mirrors a selection into CLIPBOARD.
        page.locator(".sure-pane.is-active .sure-pane__terminal").click()
        _type(mgr, page, "printf 'REVIEW_PUTTY\\n'")
        _poll(lambda: "REVIEW_PUTTY" in page.locator(".sure-pane.is-active .xterm-rows").inner_text(), timeout=8)
        page.locator("#sync-primary").check()
        row = page.locator(".sure-pane.is-active .xterm-rows > div").filter(has_text="REVIEW_PUTTY").last
        box = row.bounding_box()
        y = box["y"] + box["height"] / 2
        page.mouse.move(box["x"] + 2, y)
        page.mouse.down()
        page.mouse.move(box["x"] + box["width"] * 0.35, y, steps=8)
        page.mouse.up()
        _poll(lambda: _ev(mgr, "window.__clipboard.text"), lambda text: "REVIEW_PUTTY" in text, timeout=6)
        page.locator("#sync-primary").uncheck()

        # Middle click pastes PRIMARY exactly once.
        page.keyboard.type("echo ")
        tbox = page.locator(".sure-pane.is-active .sure-pane__terminal").bounding_box()
        page.mouse.move(tbox["x"] + 80, tbox["y"] + 60)
        page.mouse.down(button="middle")
        page.mouse.up(button="middle")
        page.keyboard.press("Enter")
        page.wait_for_timeout(700)
        text = page.locator(".sure-pane.is-active .xterm-rows").inner_text()
        assert "echo REVIEW_PUTTYREVIEW_PUTTY" not in text, text[-200:]

        # OSC 52 c updates the mocked system clipboard.
        _type(
            mgr,
            page,
            "printf '\\033]52;c;%s\\007' \"$(printf OSC52_E2E | base64 -w0)\"",
        )
        _poll(lambda: _ev(mgr, "window.__clipboard.text"), lambda text: text == "OSC52_E2E", timeout=6)

        # Mouse-tracking badge follows DEC 1000 on/off.
        _type(mgr, page, "printf '\\033[?1000h'")
        _poll(lambda: page.locator(".sure-pane.is-active .sure-pane__mouse").is_visible(), timeout=6)
        _type(mgr, page, "printf '\\033[?1000l'")
        _poll(lambda: page.locator(".sure-pane.is-active .sure-pane__mouse").is_hidden(), timeout=6)
        return "nord/positronic, PuTTY, single middle-click, OSC52, mouse badge"

    step("theme, clipboard, OSC 52 and mouse badge", review_clipboard_and_theme)

    def reload_persistence():
        _ok(mgr.click('[data-action="new-tab"]'), "new tab for reload")
        _poll(lambda: _tab_count(mgr) >= 2, timeout=10)
        _type(mgr, page, "printf 'RELOAD_MARKER\\n'")
        _poll(
            lambda: "RELOAD_MARKER" in page.locator(".sure-pane.is-active .xterm-rows").inner_text(),
            timeout=8,
        )
        page.reload()
        _poll(
            lambda: _ev(mgr, "document.querySelector('#console-view').hidden === false"),
            timeout=20,
            message="console did not reopen after reload",
        )
        _poll(
            lambda: _ev(mgr, "document.querySelector('#console-status').textContent"),
            lambda text: text.startswith("Relay"),
            timeout=20,
        )
        _poll(
            lambda: _ev(
                mgr,
                "[...document.querySelectorAll('.sure-pane.is-active .xterm-rows')]"
                ".map(r => r.innerText).join('\\n')",
            ),
            lambda text: "RELOAD_MARKER" in text,
            timeout=20,
            message="persisted tab did not reattach to its session",
        )
        return "tab and marker survived reload and snapshot reattach"

    step("browser reload persistence and reattach", reload_persistence)

    def stale_restored_tab():
        _ev(
            mgr,
            """() => {
              localStorage.setItem('sure-agent-term.tabs.v1', JSON.stringify({
                version: 1,
                activeId: 'tab_stale',
                tabs: [{
                  id: 'tab_stale',
                  kind: 'terminal',
                  title: 'Stale session',
                  pinned: false,
                  closable: true,
                  dirty: false,
                  meta: {
                    tree: { type: 'leaf', paneKey: 'pane_stale', sessionId: 'ses_missing' },
                    activePaneKey: 'pane_stale',
                  },
                }],
              }));
              return true;
            }""",
        )
        page.reload()
        _poll(
            lambda: _ev(mgr, "document.querySelector('#console-view').hidden === false"),
            timeout=20,
            message="console did not reopen for the stale tab",
        )
        _poll(
            lambda: _ev(
                mgr,
                "document.querySelector('.sure-pane__reattach:not([hidden])')?.textContent ?? ''",
            ),
            lambda text: "Restart shell" in text,
            timeout=20,
            message="stale tab did not offer Restart shell",
        )
        page.locator(".sure-pane__reattach").click()
        _poll(
            lambda: [s for s in _sessions(mgr) if s["state"] == "attached"],
            lambda attached: len(attached) == 1,
            timeout=20,
            message="Restart shell did not start a session",
        )
        _poll(
            lambda: _ev(mgr, "document.querySelector('.sure-pane__reattach').hidden"),
            lambda hidden: hidden is True,
            timeout=10,
        )
        return "stale session stayed visible and restarted cleanly"

    step("stale restored tab and Restart shell", stale_restored_tab)

    def review_vault_keys():
        page.locator('[data-action="settings"]').click()
        page.click("#settings-tab-keys")
        page.fill("#vault-passphrase", "E2E-Vault-1")
        page.click("#vault-unlock")
        _poll(lambda: page.locator("#vault-status").inner_text(), lambda text: "unlocked" in text.lower(), timeout=8)
        page.click("#key-add")
        page.fill("#field-name", "e2e-key")
        page.fill("#field-value", "e2e-value")
        page.locator("#form-modal button[type=submit]").click()
        _poll(lambda: page.locator("#keys-list").inner_text(), lambda text: "e2e-key" in text, timeout=8)
        assert "e2e-value" not in page.locator("#keys-list").inner_text()
        page.locator("#keys-list tr", has_text="e2e-key").get_by_role("button", name="Remove").click()
        _poll(lambda: page.locator("#keys-list").inner_text(), lambda text: "e2e-key" not in text, timeout=8)
        page.click("#vault-lock")
        _poll(lambda: page.locator("#vault-status").inner_text(), lambda text: "locked" in text.lower(), timeout=6)
        page.locator("#settings-close").click()
        return "unlock, masked key add/remove, lock"

    step("vault and key CRUD", review_vault_keys)

    def review_connections_and_forms():
        page.locator('[data-action="connections"]').click()
        page.click("#host-add")
        page.fill("#field-name", "e2e-local")
        page.select_option("#field-kind", "local")
        page.fill("#field-address", "127.0.0.1")
        page.fill("#field-port", "22")
        page.fill("#field-username", "e2e")
        page.locator("#form-modal button[type=submit]").click()
        _poll(lambda: page.locator("#hosts-list").inner_text(), lambda text: "e2e-local" in text, timeout=8)
        page.locator("#hosts-list tr", has_text="e2e-local").get_by_role("button", name="Open").click()
        _poll(lambda: page.locator(".sure-pane").count(), lambda count: count == 2, timeout=10, message="connect did not add a pane")

        # Group creation and membership.
        page.locator('[data-action="connections"]').click()
        page.click("#group-add")
        page.fill("#field-name", "e2e-group")
        page.locator("#form-modal button[type=submit]").click()
        _poll(lambda: page.locator("#groups-list").inner_text(), lambda text: "e2e-group" in text, timeout=8)
        page.locator("#groups-list tr", has_text="e2e-group").get_by_role("button", name="Members").click()
        _poll(lambda: page.locator("#group-host-select option").count(), lambda count: count > 0, timeout=8)
        _poll(lambda: page.locator("#group-members").inner_text(), lambda text: "Add host to group" in text, timeout=8)
        page.locator("#group-members").get_by_role("button", name="Add host").click()
        _poll(lambda: page.locator("#group-members").inner_text(), lambda text: "e2e-local" in text, timeout=8)

        # Form re-render keeps select and textarea values.
        page.click("#settings-tab-scriptlets")
        page.click("#scriptlet-add")
        page.select_option("#field-mode", "auto")
        page.fill("#field-body", "echo form-state")
        page.locator("#form-modal button[type=submit]").click()
        _poll(lambda: page.locator("#form-modal").inner_text(), lambda text: "required" in text.lower(), timeout=6)
        assert page.locator("#field-mode").input_value() == "auto"
        assert page.locator("#field-body").input_value() == "echo form-state"
        page.locator("#form-modal").get_by_role("button", name="Cancel").click()
        page.locator("#settings-close").click()

        # Killing a session from Connections removes it from the host list; the
        # tab stays visible so the user can see the exit state.
        page.locator('[data-action="connections"]').click()
        _poll(lambda: page.locator("#connections-list tr").count(), lambda count: count > 1, timeout=8)
        before_sessions = len(_sessions(mgr))
        page.locator("#connections-list").get_by_role("button", name="Kill").first.click()
        _poll(lambda: len(_sessions(mgr)), lambda count: count == before_sessions - 1, timeout=10)
        page.locator("#settings-close").click()
        return "host add/open, group add/member, form state, session kill"

    step("connections, groups and form state", review_connections_and_forms)

    def mobile_console_matrix():
        """Fresh mobile contexts (never resize the desktop terminal page).

        The visual viewport is the only width that matters: Android Chrome
        reported visualViewport 412 while innerWidth was inflated to 746 by
        the action strip. Reuse the authenticated storage state so the host's
        login rate limit is not touched.
        """
        assert page is not None
        storage = page.context.storage_state()
        browser = page.context.browser
        assert browser is not None
        viewports = [(390, 844), (412, 783), (900, 900), (844, 390), (412, 340)]
        checked = []

        for width, height in viewports:
            context = browser.new_context(
                viewport={"width": width, "height": height},
                storage_state=storage,
            )
            try:
                mobile = context.new_page()
                mobile.goto(UI_URL, wait_until="networkidle")
                mobile.wait_for_selector("#console-view:not([hidden])", timeout=20000)
                mobile.wait_for_function(
                    "document.querySelector('#console-status')?.textContent?.startsWith('Relay')",
                    timeout=20000,
                )

                metrics = mobile.evaluate(
                    """() => {
                      const vv = window.visualViewport;
                      return {
                        client: document.documentElement.clientWidth,
                        vw: vv?.width ?? document.documentElement.clientWidth,
                        vh: vv?.height ?? window.innerHeight,
                        scroll: document.documentElement.scrollWidth,
                      };
                    }"""
                )
                vw = metrics["vw"]
                vh = metrics["vh"]
                assert abs(metrics["client"] - width) <= 1, (width, metrics)
                assert abs(vw - width) <= 1, (width, metrics)
                assert metrics["scroll"] <= vw + 0.5, (width, metrics)

                def inside(selector: str, label: str) -> dict:
                    box = mobile.locator(selector).bounding_box()
                    assert box is not None, (width, label, "no layout box")
                    assert box["x"] >= -0.5, (width, label, box)
                    assert box["x"] + box["width"] <= vw + 0.5, (width, label, box, vw)
                    return box

                inside("#theme-select", "theme select")
                inside('[data-action="settings"]', "settings button")
                inside(".sure-console__actions", "actions strip")
                inside(".sure-tabs__bar", "tab bar")
                menu_box = inside("#console-actions .sure-menu", "menu")

                mobile.locator("#tab-overflow").click()
                mobile.wait_for_selector("#tab-sheet[open]", timeout=5000)
                sheet_box = inside("#tab-sheet", "tab sheet")
                assert sheet_box["y"] + sheet_box["height"] <= vh + 0.5, (width, sheet_box, vh)
                mobile.locator("#tab-sheet-close").click()
                mobile.wait_for_function(
                    "document.querySelector('#tab-sheet').open === false",
                    timeout=5000,
                )

                mobile.locator('[data-action="export"]').click()
                mobile.wait_for_selector("#export-menu:not([hidden])", timeout=5000)
                popover = inside("#export-menu", "export menu")
                assert popover["y"] >= menu_box["y"] + menu_box["height"] - 1, (
                    width,
                    menu_box,
                    popover,
                )
                assert popover["y"] + popover["height"] <= vh + 0.5, (width, popover, vh)
                mobile.locator('[data-action="export"]').click()

                mobile.locator('[data-action="settings"]').click()
                mobile.wait_for_selector("#settings-overlay:not([hidden])", timeout=5000)
                settings = mobile.locator(".sure-settings").bounding_box()
                assert settings is not None, (width, "settings has no box")
                assert settings["x"] >= -0.5, (width, settings)
                assert settings["x"] + settings["width"] <= vw + 0.5, (width, settings, vw)
                assert settings["y"] >= -0.5, (width, settings)
                assert settings["y"] + settings["height"] <= vh + 0.5, (width, settings, vh)
                close = mobile.locator("#settings-close").bounding_box()
                assert close is not None, (width, "settings close has no box")
                assert close["x"] >= -0.5 and close["x"] + close["width"] <= vw + 0.5, (
                    width,
                    close,
                    vw,
                )
                assert close["y"] >= -0.5 and close["y"] + close["height"] <= vh + 0.5, (
                    width,
                    close,
                    vh,
                )
                layout = mobile.evaluate(
                    """() => {
                      const body = document.querySelector('.sure-settings__layout');
                      const dialog = document.querySelector('.sure-settings');
                      const b = body.getBoundingClientRect();
                      const s = dialog.getBoundingClientRect();
                      return {
                        minHeight: getComputedStyle(body).minHeight,
                        bodyHeight: b.height,
                        settingsHeight: s.height,
                        bodyBottom: b.bottom,
                        settingsBottom: s.bottom,
                      };
                    }"""
                )
                expected_min = "0px" if width <= 720 or height <= 640 else "384px"
                assert layout["minHeight"] == expected_min, (width, height, layout)
                # Measure while the overlay is still open: a hidden ancestor
                # collapses every descendant box to zero and would make the
                # containment comparison vacuously pass.
                assert layout["bodyHeight"] > 0 and layout["settingsHeight"] > 0, (
                    width,
                    height,
                    layout,
                )
                assert layout["bodyBottom"] <= layout["settingsBottom"] + 1, (
                    width,
                    height,
                    layout,
                )

                mobile.locator("#settings-close").click()
                mobile.wait_for_function(
                    "document.querySelector('#settings-overlay').hidden === true",
                    timeout=5000,
                )

                mobile.locator(".sure-pane.is-active .sure-pane__terminal").click()
                mobile.keyboard.type("printf 'MOBILE_%s\\n' OK\n")
                mobile.wait_for_function(
                    """() => [...document.querySelectorAll('.sure-pane.is-active .xterm-rows')]
                      .map((row) => row.innerText).join('\\n').includes('MOBILE_OK')""",
                    timeout=12000,
                )

                mobile.locator('[data-action="split-right"]').click()
                mobile.wait_for_function(
                    "document.querySelectorAll('.sure-tabs__panel:not([hidden]) .sure-pane').length === 2",
                    timeout=12000,
                )
                flex = mobile.evaluate(
                    "getComputedStyle(document.querySelector('.sure-tabs__panel:not([hidden]) .sure-split--horizontal')).flexDirection"
                )
                assert flex == ("column" if width <= 720 else "row"), (width, flex)
                mobile.locator(".sure-pane.is-active .sure-pane__close").click()
                try:
                    mobile.wait_for_selector("#close-session-dialog[open]", timeout=2000)
                    mobile.locator("#close-session-kill").click()
                except Exception:  # noqa: BLE001 - a not-yet-started pane closes directly
                    pass
                mobile.wait_for_function(
                    "document.querySelectorAll('.sure-tabs__panel:not([hidden]) .sure-pane').length === 1",
                    timeout=12000,
                )
                checked.append(f"{width}x{height}")
            finally:
                context.close()

        return ", ".join(checked)

    step("mobile console matrix (visual viewport, controls, popover, settings)", mobile_console_matrix)

    step("logout", logout)
    return results


def print_summary(results: list[tuple[str, str, str]]) -> bool:
    passed = sum(1 for _, status, _ in results if status == "PASS")
    failed = len(results) - passed
    print("\n" + "=" * 64)
    print(f"E2E summary: {passed} passed, {failed} failed, {len(results)} total")
    for name, status, detail in results:
        if status == "FAIL":
            print(f"  FAIL {name}: {detail}")
    print("=" * 64)
    return failed == 0
