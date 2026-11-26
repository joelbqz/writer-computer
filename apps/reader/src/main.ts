import { EditorView } from "@codemirror/view";
import { Compartment, EditorSelection, EditorState, Prec, type Extension } from "@codemirror/state";
import { createEditorExtensions } from "@/components/editor-area/editor-extensions";
import { findHeadingBySlug, linkHrefAt } from "@/components/editor-area/link-navigation";
import { findOuterScroller, scrollPosToSafeTop } from "@/components/editor-area/editor-scroll";
import {
  applyEditorSearchQuery,
  closeEditorSearch,
  collectMatches,
  findNextMatch,
  findPreviousMatch,
  openEditorSearch,
  useEditorSearchStore,
} from "@/components/editor-area/editor-search-store";
import { resolveLinkTarget } from "@/lib/paths";
import { SETTINGS_SCHEMA } from "@/lib/settings-schema";
import { applyCssVarBindings, applyTheme } from "@/lib/theme";
import "@/components/editor-area/prosemark-theme.css";
import "./reader.css";
import type { HostMessage, ReaderApi, ReaderInit, ReaderTheme } from "./protocol";

declare global {
  interface Window {
    __READER_INIT__?: ReaderInit;
    /** CDP binding installed by the CLI (`Runtime.addBinding`). */
    __readerHost?: (payload: string) => void;
    __reader?: ReaderApi;
    __view?: EditorView;
  }
}

const init = window.__READER_INIT__;
if (!init) throw new Error("reader: window.__READER_INIT__ missing (start the page from the CLI)");

function send(message: HostMessage) {
  window.__readerHost?.(JSON.stringify(message));
}

/** File URL on the CLI's local server for an absolute path. */
function fsUrl(path: string): string {
  return init!.fsBase + path.split("/").map(encodeURIComponent).join("/");
}

// The editor's image and wiki-embed widgets call Tauri's `convertFileSrc`
// while rendering. Point it at the CLI's file server so local images load.
// Every other Tauri call fails: the reader has no backend.
(window as unknown as { __TAURI_INTERNALS__: object }).__TAURI_INTERNALS__ = {
  convertFileSrc: (path: string) => fsUrl(path),
  invoke: (cmd: string) => Promise.reject(new Error(`reader: no Tauri backend (${cmd})`)),
};

// The app's theme comes from the settings schema defaults, applied through
// the same code path the desktop settings store uses.
const SETTINGS_DEFAULTS: Record<string, unknown> = Object.fromEntries(
  SETTINGS_SCHEMA.map((def) => [def.key, def.default]),
);
function setTheme(theme: ReaderTheme) {
  applyTheme(theme, SETTINGS_DEFAULTS);
}
applyCssVarBindings(SETTINGS_DEFAULTS);
setTheme(init.theme);

let currentPath = init.path;

async function fileExists(path: string): Promise<boolean> {
  const res = await fetch(fsUrl(path), { method: "HEAD" });
  return res.ok;
}

function scrollToAnchor(view: EditorView, anchor: string) {
  const heading = findHeadingBySlug(view.state.doc.toString(), anchor);
  if (!heading) {
    showNotice(`Heading "#${anchor}" not found in this document`);
    return;
  }
  const scroller = findOuterScroller(view.dom);
  if (scroller) scrollPosToSafeTop(view, scroller, heading.pos, "auto");
}

/** Reader replacement for the desktop's `followLink`: anchors scroll here,
 *  everything else is handed to the CLI (which owns files and the OS). */
async function followLink(view: EditorView, href: string) {
  const target = await resolveLinkTarget(href, currentPath, init!.workspaceRoot, fileExists);
  if (!target) return;
  switch (target.kind) {
    case "same-doc-anchor":
      scrollToAnchor(view, target.anchor);
      return;
    case "internal":
      if (target.path === currentPath) {
        if (target.anchor) scrollToAnchor(view, target.anchor);
        return;
      }
      send({ type: "navigate", path: target.path, anchor: target.anchor });
      return;
    case "external-url":
      send({ type: "open-url", url: target.url });
      return;
    default:
      send({ type: "open-path", path: target.path });
  }
}

// Claims link presses before the desktop's `linkNavigationExtension` (also
// `Prec.highest`, but listed later), which would route them through Tauri.
const readerLinks = Prec.highest(
  EditorView.domEventHandlers({
    mousedown(event, view) {
      if (linkHrefAt(event, view) === null) return false;
      event.preventDefault();
      return true;
    },
    click(event, view) {
      const href = linkHrefAt(event, view);
      if (href === null) return false;
      event.preventDefault();
      followLink(view, href).catch((error: unknown) => {
        showNotice(`Could not open link: ${String(error)}`);
      });
      return true;
    },
  }),
);

const extensions: Extension[] = [
  readerLinks,
  ...createEditorExtensions(
    () => currentPath,
    () => false,
    new Compartment(),
  ),
  EditorView.editable.of(false),
  EditorState.readOnly.of(true),
];

const scroller = document.getElementById("scroller");
const host = document.getElementById("editor");
if (!scroller || !host) throw new Error("reader: #scroller / #editor missing");

// Prosemark reveals markdown syntax wherever the selection touches it. A
// reader has no caret, so park the selection at the end of the document,
// which (for files ending in a newline) is an empty line touching nothing.
function readerState(content: string): EditorState {
  return EditorState.create({
    doc: content,
    selection: EditorSelection.cursor(content.length),
    extensions,
  });
}

const view = new EditorView({ parent: host, state: readerState(init.content) });
window.__view = view;
// Keyboard scrolling (arrows, PgUp/PgDn, Space, Home/End) acts on the focused
// scroll container; the non-editable editor never takes focus itself.
scroller.focus();

// ---- Notice + search bar: the reader's only chrome ---------------------------

const noticeEl = document.createElement("div");
noticeEl.className = "reader-notice";
document.body.append(noticeEl);
let noticeTimer: ReturnType<typeof setTimeout> | undefined;

function showNotice(text: string | null) {
  clearTimeout(noticeTimer);
  noticeEl.textContent = text ?? "";
  noticeEl.hidden = !text;
  if (text) noticeTimer = setTimeout(() => showNotice(null), 3000);
}
showNotice(null);

const searchEl = document.createElement("div");
searchEl.className = "reader-search";
searchEl.hidden = true;
document.body.append(searchEl);

function renderSearchBar() {
  const { isOpen, query } = useEditorSearchStore.getState();
  searchEl.hidden = !isOpen;
  if (!isOpen) return;
  const matches = collectMatches(view, query);
  const count = matches
    ? `${matches.activeIndex + 1}/${matches.ranges.length}`
    : query
      ? "no matches"
      : "";
  searchEl.textContent = `/${query}`;
  const countEl = document.createElement("span");
  countEl.textContent = count;
  searchEl.append(countEl);
}

/** First visible document position: search starts from what's on screen. */
function topVisiblePos(): number {
  const top = scroller!.getBoundingClientRect().top;
  return view.lineBlockAtHeight(Math.max(0, top - view.documentTop)).from;
}

// ---- API for the CLI ---------------------------------------------------------

window.__reader = {
  load({ path, content, anchor }) {
    currentPath = path;
    closeEditorSearch();
    renderSearchBar();
    view.setState(readerState(content));
    scroller.scrollTop = 0;
    if (anchor) requestAnimationFrame(() => scrollToAnchor(view, anchor));
  },
  setTheme,
  search(query) {
    if (!useEditorSearchStore.getState().isOpen) {
      openEditorSearch(view);
      const pos = topVisiblePos();
      view.dispatch({ selection: EditorSelection.cursor(pos) });
    }
    applyEditorSearchQuery(view, query, "");
    if (query) {
      // Re-run from the start of the current match so extending the query
      // keeps the same hit selected when it still matches.
      const { from } = view.state.selection.main;
      view.dispatch({ selection: EditorSelection.cursor(from) });
      findNextMatch(view);
    }
    renderSearchBar();
  },
  searchStep(direction) {
    if (!useEditorSearchStore.getState().isOpen) return;
    if (direction === 1) findNextMatch(view);
    else findPreviousMatch(view);
    renderSearchBar();
  },
  closeSearch() {
    closeEditorSearch();
    renderSearchBar();
  },
  notice: showNotice,
};

send({ type: "ready" });
