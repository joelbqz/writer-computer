# Open a folder or Obsidian vault

Writer Computer works on the folders of markdown files you already have: an Obsidian vault, the docs folder of a git repository, a personal wiki. There is nothing to import. Writer reads your `.md` files where they are and saves them back in place.

## Open a folder

Any of these opens a folder as a workspace:

- Choose **Open Folder…** from the workspace menu at the top of the sidebar.
- Run **Open Workspace** from the command palette (⌘P).
- Drag the folder onto a Writer window.
- Run `writer path/to/folder` in a terminal. See [the writer command](#the-writer-command).

You can keep several workspaces open at once, each in its own window. Right-click Writer's Dock icon to reopen a recent one.

To open an Obsidian vault, open the vault's folder. Writer doesn't need anything from the `.obsidian` folder and never writes to it. See [Obsidian compatibility](/docs/obsidian/) for the syntax it understands.

## Open a single note

Open a `.md`, `.markdown` or `.mdx` file with Writer, from Finder, by dragging it onto Writer, or with `writer note.md`, and it opens in a window of its own with just that note: tabs, search and Preferences work as usual, and the sidebar (closed to start with) lists the note. Notes you open from Finder or drag onto that window afterwards join it, so the sidebar lists everything you opened. A note that belongs to a folder you already have open in Writer opens as a tab in that folder's window instead.

`writer a.md b.md c.md` opens the notes together in a new window, and `writer --add d.md` adds a note to the window you used last. Add `--name "Release review"` to name the window's set of notes; with `--add`, the name picks which window to add to (and starts one if there isn't one yet). This is handy for scripts and AI agents that want to show you a set of files.

Folders can join too: `writer plan.md specs/` opens a note and the whole `specs` folder in one window, `writer --add docs/` adds a folder to the window you used last, and dragging a folder onto such a window adds it. A folder shows as an expandable tree in the sidebar, and search and `[[` links cover every note inside it. `writer specs/` on its own still opens the folder as a workspace of its own.

These windows are remembered: they're listed in the workspace menu at the bottom of the sidebar and in the Dock menu, reopen with the tabs you had, and the most recent one comes back when Writer starts.

### Workspace files

A `.writerspace` file describes such a window, so a script or an AI agent can hand you a set of notes. It's JSON, with paths and patterns relative to the file:

```json
{
  "name": "Release review",
  "files": ["plan.md", "notes/risks.md"],
  "folders": ["specs"],
  "globs": ["meetings/2026-*.md"]
}
```

Every field is optional. Patterns match markdown notes inside the file's folder (`*` stays in one folder, `**` crosses folders). Open it with `writer review.writerspace` or by double-clicking it. The window keeps up with the file: change the file and the window follows; add or remove notes in the window and the file is updated. A note that only a pattern brings in has to be removed by changing the pattern.

To see the rest of the folder a note lives in, run **Open Note's Folder** from the command palette: its vault or git repository (or else its own folder) opens as a workspace.

## What Writer does with your files

- **Treats `.md`, `.markdown` and `.mdx` files as notes.** They show up in the sidebar and search like any other note. In an MDX file you edit the source; its JSX components aren't rendered.
- **Saves plain markdown in place.** Writer doesn't convert, rename or move your files, and keeps its settings and session in its own app data folder, not in your notes folder.
- **Pasted images go next to the note.** Pasting an image into `note.md` saves it in a `note-assets` folder beside the note and inserts a standard markdown image link, so the image shows up in other apps too. Pasted images can be up to 5 MB.
- **Picks up changes made elsewhere.** Files you create, rename, edit or delete outside Writer, in Obsidian, another editor or with `git pull`, show up in the sidebar, and open notes reload with the new content.
- **Leaves out what you don't edit.** Files ignored by `.gitignore`, hidden folders such as `.git` and `.obsidian`, and `node_modules` are left out of the sidebar and search.

Large folders open quickly: the window shows the top level of the folder and your last open note first, and builds the search index in the background.

## The writer command

Choose **Writer → Install 'writer' Command Line Tool…** to add a `writer` command at `/usr/local/bin/writer`. macOS may ask for an administrator password. Then, in a terminal:

```sh
writer .                # open the current folder
writer ~/notes          # open a folder
writer todo.md          # open one note
writer a.md b.md        # open several notes in one window
writer --add c.md       # add a note to the window you used last
writer plan.md specs/   # a note and a whole folder in one window
writer review.writerspace   # open a workspace file
writer --name "Review" a.md b.md   # name the window's set of notes
writer --add --name "Review" c.md  # add to the window named "Review"
```

`writer --help` lists the options. The same menu item uninstalls the command.
