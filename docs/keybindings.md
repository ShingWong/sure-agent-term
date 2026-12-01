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
| `Ctrl+Shift+P` | Command palette |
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
| `Ctrl+Shift+C` | Copy selection |
| `Ctrl+Shift+V` | Paste clipboard |
| `Ctrl+Shift+A` | Select all in the focused pane |
| `Ctrl+Shift+F` | Search scrollback |
| `Ctrl+Shift+K` | Clear the focused scrollback |
| `Shift+PageUp/PageDown` | Scroll one page |
| `Shift+Home/End` | Scroll to top/bottom |
| `Ctrl+Shift+Home` | Scroll to the oldest retained line |
| `Ctrl+L` | Send the terminal's clear sequence (not a UI clear) |

`Ctrl+C`, `Ctrl+D`, `Ctrl+Z`, `Ctrl+\` and every other unmodified control key
are sent to the PTY. The UI never intercepts a plain control key.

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
   clipboard directly. OSC 52 updates the core buffer; M3 may mirror it into
   the browser clipboard only after a user gesture.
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
