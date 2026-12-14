# Virtual Workspaces

Replaces the compact single-file window (`global-compact-mode-spec.md`, `compact-window-spec.md`).

## Problem

A markdown file opened on its own (Finder, the Dock, a drop, `writer note.md`) opened in a compact window: no sidebar, no tabs, no Preferences (#154), and a second code path every feature had to opt into. An agent that wants to show someone ten files had no way to do it except one compact window each.

## Model

A window holds one of:

- a **folder workspace** (unchanged): a folder, walked and indexed, watched recursively;
- a **virtual workspace**: a list of files. The sidebar lists exactly those files; ⌘P searches them; links resolve among them and next to each note; each file is watched for outside changes;
- nothing (the welcome screen).

A single file opened on its own is a virtual workspace of one file.

## Where an open lands

Folders open as folder workspaces, as before. Markdown files:

| Source                                                                                                                                                  | Lands in                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Finder (double-click, Open With, several selected), the Dock icon, a drop, the welcome screen's Open File, a recent note in the palette, `writer --add` | 1. a folder window whose folder holds the file: a tab there. 2. otherwise the virtual workspace the file was dropped or opened in, or the most recently focused virtual workspace window: the file joins it as the active tab. 3. otherwise a new virtual workspace window. |
| `writer a.md b.md …` (people and agents)                                                                                                                | A new virtual workspace window holding exactly those files, the first one active. If a window already holds exactly that set, it comes forward instead.                                                                                                                     |

Files from one Finder open or one `writer` call stay together.

### Names

`writer --name "Release review" a.md b.md` gives the new virtual workspace a name, shown at the bottom of the sidebar instead of "2 notes". With `--add`, `--name` picks the workspace to add to: the window whose virtual workspace has that name, or a new one with that name when none does. An agent can then build a named set over several calls without depending on which window was used last. Names are per window and aren't remembered after the window closes.

A window opened on a virtual workspace of one file starts with its sidebar closed; one opened with several files starts with it open. Either way the global "sidebar visible" setting is untouched.

## Folders

A virtual workspace can also list folders. A folder shows as an expandable row in the same flat list (the folder tree a folder workspace shows under Everything, minus Pinned and Recents), and everything under it counts as part of the workspace: ⌘P and `[[` cover its markdown files, its `.gitignore` rules apply, and it is watched recursively, so notes created, renamed or deleted elsewhere show up. Creating, renaming, moving and deleting inside a listed folder work as in a folder workspace. A file inside a listed folder isn't listed on its own.

A folder joins a virtual workspace when it is opened as part of a group:

| How                                                                                                              | Result                                                                                           |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `writer folder` on its own, Finder, the Dock                                                                     | A folder workspace, as before.                                                                   |
| `writer --name "Review" plan.md specs/`, `writer --add specs/`, or folders mixed with files in one `writer` call | The folders join the virtual workspace like the files.                                           |
| Dropping a folder on a window that holds a virtual workspace                                                     | It joins that workspace. Dropped on any other window, it opens as a folder workspace, as before. |

Remove from Workspace on a folder takes the whole folder out and closes the tabs of notes inside it.

## Inside a virtual workspace

- Sidebar: one flat list of the files in the order they were added, with no section titles (titles or filenames per the sidebar label setting). When two notes share a name, each shows its folder, dimmed, after the name. Clicking opens a tab; right-click offers Remove from Workspace and Reveal in Finder. Pinned, Recents and Everything are folder features and are hidden. The bottom of the sidebar shows the workspace's name, or "N notes".
- ⌘P searches the workspace's files and commands. Wiki links resolve against the same list, then next to the note.
- ⌘N creates the note next to the active one and adds it to the workspace.
- **Open Note's Folder** (palette) opens the active note's vault or repo root (nearest folder with `.obsidian` or `.git`), else its own folder, as a folder workspace in its own window.
- Closing the last tab shows the empty-tab page; the files stay in the sidebar.

## Transport

macOS `writer` used `open -a Writer <path>`, which the app can't tell from a Finder open. It now opens `writer://open?mode=new&path=…&path=…` (or `mode=add`) with `open -a`, so it still reaches the intended app copy. The app registers the `writer` URL scheme. Any app or web page can open such a link; browsers ask first, and the app only accepts existing folders and markdown files, which it opens in an editor. Linux and Windows pass `--new`/`--add` and the paths as arguments.

## Implementation

Rust:

- `WorkspaceState.virtual_files: Option<VirtualWorkspace>` (id + files) replaces `standalone_file`. `open_virtual_workspace` / `add_virtual_files` / `remove_virtual_file` build `file_index` from the list (so `fuzzy_search`, link resolution and `read_recent_files` work unchanged) and run one watcher over the files' folders (non-recursive, events filtered to the files).
- `PendingOpenPayload` gains `files: Vec<String>` for virtual opens. Routing lives in `lib.rs` (`route_open`), used by every entry point, with `AppState` tracking window focus order to find the most recent virtual workspace window (pending windows count, so quick successive `--add`s join the same one).
- The CLI accepts several paths and `--add`.

Frontend: `useWorkspaceStore.virtualFiles`; the sidebar's `VirtualFilesSection`; `handleOpenPayload` applies folder, add-to-virtual and new-virtual payloads. Removed: `CompactFileLayout`, the compact picker, chrome modes, "Open File in Compact Window", the single-file `watch_standalone_file` path.

## Later

- Remember virtual workspaces: restore at launch, list them with recent workspaces and in the Dock menu.
- A manifest file (files, globs and folders) an agent writes that opens as a virtual workspace and stays in sync with it.
