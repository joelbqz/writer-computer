import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import type { SyntaxNodeRef } from "@lezer/common";
import { foldableSyntaxFacet } from "@/lib/prosemark-core/main";
import { renderMermaid } from "./mermaid-renderer";
import { MERMAID_CANVAS_HEIGHT, MermaidCanvasHandle, mountMermaidCanvas } from "./mermaid-canvas";
import { openMermaidFullscreen } from "./mermaid-fullscreen";
import "./mermaid-canvas.css";

// Outer widget padding (top + bottom). `mermaid-canvas.css` splits this
// evenly across top/bottom so `estimatedHeight` matches the rendered box.
const WIDGET_VERTICAL_PADDING = 16;

// Map keyed by wrapper DOM element so `updateDOM` and `destroy` can find the
// live canvas handle without round-tripping through CodeMirror state. Weak so
// disposed wrappers don't leak.
const widgetHandles = new WeakMap<HTMLElement, MermaidCanvasHandle>();

/**
 * Mermaid widget. Identity is the fence text: it determines both the body
 * (which drives the SVG cache) and the inline editor's content. The Edit-code
 * toggle lives entirely inside the canvas frame, so it never participates in
 * widget identity and a toggle never triggers a CodeMirror rebuild.
 */
class MermaidWidget extends WidgetType {
  constructor(
    readonly body: string,
    readonly fenceText: string,
    // Reading mode drops the canvas's Edit-code panel. Part of identity so
    // toggling it rebuilds the canvas with or without the panel.
    readonly readOnly: boolean,
  ) {
    super();
  }

  eq(other: MermaidWidget): boolean {
    return this.fenceText === other.fenceText && this.readOnly === other.readOnly;
  }

  // Fixed height regardless of diagram size, so the heightmap settles on a
  // stable value immediately.
  get estimatedHeight(): number {
    return MERMAID_CANVAS_HEIGHT + WIDGET_VERTICAL_PADDING;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrapper = document.createElement("div");
    wrapper.className = "cm-mermaid-widget";
    wrapper.contentEditable = "false";
    wrapper.dataset.readOnly = String(this.readOnly);

    const host = document.createElement("div");
    host.className = "cm-mermaid-canvas";
    host.tabIndex = 0;
    wrapper.append(host);

    const ariaLabel = `Mermaid diagram: ${this.body.split("\n")[0]}`;
    const onExpand = () => openMermaidFullscreen(this.body, ariaLabel);
    const onSourceChange = this.readOnly
      ? undefined
      : (next: string) => writeFenceText(view, host, next);

    // Synchronous render. Pele is sync and the SVG cache makes repeat calls
    // O(map lookup), so the wrapper paints with its final SVG in the same
    // frame it enters the DOM — no IntersectionObserver, no async gap that
    // can leave the user stuck on a placeholder.
    const handle = mountMermaidCanvas(host, {
      diagram: renderMermaid(this.body),
      ariaLabel,
      source: this.fenceText,
      onSourceChange,
      onExpand,
    });
    widgetHandles.set(wrapper, handle);

    return wrapper;
  }

  // Called when the new widget isn't `eq` to the old one but CM is willing to
  // reuse the existing DOM. Returning `true` keeps the DOM (and the nested
  // editor's focus, selection, scroll, history) intact across source changes.
  updateDOM(dom: HTMLElement, _view: EditorView): boolean {
    const handle = widgetHandles.get(dom);
    if (!handle) return false;
    // The Edit-code panel is mounted once, so a reading-mode toggle needs a
    // fresh canvas rather than a source update.
    if (dom.dataset.readOnly !== String(this.readOnly)) return false;
    handle.updateSource(renderMermaid(this.body), this.fenceText);
    return true;
  }

  destroy(dom: HTMLElement): void {
    const handle = widgetHandles.get(dom);
    handle?.destroy();
    widgetHandles.delete(dom);
  }

  ignoreEvent(): boolean {
    // The canvas owns all pointer/keyboard interaction inside the widget.
    // Without this CodeMirror would also process clicks and try to place the
    // caret at the replaced range, hijacking the toggle and zoom buttons.
    return true;
  }
}

/**
 * Find the FencedCode node enclosing the position of `host` in the document.
 *
 * `posAtDOM` for a Decoration.replace widget that covers `[node.from, node.to]`
 * resolves at the boundary; we try side=-1 first and fall back to side=1.
 */
function findEnclosingFencedCode(view: EditorView, host: HTMLElement) {
  const pos = view.posAtDOM(host);
  const tree = syntaxTree(view.state);
  for (const side of [-1, 1] as const) {
    let node = tree.resolveInner(pos, side);
    while (node.name !== "FencedCode" && node.parent) node = node.parent;
    if (node.name === "FencedCode") return node;
  }
  return null;
}

/**
 * Dispatch a transaction on the outer view replacing the *entire fence*
 * (opening marker, info string, body, closing marker) with `next`. Position
 * is resolved live from the syntax tree at call time, so it stays correct
 * even as text above the fence shifts.
 *
 * If the user breaks the fence syntax mid-edit (e.g. they delete the closing
 * ```), the parser stops recognizing it as a FencedCode on the next rebuild
 * and the widget collapses to raw markdown — that's the natural consequence
 * of editing the full fence, and the user can recover by completing the
 * fence again.
 */
function writeFenceText(view: EditorView, host: HTMLElement, next: string): void {
  const fence = findEnclosingFencedCode(view, host);
  if (!fence) return;
  if (view.state.doc.sliceString(fence.from, fence.to) === next) return;
  view.dispatch({
    changes: { from: fence.from, to: fence.to, insert: next },
    // No `selection` field: leave the outer selection where it was. The
    // widget owns its own focus (inside the nested editor) and we don't
    // want to scroll the outer viewport.
  });
}

/**
 * Extract info string and code content for a FencedCode node. Lezer's tree:
 *   FencedCode → CodeMark, CodeInfo, CodeText, CodeMark
 * Multiple CodeText children can occur (e.g. blockquoted fences); we
 * concatenate their slices.
 */
function parseFencedCode(
  state: { doc: { sliceString(from: number, to: number): string } },
  node: SyntaxNodeRef,
): { info: string; source: string; closed: boolean } | undefined {
  let info = "";
  let source = "";
  let marks = 0;

  let child = node.node.firstChild;
  while (child) {
    if (child.name === "CodeInfo") {
      info = state.doc.sliceString(child.from, child.to);
    } else if (child.name === "CodeText") {
      source += state.doc.sliceString(child.from, child.to);
    } else if (child.name === "CodeMark") {
      marks++;
    }
    child = child.nextSibling;
  }

  if (!info) return undefined;
  // Opening and closing fence are both CodeMarks; an unclosed fence (still
  // being typed) runs to the end of the document with only the opening one.
  return { info, source, closed: marks >= 2 };
}

const mermaidFoldExtension = foldableSyntaxFacet.of({
  nodePath: "FencedCode",
  keepDecorationOnUnfold: true,
  buildDecorations: (state, node) => {
    const parsed = parseFencedCode(state, node);
    if (!parsed) return undefined;

    if (!parsed.info.trim().toLowerCase().startsWith("mermaid")) return undefined;
    // A fence without its closing ``` is still being typed. Replacing it would
    // swallow the line under the caret and push the caret out of the block,
    // so it stays plain source until the writer closes it.
    if (!parsed.closed) return undefined;

    const body = parsed.source.trim();
    if (!body) return undefined;

    const fenceText = state.doc.sliceString(node.from, node.to);
    const widget = new MermaidWidget(body, fenceText, state.readOnly);
    // Always replace the entire fence with the rendered canvas. Editing
    // happens inside the canvas (a nested editor panel), not by exposing
    // the underlying markdown via selection — so there's no preview/edit
    // decoration switch.
    return Decoration.replace({ widget, block: true, inclusiveStart: true }).range(
      node.from,
      node.to,
    );
  },
});

export function mermaidDecorations() {
  return [mermaidFoldExtension];
}
