import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

/**
 * Reading mode (`editor.read-only`). One extension, swapped in and out of a
 * compartment by `useProsemarkEditor`:
 *
 *  - `EditorState.readOnly` blocks typing, paste, cut and undo, and is the
 *    flag prosemark's `unfurlSelectionRanges` reads: with it set no mark is
 *    revealed and no widget unfolds, wherever the caret goes.
 *  - The transaction filter is the backstop for the handlers that dispatch
 *    edits on their own (checkbox clicks, list and formatting keymaps, the
 *    mermaid editor): any doc change is dropped unless it is a `writer.*`
 *    swap or external reload, which must still land.
 *  - The caret is hidden. Selection still works, so text can be copied.
 */
export function blocksReadOnlyEdit(tr: {
  docChanged: boolean;
  startState: EditorState;
  isUserEvent(event: string): boolean;
}): boolean {
  return tr.docChanged && tr.startState.readOnly && !tr.isUserEvent("writer");
}

const readOnlyEditFilter = EditorState.transactionFilter.of((tr) =>
  blocksReadOnlyEdit(tr) ? [] : tr,
);

const readOnlyTheme = EditorView.theme({
  "&.cm-read-only .cm-cursorLayer": { display: "none" },
});

export const readOnlyModeExtension: Extension = [
  EditorState.readOnly.of(true),
  readOnlyEditFilter,
  EditorView.editorAttributes.of({ class: "cm-read-only" }),
  EditorView.contentAttributes.of({ "aria-readonly": "true" }),
  readOnlyTheme,
];

export function readOnlyModeExtensions(readOnly: boolean): Extension {
  return readOnly ? readOnlyModeExtension : [];
}
