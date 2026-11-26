// Find-in-document for the reader. The desktop search selects each match,
// and a selection inside a table, Mermaid or math block puts that block into
// its raw-markdown edit mode, which is right for an editor and wrong for a
// reader. Here matches are only decorated and scrolled to; the selection
// never moves.

import { SearchCursor } from "@codemirror/search";
import { type EditorState, StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView } from "@codemirror/view";

interface Match {
  from: number;
  to: number;
}

interface SearchState {
  query: string;
  matches: Match[];
  active: number;
}

const MAX_MATCHES = 5000;
const EMPTY: SearchState = { query: "", matches: [], active: -1 };

const setSearch = StateEffect.define<SearchState>();

const matchMark = Decoration.mark({ class: "cm-searchMatch" });
const activeMark = Decoration.mark({ class: "cm-searchMatch cm-searchMatch-selected" });

const searchField = StateField.define<SearchState>({
  create: () => EMPTY,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setSearch)) return effect.value;
    return value;
  },
  provide: (field) =>
    EditorView.decorations.from(field, ({ matches, active }) =>
      Decoration.set(
        matches.map((m, i) => (i === active ? activeMark : matchMark).range(m.from, m.to)),
      ),
    ),
});

export const readerSearch = searchField;

function findMatches(state: EditorState, query: string): Match[] {
  if (!query) return [];
  const matches: Match[] = [];
  const cursor = new SearchCursor(state.doc, query.toLowerCase(), 0, state.doc.length, (s) =>
    s.toLowerCase(),
  );
  for (let it = cursor.next(); !it.done && matches.length < MAX_MATCHES; it = cursor.next()) {
    matches.push({ from: it.value.from, to: it.value.to });
  }
  return matches;
}

function show(view: EditorView, next: SearchState) {
  const match = next.matches[next.active];
  view.dispatch({
    effects: [
      setSearch.of(next),
      ...(match ? [EditorView.scrollIntoView(match.from, { y: "center" })] : []),
    ],
  });
}

/** Search for `query`, activating the first match at or after `fromPos`. */
export function runSearch(view: EditorView, query: string, fromPos: number) {
  const matches = findMatches(view.state, query);
  let active = matches.findIndex((m) => m.from >= fromPos);
  if (active === -1) active = matches.length ? 0 : -1;
  show(view, { query, matches, active });
}

export function stepSearch(view: EditorView, direction: 1 | -1) {
  const current = view.state.field(searchField);
  if (!current.matches.length) return;
  const count = current.matches.length;
  show(view, { ...current, active: (current.active + direction + count) % count });
}

export function clearSearch(view: EditorView) {
  view.dispatch({ effects: setSearch.of(EMPTY) });
}

/** Position of the active match, where a refined query should resume. */
export function activeMatchFrom(view: EditorView): number | null {
  const { matches, active } = view.state.field(searchField);
  return matches[active]?.from ?? null;
}

export function searchStatus(view: EditorView): { query: string; index: number; total: number } {
  const { query, matches, active } = view.state.field(searchField);
  return { query, index: active, total: matches.length };
}
