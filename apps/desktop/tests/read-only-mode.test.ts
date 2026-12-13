import { describe, expect, test, vi } from "vite-plus/test";
import { Compartment, EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { markdown } from "@codemirror/lang-markdown";
import { GFM } from "@lezer/markdown";
import {
  defaultHideExtensions,
  foldExtension,
  hideExtension,
  prosemarkMarkdownSyntaxExtensions,
} from "../src/lib/prosemark-core/main";
import { tableDecorations } from "../src/components/editor-area/table-decorations";
import {
  dragFreezeExtensions,
  getEffectiveSelectionRanges,
  shouldStartDragGate,
} from "../src/components/editor-area/drag-selection-gate";
import {
  readOnlyModeExtension,
  readOnlyModeExtensions,
} from "../src/components/editor-area/read-only-mode";
import { withFullParse } from "./helpers/parsed-state";

// `drag-selection-gate` is pure CodeMirror, but keep Tauri out of the graph
// the same way the other editor suites do.
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), convertFileSrc: (p: string) => p }));

const bold = "some **bold** text";
const table = ["| Name | Count |", "| --- | ---: |", "| Tea | 2 |"].join("\n");
const doc = `${bold}\n\n${table}\n\nafter`;
const insideBold = bold.indexOf("bold");
const insideTable = doc.indexOf("Tea");

function makeState(cursor: number, extra: Extension = []): EditorState {
  return withFullParse(
    EditorState.create({
      doc,
      selection: EditorSelection.cursor(cursor),
      extensions: [
        markdown({ extensions: [GFM, prosemarkMarkdownSyntaxExtensions] }),
        defaultHideExtensions,
        tableDecorations(),
        dragFreezeExtensions,
        extra,
      ],
    }),
  );
}

function hidesBoldMarks(state: EditorState): boolean {
  let hidden = 0;
  state.field(hideExtension).between(0, bold.length, (from, to) => {
    if (doc.slice(from, to) === "**") hidden++;
  });
  return hidden === 2;
}

function tableIsRendered(state: EditorState): boolean {
  let rendered = false;
  state.field(foldExtension).between(insideTable, insideTable, (_from, _to, deco) => {
    if ((deco.spec as { widget?: unknown }).widget !== undefined) rendered = true;
  });
  return rendered;
}

describe("reading mode (editor.read-only)", () => {
  test("a caret inside markdown reveals it when editable", () => {
    expect(hidesBoldMarks(makeState(insideBold))).toBe(false);
    expect(tableIsRendered(makeState(insideTable))).toBe(false);
  });

  test("a caret inside markdown keeps it rendered when read-only", () => {
    expect(hidesBoldMarks(makeState(insideBold, readOnlyModeExtension))).toBe(true);
    expect(tableIsRendered(makeState(insideTable, readOnlyModeExtension))).toBe(true);
  });

  test("toggling the compartment rebuilds hide and fold without a selection change", () => {
    const compartment = new Compartment();
    const editable = makeState(insideTable, compartment.of(readOnlyModeExtensions(false)));
    expect(tableIsRendered(editable)).toBe(false);

    const reading = editable.update({
      effects: compartment.reconfigure(readOnlyModeExtensions(true)),
    }).state;
    expect(reading.readOnly).toBe(true);
    expect(tableIsRendered(reading)).toBe(true);

    const back = reading.update({
      effects: compartment.reconfigure(readOnlyModeExtensions(false)),
    }).state;
    expect(tableIsRendered(back)).toBe(false);
  });

  test("toggling rebuilds the bold marks too", () => {
    const compartment = new Compartment();
    const editable = makeState(insideBold, compartment.of([]));
    expect(hidesBoldMarks(editable)).toBe(false);
    const reading = editable.update({
      effects: compartment.reconfigure(readOnlyModeExtension),
    }).state;
    expect(hidesBoldMarks(reading)).toBe(true);
  });

  test("drops edits, keeps selection moves and writer swaps", () => {
    const state = makeState(0, readOnlyModeExtension);

    const typed = state.update({ changes: { from: 0, insert: "x" }, userEvent: "input.type" });
    expect(typed.state.doc.toString()).toBe(doc);

    const checkbox = state.update({
      changes: { from: 0, insert: "x" },
      userEvent: "input.toggle-checkbox",
    });
    expect(checkbox.state.doc.toString()).toBe(doc);

    const moved = state.update({ selection: EditorSelection.cursor(5) });
    expect(moved.state.selection.main.head).toBe(5);

    for (const userEvent of ["writer.swap", "writer.reload"]) {
      const swapped = state.update({
        changes: { from: 0, to: state.doc.length, insert: "other note" },
        userEvent,
      });
      expect(swapped.state.doc.toString()).toBe("other note");
    }
  });

  test("the drag gate stays off and decorations see no selection", () => {
    const state = makeState(insideBold, readOnlyModeExtension);
    expect(shouldStartDragGate(state, { isPrimary: true, button: 0, target: null })).toBeNull();
    expect(getEffectiveSelectionRanges(state)).toEqual([]);

    const editable = makeState(insideBold);
    expect(
      shouldStartDragGate(editable, { isPrimary: true, button: 0, target: null }),
    ).not.toBeNull();
  });
});
