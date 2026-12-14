import { useEffect, useRef, useState } from "react";
import { EditorView, drawSelection } from "@codemirror/view";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { history } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { GFM } from "@lezer/markdown";
import {
  prosemarkBasicSetup,
  prosemarkBaseThemeSetup,
  prosemarkMarkdownSyntaxExtensions,
} from "@/lib/prosemark-core/main";
import { headingDecorations } from "@/components/editor-area/heading-decorations";
import { markdownFormatting } from "@/components/editor-area/markdown-formatting";
import { viewportParsePlugin } from "@/components/editor-area/viewport-parse";
import { createEditorExtensions } from "@/components/editor-area/editor-extensions";
import { readOnlyModeExtensions } from "@/components/editor-area/read-only-mode";
import { useSettingsStore } from "@/stores/settings-store";
import "@/components/editor-area/prosemark-theme.css";

// `?full` mounts the desktop app's complete extension set (tables, math,
// Mermaid, HTML blocks, wiki links, search, clipboard) instead of the core
// subset; its Tauri-backed actions (link opening, native clipboard menu,
// image file URLs) fail when triggered, but editing and rendering work.
const FULL = new URLSearchParams(location.search).has("full");

// `?full&readonly` starts in reading mode (`editor.read-only`). Flip it live
// with `window.__setReadOnly(true | false)`.
const READ_ONLY = new URLSearchParams(location.search).has("readonly");
const readOnlyCompartment = new Compartment();

// `?dark` renders with the app's dark theme tokens. Flip it live with
// `document.documentElement.dataset.theme = "light" | "dark"`.
document.documentElement.dataset.theme = new URLSearchParams(location.search).has("dark")
  ? "dark"
  : "light";

// Image and wiki-embed widgets call Tauri's `convertFileSrc` while rendering;
// without a stand-in the throw leaves CodeMirror's view tree broken. The
// resulting asset:// URLs don't load, so local images show as broken.
if (FULL) {
  const w = window as unknown as { __TAURI_INTERNALS__?: object };
  w.__TAURI_INTERNALS__ ??= {
    convertFileSrc: (path: string, protocol = "asset") =>
      `${protocol}://localhost/${encodeURIComponent(path)}`,
    invoke: () => Promise.reject(new Error("playground: no Tauri backend")),
  };
}

function editorExtensions(): Extension[] {
  if (FULL) {
    return createEditorExtensions(
      () => "/playground/note.md",
      () => false,
      new Compartment(),
      readOnlyCompartment,
      READ_ONLY,
    );
  }
  return [
    markdown({ extensions: [GFM, prosemarkMarkdownSyntaxExtensions] }),
    history(),
    prosemarkBasicSetup(),
    drawSelection(),
    prosemarkBaseThemeSetup(),
    viewportParsePlugin,
    headingDecorations,
    markdownFormatting,
  ];
}

const SAMPLE = `# List playground

- jev limitations (quoted from docs): "Set the key in the gateway."
  Your Gateway team must allow the provider.
- im creating a sub item!!
- jev API (from the core package): an async generator yielding events.
  Candidate shape: id, description, root.
- shadcn charts: https://ui.shadcn.com/docs/components/chart

Plain paragraph after the list.
`;

// Renders the document with whitespace made visible and the caret marked,
// so what the editor did to the markdown is readable next to the rendering.
function SourceView({ doc, head }: { doc: string; head: number }) {
  const before = doc.slice(0, head);
  const after = doc.slice(head);
  const show = (s: string) =>
    s.split(/(\n| {2,}|\t)/).map((part, i) => {
      if (part === "\n") return <span key={i}>{"⏎\n"}</span>;
      if (part === "\t")
        return (
          <span key={i} className="ws">
            {"→"}
          </span>
        );
      if (/^ {2,}$/.test(part))
        return (
          <span key={i} className="ws">
            {"·".repeat(part.length)}
          </span>
        );
      return <span key={i}>{part}</span>;
    });
  return (
    <pre className="pg-source" data-testid="source">
      {show(before)}
      <span className="caret" />
      {show(after)}
    </pre>
  );
}

export function App() {
  const host = useRef<HTMLDivElement>(null);
  const [doc, setDoc] = useState(SAMPLE);
  const [head, setHead] = useState(0);

  useEffect(() => {
    if (!host.current) return;
    const view = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: SAMPLE,
        extensions: [
          ...editorExtensions(),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) setDoc(update.state.doc.toString());
            if (update.docChanged || update.selectionSet) {
              setHead(update.state.selection.main.head);
            }
          }),
        ],
      }),
    });
    // Exposed for browser automation: `window.__view.state.doc.toString()`.
    (window as unknown as { __view: EditorView; __EditorView: typeof EditorView }).__view = view;
    (window as unknown as { __EditorView: typeof EditorView }).__EditorView = EditorView;
    (window as unknown as { __setReadOnly: (on: boolean) => void }).__setReadOnly = (on) =>
      view.dispatch({ effects: readOnlyCompartment.reconfigure(readOnlyModeExtensions(on)) });
    // The app's settings store, for flipping editor settings in `?full` mode:
    // `__settings.setState(s => ({ settings: { ...s.settings, [key]: value } }))`.
    (window as unknown as { __settings: typeof useSettingsStore }).__settings = useSettingsStore;
    view.focus();
    return () => view.destroy();
  }, []);

  return (
    <div className="pg">
      <div className="pg-editor">
        <div className="pg-toolbar">rendered editor (desktop app's editor core + theme)</div>
        <div ref={host} data-testid="editor" />
      </div>
      <div>
        <div className="pg-toolbar" style={{ paddingTop: 24 }}>
          markdown source (· = two or more spaces, → = tab, ⏎ = newline)
        </div>
        <SourceView doc={doc} head={head} />
      </div>
    </div>
  );
}
