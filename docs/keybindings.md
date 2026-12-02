# Keybindings contract

This is the M3 console contract. It is fixed before the UI exists so the
implementation has a specification rather than an accident. M0 does not
implement any of these bindings. M3 must implement this table or update this
document in the same commit.

Modifier notation: `Ctrl`, `Shift`, `Alt`, `Meta`. A binding fires only when the
terminal has focus and the application is not in a modal text field. Bindings
are matched by physical key where the browser allows it, so `Ctrl+Shift+C` is
not the same as typing an uppercase `C`.

## Global

| Binding | Action |
| --- | --- |
| `Ctrl+Shift+K` | Command palette (not implemented in v0.3.1) |
| `Ctrl+Shift+T` | New terminal pane |
| `Ctrl+Shift+W` | Close focused pane (confirm if a child is running) |
| `Ctrl+Shift+Q` | Quit the host |
| `Ctrl+Shift+,` | Open settings |
| `F1` | Help overlay with this table |
| `Escape` | Close the topmost overlay; otherwise pass through |

## Panes and focus

| Binding | Action |
| --- | --- |
| `Ctrl+Shift+Enter` | Split right |
| `Ctrl+Shift+Alt+Enter` | Split down |
| `Ctrl+Tab` | Next pane |
| `Ctrl+Shift+Tab` | Previous pane |
| `Alt+ArrowLeft/Right/Up/Down` | Move focus by direction |
| `Ctrl+Shift+ArrowLeft/Right` | Resize pane horizontally |
| `Ctrl+Shift+ArrowUp/Down` | Resize pane vertically |
| `Ctrl+Shift+1…9` | Focus pane by ordinal |
| `Ctrl+Shift+F6` | Cycle focus (keyboard-only fallback) |

## Terminal editing and scrollback

| Binding | Action |
| --- | --- |
| `Ctrl+C` | Smart copy: selection -> CLIPBOARD; no selection -> send `\x03` |
| `Ctrl+Shift+C` | Copy selection to CLIPBOARD |
| `Ctrl+Shift+V` | Paste CLIPBOARD |
| `Shift+Insert` | Paste CLIPBOARD |
| Middle click | Paste PRIMARY |
| `Ctrl+Shift+A` | Copy Whole (the focused pane's scrollback) |
| `Ctrl+Shift+L` | Clear the focused scrollback (xterm and the host buffer) |
| `Ctrl+Shift+E` | Open the Export menu (.txt/.json/.html) |
| `Ctrl+Shift+P` | Print Screen (visible xterm viewport) |
| `Ctrl+Alt+P` | Print Buffer (host live buffer, default 500, ceiling 2000) |
| `Ctrl+Shift+F` | Search scrollback (M3c) |
| `Shift+PageUp/PageDown` | Scroll one page |
| `Shift+Home/End` | Scroll to top/bottom |
| `Ctrl+Shift+Home` | Scroll to the oldest retained line |
| `Ctrl+L` | Send the terminal's clear sequence (not a UI clear) |

`Ctrl+C` is the only plain control key the M3b-1 shell interprets: with a
selection it copies, and with no selection it sends `\x03` exactly as before.
`Ctrl+D`, `Ctrl+Z`, `Ctrl+\` and every other unmodified control key are sent to
the PTY untouched. Multi-line pastes first raise `E_PASTE_MULTILINE`; the
confirmation dialog may remember the choice for the session.

**Mouse selection.** A drag selects text and updates PRIMARY, whether or not
the browser's native Linux middle-click paste exists. Middle click pastes
PRIMARY exactly once (the native X11 paste event is consumed and routed through
the same multi-line confirmation path). When an application enables DEC mouse
tracking (1000/1002/1003), the pane header shows a `mouse` badge and the first
enable raises a hint: hold **Shift** and drag to select instead of sending the
drag to the application.

## Agent and scriptlet controls

| Binding | Action |
| --- | --- |
| `Ctrl+Shift+Space` | Toggle the agent console |
| `Ctrl+Shift+Enter` (console focus) | Send the prompt |
| `Ctrl+Shift+Y` | Approve the pending scriptlet step |
| `Ctrl+Shift+N` | Deny the pending scriptlet step |
| `Ctrl+Shift+X` | Stop the active scriptlet |
| `Ctrl+Shift+B` | Toggle sibling/brain panel |
| `Ctrl+Shift+S` | Show session state (phase, panes, brain health) |

`Ctrl+Shift+Y`/`N` map to the FSM `approve`/`deny` events and only fire while
the state is `awaiting-approval`. `Ctrl+Shift+X` maps to `reset`.

## Invariants

1. **Plain keys belong to the child.** Any key without `Ctrl+Shift`, `Alt` or a
   function-key prefix is written to the PTY exactly as received, including
   `Escape` when no overlay is open.
2. **Copy/paste uses the browser clipboard.** The host never reads the OS
   clipboard directly. OSC 52 `c` updates CLIPBOARD and `p` updates PRIMARY in
   the shell; the shell writes the browser clipboard only after a user gesture
   or an explicit OSC 52 event. The "PuTTY" toggle (`syncPrimaryToClipboard`)
   mirrors selections to CLIPBOARD. On a non-secure LAN HTTP origin the shell
   falls back to a `<textarea>` paste box instead of assuming Clipboard API
   access.
3. **No destructive binding is unconfirmed.** Closing a pane with a live child,
   quitting with running panes and resetting an active scriptlet require a
   confirmation unless the user enabled "don't ask again".
4. **Bindings are discoverable.** Every action appears in the command palette
   and the help overlay with its current binding.
5. **Platform differences are explicit.** On macOS, `Meta` may substitute for
   `Ctrl` only for the global clipboard and settings bindings; the terminal
   control-key contract above does not change.
6. **Accessibility.** Every binding has a command-palette action, so no action
   is keyboard-trap-only. Focus is never moved without a visible indicator.
