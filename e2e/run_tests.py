# SPDX-License-Identifier: MIT
"""Run the sure-agent-term browser matrix against a real host.

The runner owns three things and cleans them up on every path:

1. a throw-away ``SURE_TERM_HOME`` (and a throw-away ``HOME`` so the updater's
   default Downloads directory stays inside the test tree);
2. a loopback mock release manifest/payload for Settings -> Updates;
3. the real CLI host, started exactly as production starts it:

       node packages/cli/dist/index.js serve --ui --port 0 --no-open

The UI URL and relay URL are parsed from the host's own stdout; the relay
shares the UI port by default. The browser is
created through ``sure-web-testing``'s ``BrowserManager`` (the same package the
sure-examples chatbot uses), so ``ALLOW_EVALUATE=true`` must be set in this
process before the manager runs an ``evaluate`` call.

Usage:

    python3 e2e/run_tests.py

See ``e2e/README.md`` for install, ``PYTHONPATH`` and the pinned CI checkout.
"""

from __future__ import annotations

import hashlib
import os
import platform
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ADMIN_EMAIL = "admin@example.com"
RELEASE_BUILD = "e2e-release-2"
PAYLOAD = b"sure-agent-term E2E mock update payload\n"


def _arch() -> str:
    machine = platform.machine().lower()
    return "arm64" if machine in {"arm64", "aarch64"} else "x64"


def _platform() -> str:
    if sys.platform.startswith("linux"):
        return "linux"
    if sys.platform == "darwin":
        return "darwin"
    return "win32"


def _node_asset_key() -> str:
    return f"{_platform()}-{_arch()}"


class _ReleaseHandler(BaseHTTPRequestHandler):
    """A deterministic loopback release feed; no external network."""

    manifest_url = ""
    payload_path = "/payload"

    def do_GET(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler API
        if self.path == "/latest.json":
            digest = hashlib.sha256(PAYLOAD).hexdigest()
            body = (
                '{"version":"0.3.1","assets":{"'
                + _node_asset_key()
                + '":{"build":"'
                + RELEASE_BUILD
                + '","url":"'
                + self.manifest_url.rsplit("/latest.json", 1)[0]
                + self.payload_path
                + '","sha256":"'
                + digest
                + '","size":'
                + str(len(PAYLOAD))
                + "}}}"
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path == self.payload_path:
            self.send_response(200)
            self.send_header("content-type", "application/octet-stream")
            self.send_header("content-length", str(len(PAYLOAD)))
            self.end_headers()
            self.wfile.write(PAYLOAD)
            return
        self.send_response(404)
        self.send_header("content-length", "0")
        self.end_headers()

    def log_message(self, _format: str, *_args: object) -> None:
        # The manifest is test-only; do not fill the CI log with request lines.
        return


def _start_release_server() -> tuple[ThreadingHTTPServer, str]:
    server = ThreadingHTTPServer(("127.0.0.1", 0), _ReleaseHandler)
    port = server.server_address[1]
    url = f"http://127.0.0.1:{port}/latest.json"
    _ReleaseHandler.manifest_url = url
    thread = threading.Thread(target=server.serve_forever, name="release-feed", daemon=True)
    thread.start()
    return server, url


def _wait_for_urls(log_path: Path, process: subprocess.Popen, timeout: float = 25.0) -> tuple[str, str]:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"host exited with {process.returncode} before printing its URLs")
        try:
            text = log_path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            text = ""
        ui = re.search(r"^UI on (http://\S+)", text, re.MULTILINE)
        relay = re.search(r"^relay on (ws://\S+)", text, re.MULTILINE)
        if ui is not None and relay is not None:
            return ui.group(1).rstrip("/"), relay.group(1)
        time.sleep(0.1)
    raise RuntimeError("host did not print the UI and relay URLs within the timeout")


_NO_PROXY = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _wait_for_health(ui_url: str, timeout: float = 20.0) -> None:
    deadline = time.time() + timeout
    target = f"{ui_url}/api/health"
    while time.time() < deadline:
        try:
            with _NO_PROXY.open(target, timeout=1.0) as response:
                if response.status == 200:
                    return
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            pass
        time.sleep(0.1)
    raise RuntimeError(f"host health endpoint did not become ready at {target}")


def _terminate(process: subprocess.Popen) -> None:
    if process.poll() is not None:
        return
    try:
        os.killpg(os.getpgid(process.pid), signal.SIGTERM)
    except ProcessLookupError:
        return
    try:
        process.wait(timeout=10)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(os.getpgid(process.pid), signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pass


def _ensure_sure_web_testing() -> type:
    """Import BrowserManager from the installed package or a sibling checkout."""
    try:
        from src.browser import BrowserManager  # type: ignore
        return BrowserManager
    except ImportError:
        pass
    candidates = []
    configured = os.environ.get("SURE_WEB_TESTING_SRC")
    if configured:
        candidates.append(Path(configured))
    candidates.extend(
        [
            ROOT.parent / "sure-web-testing" / "src",
            ROOT.parent.parent / "sure-web-testing" / "src",
        ]
    )
    for candidate in candidates:
        if (candidate / "browser.py").is_file():
            sys.path.insert(0, str(candidate))
            from browser import BrowserManager  # type: ignore
            return BrowserManager
    raise RuntimeError(
        "sure-web-testing is not importable. Install it (pip install -e <checkout>) "
        "or set SURE_WEB_TESTING_SRC to its src directory. See e2e/README.md."
    )


def main() -> int:
    if shutil.which("node") is None:
        print("e2e: node is not on PATH", file=sys.stderr)
        return 1
    if not (ROOT / "packages" / "cli" / "dist" / "index.js").is_file():
        print("e2e: packages/cli/dist/index.js is missing; run npm run build", file=sys.stderr)
        return 1
    if not (ROOT / "ui" / "dist" / "index.html").is_file():
        print("e2e: ui/dist/index.html is missing; run npm run build", file=sys.stderr)
        return 1

    # BrowserManager gates evaluate() on this process environment. The matrix
    # needs it for the clipboard recorder, socket capture and state assertions.
    os.environ["ALLOW_EVALUATE"] = "true"

    try:
        BrowserManager = _ensure_sure_web_testing()
    except RuntimeError as error:
        print(f"e2e: {error}", file=sys.stderr)
        return 1

    work = Path(tempfile.mkdtemp(prefix="sure-agent-term-e2e-"))
    home = work / "home"
    browser_home = work / "browser-home"
    downloads = browser_home / "Downloads"
    home.mkdir(parents=True, mode=0o700)
    downloads.mkdir(parents=True, mode=0o700)
    log_path = work / "host.log"
    release_server = None
    host = None
    manager = None
    success = False
    try:
        release_server, manifest_url = _start_release_server()
        digest = hashlib.sha256(PAYLOAD).hexdigest()

        # A runtime-generated credential: the repository never stores a named
        # password literal, and the policy needs upper case + a digit.
        password = f"E2e-{secrets.token_hex(8)}"

        env = os.environ.copy()
        env.update(
            {
                "SURE_TERM_HOME": str(home),
                "HOME": str(browser_home),
                "SURE_TERM_ADMIN_EMAIL": ADMIN_EMAIL,
                "SURE_TERM_ADMIN_PASSWORD": password,
                "SURE_TERM_SHELL": "/bin/sh",
                "SURE_TERM_UPDATE_URL": manifest_url,
                "SURE_TERM_UI_DIR": str(ROOT / "ui" / "dist"),
            }
        )
        env.pop("SURE_TERM_VAULT_PASSPHRASE", None)

        print("e2e: starting the real host")
        with log_path.open("w", encoding="utf-8") as log:
            host = subprocess.Popen(
                [
                    "node",
                    "packages/cli/dist/index.js",
                    "serve",
                    "--ui",
                    "--port",
                    "0",
                    "--no-open",
                ],
                cwd=ROOT,
                env=env,
                stdout=log,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        ui_url, relay_url = _wait_for_urls(log_path, host)
        if urllib.parse.urlparse(ui_url).port != urllib.parse.urlparse(relay_url).port:
            raise SystemExit(f"the relay did not share the UI port: {ui_url} vs {relay_url}")
        _wait_for_health(ui_url)
        print(f"e2e: UI {ui_url}")
        print(f"e2e: relay {relay_url}")

        os.environ.update(
            {
                "SURE_TERM_E2E_UI_URL": ui_url,
                "SURE_TERM_E2E_RELAY_URL": relay_url,
                "SURE_TERM_E2E_ADMIN_EMAIL": ADMIN_EMAIL,
                "SURE_TERM_E2E_ADMIN_PASSWORD": password,
                "SURE_TERM_E2E_UPDATE_URL": manifest_url,
                "SURE_TERM_E2E_UPDATE_SHA": digest,
                "SURE_TERM_E2E_UPDATE_BUILD": RELEASE_BUILD,
                "SURE_TERM_E2E_HOME": str(home),
                "SURE_TERM_E2E_DOWNLOADS": str(downloads),
            }
        )

        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from test_agent_term import print_summary, run_all_tests

        manager = BrowserManager()
        results = run_all_tests(manager)
        success = print_summary(results)
    except Exception as error:  # noqa: BLE001 - the runner reports any failure
        print(f"e2e: {error}", file=sys.stderr)
        try:
            print("---- host log ----", file=sys.stderr)
            print(log_path.read_text(encoding="utf-8", errors="replace"), file=sys.stderr)
        except OSError:
            pass
        success = False
    finally:
        if manager is not None:
            try:
                manager.close()
            except Exception:  # noqa: BLE001 - cleanup must not mask the result
                pass
        if host is not None:
            _terminate(host)
        if release_server is not None:
            release_server.shutdown()
            release_server.server_close()
        if success:
            shutil.rmtree(work, ignore_errors=True)
        else:
            print(f"e2e: artifacts kept at {work}", file=sys.stderr)
    return 0 if success else 1


if __name__ == "__main__":
    sys.exit(main())
