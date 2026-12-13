# Frontmatter panel: arrays, multiline text and nested objects

## Problem

The frontmatter panel showed every property as a one-line text input. Arrays and nested
objects became YAML text in that input, and multiline strings (`|` / `>` blocks) became one
run of text. A one-line input removes line breaks from its value, so an edit to such a row
could write damaged YAML to disk. A new property could only ever be one-line text.

## Rule: an edit changes only what the user edited

Editing one property rewrites the whole frontmatter block, so every other property MUST save
back the same data it was read with. Each property gets the first kind that holds its value
exactly (`entryFor` in `apps/desktop/src/lib/yaml-entries.ts`, the one place that decides it):

| Kind        | Holds                                                               | Control                                | Saved as                                         |
| ----------- | ------------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------ |
| `text`      | null, or a string/number/boolean that saves back unchanged as text  | one-line input                         | coerced: `true`, `42`; empty → `null`            |
| `multiline` | any other string: line breaks, or text that would coerce (`"007"`)  | textarea that grows with wrapped lines | the string verbatim (a `\|` block if multi-line) |
| `list`      | an array whose items are all `text` values                          | editable chips + "add item" input      | YAML list, each item coerced like `text`         |
| `yaml`      | anything else: objects, lists of objects, lists with `null`/`"007"` | textarea with the value's YAML         | the parsed structure                             |

So `tags: ["007", "1.10"]` opens as an Object row showing that YAML, not as chips that would
save `[7, 1.1]`; `a: "true"` opens as Multiline text, not as text that would save `true`.

## Type selector

A type button in the left gutter, outside the row, shows the row's kind as an icon (Hugeicons, 13px).
It is hidden at rest and appears while the row is hovered or being edited (or the button has
keyboard focus), so a resting panel shows only keys and values, aligned with the note text. The registry
is `FRONTMATTER_KINDS` in `components/editor-area/frontmatter-type-menu.ts`, typed as a
`Record` over every kind, so a new kind does not compile until it has a label and icon.

Click it (or Enter/Space, which opens the menu under the button) for a native menu of the four
kinds with the current kind checked. A kind is enabled only when `convertEntry` can convert
without changing the saved data:

- An empty value can become any kind. This is how a new property becomes a list or an object.
- Any valid value can become Object (its YAML).
- A text value can become a one-item list; a one-item list can become text.
- A text string can become multiline; a multiline string without line breaks can become text
  if it saves back unchanged.
- Object becomes another kind only if that kind holds its parsed value.

After a change, focus moves to the new value control. The button keeps focus in the key input
on click, so a new row whose key is still empty is not removed when the menu opens.

## Look

The panel stays quiet: every control uses the UI font (no monospace, Object rows included) at
13px. Textareas use a 1.45 line height, pulled up 2px so their first line sits on the key's
baseline. List items are small chips sized to their text, with a faint × that brightens on
hover. With items present, the "add item" input takes no width until the row is being edited,
so a resting list never leaves an empty line; a click on the list's empty space focuses it.
An invalid Object row shows its message in muted text, not a red outline.

## Editing

- Enter on the last property's one-line value adds a property. In a textarea, Enter adds a line.
- Backspace in an empty property (empty key and value) removes it, in any control.
- Lists: Enter in "add item" appends the item; text left in "add item" is added when it loses
  focus; Backspace in the empty "add item" removes the last item (not on key repeat); an
  emptied chip is removed when it loses focus, and Backspace in it moves focus back one chip;
  × on a chip removes that item.
- A `|` block's final line break is kept on save but not shown as an empty last line.
- An Object textarea whose YAML does not parse shows "Not valid YAML yet. The file keeps the
  last valid value." (linked with `aria-errormessage`). The row saves its last valid YAML
  (`lastValid`); every other row keeps saving normally.

## Not changed

- Editing any property rewrites the whole block: comments and quoting style are not kept.
- A `|+` block that is the last property loses its extra final line breaks (the serializer
  trims the end of the block).
- An unparseable frontmatter block still opens as one row with an empty key.
- A new property set to Object saves as `key: null` until its YAML has content.
