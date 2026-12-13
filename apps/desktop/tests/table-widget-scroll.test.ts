// @vitest-environment jsdom
// jsdom for the widget's DOM and mouse events. jsdom does no layout, so the
// geometry a scrollbar press depends on (`clientHeight`, `offsetY`) is pinned
// by hand on each element and event.
import { describe, expect, test } from "vite-plus/test";
import { EditorSelection, EditorState } from "@codemirror/state";
import { markdown } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import type { WidgetType } from "@codemirror/view";
import { GFM } from "@lezer/markdown";
import { foldExtension } from "../src/lib/prosemark-core/main";
import { tableDecorations } from "../src/components/editor-area/table-decorations";

const doc = ["| A | B |", "| --- | --- |", "| 1 | 2 |", "", "after"].join("\n");

function foldedTableWidget(): WidgetType {
  let state = EditorState.create({
    doc,
    extensions: [markdown({ extensions: [GFM] }), tableDecorations()],
    selection: EditorSelection.single(doc.length),
  });
  ensureSyntaxTree(state, doc.length, 1000);
  state = state.update({ selection: state.selection }).state;

  let widget: WidgetType | undefined;
  state.field(foldExtension).between(0, doc.length, (_from, _to, decoration) => {
    widget ??= (decoration.spec as { widget?: WidgetType }).widget;
  });
  if (!widget) throw new Error("Expected a folded table widget");
  return widget;
}

function pressOn(target: HTMLElement, offsetY: number): MouseEvent {
  const event = new MouseEvent("mousedown", { bubbles: true });
  Object.defineProperty(event, "offsetY", { value: offsetY });
  target.dispatchEvent(event);
  return event;
}

describe("table widget horizontal scroll", () => {
  test("leaves presses on the wrapper's horizontal scrollbar to the browser", () => {
    const widget = foldedTableWidget();
    // `toDOM` never touches the view; the cast only satisfies its signature.
    const dom = widget.toDOM(undefined as never);
    Object.defineProperty(dom, "clientHeight", { value: 100 });

    // Below the client box is the scrollbar.
    expect(widget.ignoreEvent(pressOn(dom, 106))).toBe(true);
    // Inside it (the wrapper's own vertical padding) is an ordinary press.
    expect(widget.ignoreEvent(pressOn(dom, 99))).toBe(false);
  });

  test("still lets the editor handle presses on the table itself", () => {
    const widget = foldedTableWidget();
    const dom = widget.toDOM(undefined as never);
    const cell = dom.querySelector("td");
    if (!cell) throw new Error("Expected a rendered body cell");
    Object.defineProperty(cell, "clientHeight", { value: 20 });

    // A cell press reaches CodeMirror, which moves the selection in and
    // reveals the source, however far down the cell it lands.
    expect(widget.ignoreEvent(pressOn(cell, 40))).toBe(false);
  });
});
