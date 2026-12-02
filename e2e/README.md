# Browser matrix (M3c)

`e2e/` is the committed Playwright matrix for the shipped console. It drives
the real host, not a mocked server:

```bash
npm ci
npm run build
python3 e2e/run_tests.py
```

The runner starts the CLI exactly as the release does:

```bash
node packages/cli/dist/index.js serve --ui --port 0 --relay-port 0 --no-open
```

with a throw-away `SURE_TERM_HOME`, a throw-away `HOME` (so updater downloads
stay inside the test tree), `SURE_TERM_ADMIN_EMAIL`,
`SURE_TERM_ADMIN_PASSWORD`, `SURE_TERM_SHELL=/bin/sh` and a loopback
`SURE_TERM_UPDATE_URL` served by a mock manifest in the runner process. The UI
and relay URLs are parsed from the host's own stdout. The server process group,
the browser and the mock release server are always stopped in `finally`,
including on a failed assertion.

No test reaches the public network. There is no real credential in the tree:
the admin password is generated per run, and the only address used is
`admin@example.com`.

## Requirements

- Node 22 and the built workspace (`npm run build`).
- Python 3.12.
- `playwright` and its Chromium browser.
- `sure-web-testing`, the same package the `sure-examples` chatbot uses.

### Install sure-web-testing

From a checkout:

```bash
python -m pip install -e <sure-web-testing-checkout>
python -m playwright install chromium
```

Or point the runner at a source tree without installing it:

```bash
export SURE_WEB_TESTING_SRC=<sure-web-testing-checkout>/src
export PYTHONPATH="$SURE_WEB_TESTING_SRC:$PYTHONPATH"
```

The runner imports `src.browser.BrowserManager` from an installed package and
falls back to `browser.BrowserManager` from `SURE_WEB_TESTING_SRC` or a sibling
`sure-web-testing/src` checkout. If neither is importable it exits with the
exact install hint instead of skipping the matrix.

### `ALLOW_EVALUATE`

`BrowserManager.evaluate()` refuses to run unless `ALLOW_EVALUATE=true` is set
in the process that owns the manager. The runner sets it before importing the
manager. The matrix needs it for three narrow, local-only checks:

- a clipboard recorder installed before page scripts run (the browser cannot
  expose X11 PRIMARY or complete a headless system copy);
- a captured `WebSocket` instance, to close the relay deterministically and to
  inject one out-of-order write for the host's 409 `stale` response;
- reading the iframe `srcdoc` and the DOM/`localStorage` state after the
  update check.

It does not bypass the product, execute server data, or touch another origin.

## Pinned CI checkout

`.github/workflows/ci.yml` adds an `e2e` job next to the existing Node
verify/bench job. It runs on `ubuntu-24.04` (the image Playwright 1.58
supports), checks out this repository with `actions/checkout@v6`,
installs Node 22 and Python 3.12, checks out
`ShingWong/sure-web-testing` at commit
`d18a3de18528f43271096125b33d0108c0d5008a`, installs
`playwright==1.58.0`, runs `npm ci && npm run build`, then
`python3 e2e/run_tests.py`. The commit and the Playwright version are pinned;
there is no floating branch and no unpinned pip package.

## Matrix

| Area | What is asserted |
| --- | --- |
| Login | local-admin form, `POST /api/auth/login`, console view after session |
| Panes | 1/2/4 creation, `data-layout` `1x1`/`2x1`/`2x2`, focus, FIT resize through a viewport change, distinct live pane ids |
| Clipboard | real mouse selection + `Ctrl+Shift+C`, Copy Whole, single-line paste, multi-line `E_PASTE_MULTILINE` confirmation, textarea fallback when `navigator.clipboard` is absent |
| Toolbar | exact `title` and `aria-label` `"<Description> (<Shortcut>)"` |
| Routing | client relay close -> reconnecting -> reconnected pane, OSC 133 `D;1` sticky sidePanel, `buffer_limit` toast and 2000-line ceiling, injected stale write toast |
| Buffer/print | live buffer txt/json/html downloads, Print Screen `srcdoc` with visible lines, Print Buffer `srcdoc` with `@truncated_notice`; print invocation is counted through a stubbed `contentWindow.print` |
| Scriptlets | add a semi-auto scriptlet, run, badge, approve once, deny writes nothing, badge clears |
| Updates | loopback mock manifest check/download, source-run apply refusal, host stays healthy, update URL/sha/download path absent from UI state |
| Logout | session cookie cleared, login view returns |

The print stub matters in headless Chromium: `window.print()` has no dialog
there, so the test replaces `print` in each frame with a `postMessage` marker
and asserts the marker plus the generated `srcdoc`. That is the real print
path (`iframe.srcdoc` -> `contentWindow.print()`), only the headless dialog is
stubbed.

## Known limits

- Browsers do not expose X11 PRIMARY, so PRIMARY lives in shell state and the
  matrix records the Clipboard API calls made by the shell.
- A real print dialog cannot be inspected headlessly; the iframe `srcdoc` and
  the invocation marker are the assertion.
- The host's simple-auth adapter rate-limits repeated logins (five attempts in
  five minutes). The matrix signs in once and reuses the session; a runner
  restart gets a fresh host and a fresh auth store.
- Updater `apply` is expected to refuse because the test host is a source run
  (`node packages/cli/dist/index.js`). The matrix asserts the explanatory
  refusal, not a binary swap.
