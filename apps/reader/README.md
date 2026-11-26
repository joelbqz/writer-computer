# reader-computer

An experimental read-only markdown reader for the terminal. It shows a
document rendered by Writer's own editor (the desktop app's
`createEditorExtensions`, theme and fonts: headings, tables, Mermaid, math,
images) inside the terminal it was launched from, using the
[kitty graphics protocol](https://sw.kovidgoyal.net/kitty/graphics-protocol/).

```sh
vp install
vp run reader#build                       # builds the page into apps/reader/dist
node apps/reader/bin/reader-computer.js README.md
node apps/reader/bin/reader-computer.js some/folder   # opens its README.md / index.md
```

It needs Google Chrome (or `READER_CHROME=/path/to/chrome`) and a terminal
that answers the kitty graphics query. Verified on screen in Ghostty; Rex
answers the queries and its input works, but its image output wasn't
inspected. kitty and WezTerm should work but weren't tried. Node ≥ 23.6 runs the TypeScript CLI
directly; on Node 22 the bin script re-executes itself with
`--experimental-strip-types`.

## Keys

| Key                                                  | Action                                                                              |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `q`, `Ctrl-C`                                        | Quit                                                                                |
| Wheel / trackpad                                     | Scroll                                                                              |
| Arrows, `j` `k`, PgUp PgDn, Space, Home End, `g` `G` | Scroll                                                                              |
| Click a link                                         | Follow it: `.md` links open in the reader, anchors scroll, URLs open in the browser |
| Drag, double / triple click                          | Select; the text is copied to the clipboard                                         |
| `/`                                                  | Search; type, Enter to keep, Esc to close                                           |
| `n` / `N`                                            | Next / previous match                                                               |
| `b`, Backspace                                       | Back to the previous document                                                       |
| `t`                                                  | Toggle light / dark                                                                 |
| `r`                                                  | Reload the file from disk                                                           |

The theme follows the terminal's background (OSC 11), then macOS appearance;
`--theme light|dark` forces one. `reader-computer --help` lists all options.

## How it works

```
terminal ⇄ CLI (Node) ⇄ headless Chrome ⇄ reader page (apps/reader/src)
         kitty graphics   DevTools protocol    the desktop editor, read-only
         SGR mouse / keys over a pipe
```

- **Page** (`src/main.ts`): a Vite page like `apps/playground`, mounting the
  desktop editor straight from `apps/desktop/src` with `EditorView.editable`
  off and the app's default theme applied through `applyTheme`. Tauri is
  stubbed: `convertFileSrc` points image URLs at the CLI's file server, every
  other call fails. Link clicks, search and selection are reader-specific
  (see below). The page talks to the CLI through a CDP binding
  (`window.__readerHost`) and exposes `window.__reader` (`src/protocol.ts`).
- **CLI** (`cli/`): serves `dist/` and the document's workspace (git root, or
  its folder) from a loopback HTTP server behind a random token; launches
  headless Chrome with `--remote-debugging-pipe` (no port; Chrome dies with
  the pipe); injects the document with `Page.addScriptToEvaluateOnNewDocument`.
- **Frames**: `Page.startScreencast` sends a PNG whenever the page repaints.
  Each one is placed at the top-left of the alt screen, scaled to the cell
  grid (`c`/`r`), alternating two image ids so the next frame is placed
  before the previous one is deleted (no flicker). Frames are sent without
  `q`, so the terminal replies `OK` once it has decoded and placed each one;
  that reply is the pacing. One frame is in the terminal and at most one
  waits unacknowledged (which holds Chrome's screencast), so a slow terminal
  drops frames instead of falling behind (250 ms timeout if no reply comes).
  Transmission is `t=t` (a temp file the
  terminal reads and deletes) when the terminal proves it can read our temp
  files, otherwise direct base64 in 4096-byte chunks.
- **Size**: the viewport is the cell grid (`CSI 16 t` cell size × columns and
  rows) in device pixels. Cells 24 px or taller mean a Retina display and a 2x
  page (`--scale` overrides). Chrome is started with
  `--force-device-scale-factor` because screencast frames ignore the
  `Emulation` scale factor. On `SIGWINCH` the viewport follows.
- **Input**: raw mode, SGR mouse with pixel coordinates (1016) and any-motion
  tracking, and the kitty keyboard protocol. Vertical wheel ticks and the
  scroll keys go to the page's smooth scroller (`src/smooth-scroll.ts`):
  each moves a target and the page glides toward it every animation frame,
  on the main thread so CodeMirror draws newly exposed lines in the same
  frame. Clicks, drags and other keys replay as CDP `Input.dispatchMouseEvent`
  / `dispatchKeyEvent`. Queued wheel ticks merge and mouse moves collapse
  while Chrome is busy.
- **Exit**: on `q`, signals, crashes or Chrome dying, the terminal is
  restored synchronously (images deleted, modes and keyboard protocol popped,
  alt screen left), then Chrome is killed and its profile removed.

### Reader behavior vs. the editor

Writer reveals markdown wherever the selection is, and a selection inside a
table, math or image widget opens its raw-markdown edit mode. That's right
for an editor and wrong for a reader, so:

- the selection rests at the end of the document;
- a single click doesn't place a caret or select a widget (drags and
  double clicks still select, revealing the markdown as Writer does);
- search highlights matches and scrolls to them without selecting them.
  Matches inside a rendered table or diagram scroll into view but aren't
  highlighted, since that text is widget DOM.

## Debugging and measuring

- `--dump-frame out.png [--size 1000x1200 --scale 2]` renders one frame without
  a terminal.
- `--log FILE` logs terminal capabilities, geometry, per-frame PNG size and
  write time, input → frame latency, and page errors / console output.
- `--record DIR` saves every frame shown.
- `--stats` prints a summary on exit.
- `vp run reader#dev` serves the page on port 1431 and `--dev` loads it from
  there, for editing the page without rebuilding.

Measured locally on an M-series Mac, reading the repo README at Ghostty's
full-window Retina size (124×51 cells, 1984×1734 px frames), timed from a
fake terminal on the pty that replies `OK` after a simulated decode time:

- PNG frames average ~375 KB (up to ~600 KB); writing one to the terminal
  takes under 1 ms with temp files.
- One wheel tick to the first frame at the terminal: p50 ~45 ms.
- A trackpad-like stream (a tick every 16 ms) scrolls at 60 fps with frame
  intervals p50 16.7 ms / p95 18.5 ms when the terminal decodes in 8 ms, and
  at ~34 fps (p95 30 ms) when it takes 25 ms.

## Limitations

- Read-only; no file watching (`r` reloads).
- The theme is the app's defaults, not the user's Writer settings.
- Frontmatter renders as the editor shows it, without the app's frontmatter
  panel; the app's scroll fade and section rail aren't drawn.
- One Chrome per reader (~1 s startup).
- Over SSH, frames go direct (temp files are on the wrong machine) and the
  CLI runs where the files are, so Chrome must be installed there.
