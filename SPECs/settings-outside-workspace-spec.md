# Settings and Actions Outside a Workspace

> The compact-window parts below were superseded by [virtual-workspaces-spec.md](virtual-workspaces-spec.md), which removed that window. The welcome-screen and hidden-window fixes still apply.

Issue: [#154](https://github.com/joelbqz/writer-computer/issues/154), "cannot open settings when not on the vault", and its comment.

## Problem

Three window states had no way to reach Preferences, and the compact window had no way to reach most other actions:

- **Compact window** (a single `.md` file opened from Finder, the CLI or a drop): `openPreferences` and the palette's Settings command returned early in compact chrome, so Cmd+, did nothing. The comment adds that the sidebar, new tab, new note and open workspace actions live in the sidebar and tab strip, which the compact window doesn't have. Cmd+P, Cmd+O and Cmd+N were gated on a workspace root, so they did nothing either, although `docs/keyboard-shortcuts.md` said they worked; only Cmd+Shift+P opened the palette.
- **Welcome screen** (no folder open): Cmd+, opened a Settings tab in the store, but `resolveAppView` showed the welcome screen whenever there was no root, so nothing changed on screen.
- **Every window hidden** (the last Cmd+W hides the main window): the menu handler emitted to the focused or a visible window, found none, and dropped the event.

## Behavior

- Cmd+, and the palette's Settings command work in every window.
- With no folder open, Settings replaces the welcome screen, with the tab strip showing the Settings tab. Cmd+W closes it and the welcome screen comes back.
- In a compact window, Settings covers the note (the file tab stays mounted underneath). The title pill reads "Settings". Cmd+W or the back arrow closes it and returns to the note. Picking another file from the pill replaces both, as before.
- In a compact window, Cmd+P and Cmd+O open the palette on the global recents list (what Cmd+Shift+P already did), and Cmd+N opens Create New File, which makes the note next to the open one.
- A new palette command in compact windows, **Open Containing Folder as Workspace**, opens the note's folder in a new workspace window with the note as its first tab. It's the way from a single note to the sidebar and tabs. Compact windows still never turn into workspace windows in place (see `global-compact-mode-spec.md`).
- If no window is visible, Preferences… shows the main window first, then opens Settings in it.

## Implementation Notes

- `resolveAppView(root, chromeMode, activeTabKind)`: with no root, the welcome screen stands in for the launcher only, so any other active page renders through `EditorArea`. `AppLayout` reads the kind with `useActiveTabKind` (a primitive selector, so the layout re-renders only when the kind changes).
- `openPreferences` (`use-menu-events.ts`) no longer checks the chrome mode; `openOrFocus` already does the right thing in each state (it replaces a launcher and appends after a file tab).
- Compact Cmd+W: `use-keyboard-shortcuts.ts` closes the active tab only when it isn't a file tab, and calls `preventDefault` so the native Close Window item doesn't also close the window. A file tab still falls through to Close Window, as before.
- Compact Back: `CompactNavControls` closes the Settings tab instead of navigating while Settings is active (the Settings tab has no history of its own).
- Rust: the `preferences.open` menu handler calls `reveal_window` on the main window when no webview window is visible, then emits as before.

## Verification

- Unit: `tests/app-view.test.ts`, `tests/menu-events.test.ts` (compact opens Settings over the note and closing it returns to the note; with no workspace Settings replaces the launcher).
- e2e: `e2e/specs/settings-outside-workspace.spec.js` (fresh e2e data dir): welcome screen Cmd+, and palette Settings, compact window Cmd+, / Cmd+W / Back, compact Cmd+P palette with both commands, and compact Cmd+N.

## Not done

- No native File menu (New Note, Open…, Open Folder…). Shortcuts stay JS-only; a menu would make them discoverable without the palette and is a separate change.
- Settings in a compact window is a page in the window, not a separate Preferences window.
