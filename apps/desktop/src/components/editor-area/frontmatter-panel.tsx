import {
  useCallback,
  useId,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import { useFrontmatterEntries } from "./use-frontmatter-entries";
import { FRONTMATTER_KINDS, showFrontmatterTypeMenu } from "./frontmatter-type-menu";
import { isEmptyEntry, isValidYaml, type YamlEntry, type YamlEntryKind } from "@/lib/yaml-entries";

const VALUE_BASE =
  "min-w-0 flex-1 bg-transparent text-[13px] text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]";
const VALUE_CLASS = `${VALUE_BASE} leading-[1.15] placeholder:opacity-70`;

function RemoveIcon({ size = 10 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 10 10" fill="none">
      <path d="M2 2l6 6M8 2l-6 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

interface FrontmatterPanelProps {
  filePath: string;
}

// Stable module-scope ref callback. A stable ref runs only on mount/unmount
// (never per-render), so this focuses the key input exactly once when a
// placeholder row mounts — matching the previous `autoFocus` behavior without
// the disruptive attribute.
function focusOnMount(el: HTMLInputElement | null) {
  el?.focus();
}

// Grow a textarea to fit its wrapped content. Runs on mount (stable ref) and on
// each change; a value replaced from disk remounts the row with a new id.
function fitHeight(el: HTMLTextAreaElement | null) {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${el.scrollHeight}px`;
}

interface ListValueProps {
  name: string;
  items: string[];
  onChange: (items: string[]) => void;
  onBlur: (e: FocusEvent<HTMLElement>) => void;
}

function ListValue({ name, items, onChange, onBlur }: ListValueProps) {
  const [draft, setDraft] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);
  const draftRef = useRef<HTMLInputElement>(null);

  const handleDraftKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && draft.trim() !== "") {
      e.preventDefault();
      onChange([...items, draft.trim()]);
      setDraft("");
      return;
    }
    if (e.key === "Backspace" && draft === "" && items.length > 0 && !e.repeat) {
      e.preventDefault();
      onChange(items.slice(0, -1));
    }
  };

  const handleDraftBlur = (e: FocusEvent<HTMLInputElement>) => {
    if (draft.trim() !== "") {
      onChange([...items, draft.trim()]);
      setDraft("");
    }
    onBlur(e);
  };

  // An emptied chip is removed when it loses focus. Backspace in it moves focus
  // back one input, which is what removes it.
  const handleChipKeyDown = (e: KeyboardEvent<HTMLInputElement>, i: number) => {
    if (e.key !== "Backspace" || items[i] !== "" || e.repeat) return;
    e.preventDefault();
    const inputs = containerRef.current?.querySelectorAll("input");
    inputs?.[i === 0 ? items.length : i - 1]?.focus();
  };

  const handleChipBlur = (e: FocusEvent<HTMLInputElement>, i: number) => {
    if (items[i] === "") onChange(items.filter((_, j) => j !== i));
    onBlur(e);
  };

  return (
    <div
      ref={containerRef}
      onMouseDown={(e) => {
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        draftRef.current?.focus();
      }}
      className="flex min-w-0 flex-1 cursor-text flex-wrap items-center gap-1.5"
    >
      {items.map((item, i) => (
        <span
          key={i}
          className="group/chip inline-flex items-center gap-0.5 rounded-[5px] bg-[var(--surface-subtle)] py-px pl-1.5 pr-0.5"
        >
          {/* The hidden copy of the text sizes the input to its content. */}
          <span className="relative inline-block text-[13px] leading-[1.15]">
            <span aria-hidden className="invisible whitespace-pre">
              {item || " "}
            </span>
            <input
              type="text"
              aria-label={`${name} item ${i + 1}`}
              value={item}
              onChange={(e) => onChange(items.map((it, j) => (j === i ? e.target.value : it)))}
              onKeyDown={(e) => handleChipKeyDown(e, i)}
              onBlur={(e) => handleChipBlur(e, i)}
              spellCheck={false}
              className="absolute inset-0 w-full bg-transparent text-[var(--text-primary)] outline-none"
            />
          </span>
          <button
            type="button"
            onClick={() => onChange(items.filter((_, j) => j !== i))}
            aria-label={`Remove ${name} item ${i + 1}`}
            className="flex h-3.5 w-3.5 items-center justify-center rounded text-[var(--text-icon-muted)] opacity-50 transition-opacity hover:text-[var(--text-primary)] hover:opacity-100 group-hover/chip:opacity-100"
            tabIndex={-1}
          >
            <RemoveIcon size={8} />
          </button>
        </span>
      ))}
      <input
        ref={draftRef}
        data-field="value"
        type="text"
        aria-label={`Add ${name} item`}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={handleDraftKeyDown}
        onBlur={handleDraftBlur}
        placeholder="add item"
        spellCheck={false}
        // With items, the input takes no space until the row is being edited, so it
        // never wraps onto an empty line of its own.
        className={`${VALUE_BASE} leading-[1.15] placeholder:opacity-70 ${
          items.length > 0 && draft === ""
            ? "w-0 flex-none group-focus-within:w-auto group-focus-within:min-w-[5rem] group-focus-within:flex-1"
            : "min-w-[5rem]"
        }`}
      />
    </div>
  );
}

interface FrontmatterRowProps {
  entry: YamlEntry;
  index: number;
  onUpdate: (index: number, field: "key" | "value", value: string) => void;
  onUpdateItems: (index: number, items: string[]) => void;
  onChangeKind: (index: number, kind: YamlEntryKind) => void;
  onRemove: (index: number) => void;
  onBlur: (index: number) => void;
  onKeyDown: (e: KeyboardEvent<HTMLElement>, index: number, field: "key" | "value") => void;
}

function FrontmatterRow({
  entry,
  index,
  onUpdate,
  onUpdateItems,
  onChangeKind,
  onRemove,
  onBlur,
  onKeyDown,
}: FrontmatterRowProps) {
  const rowRef = useRef<HTMLDivElement>(null);
  const errorId = useId();

  // Focus the key input only for placeholder rows — i.e. a seeded empty row on
  // fresh panel mount, or a new row appended via Add Property. The stable
  // `focusOnMount` ref runs only on input mount; committed rows pass no focusing
  // ref and never steal focus on re-renders.
  const isPlaceholder = isEmptyEntry(entry);
  const kindInfo = FRONTMATTER_KINDS[entry.kind];
  const name = entry.key || "New property";
  const isInvalid = entry.kind === "yaml" && !isValidYaml(entry.value);

  // Blurs that move focus to another field in the same row (Tab from key to
  // value) should not trigger blur-cleanup. Filter those out via relatedTarget.
  const handleBlur = useCallback(
    (e: FocusEvent<HTMLElement>) => {
      const next = e.relatedTarget as Node | null;
      if (next && rowRef.current?.contains(next)) return;
      onBlur(index);
    },
    [index, onBlur],
  );

  const openTypeMenu = (e: MouseEvent<HTMLButtonElement>) => {
    // `detail` is 0 for a click made with Enter/Space: open under the button,
    // not at the pointer.
    const rect = e.currentTarget.getBoundingClientRect();
    const at = e.detail === 0 ? { x: rect.left, y: rect.bottom } : undefined;
    void showFrontmatterTypeMenu(
      entry,
      (kind) => {
        onChangeKind(index, kind);
        requestAnimationFrame(() =>
          rowRef.current?.querySelector<HTMLElement>('[data-field="value"]')?.focus(),
        );
      },
      at,
    );
  };

  // A `|` block keeps its final line break; hide it so the box has no empty last line.
  const endsWithNewline = entry.kind === "multiline" && entry.value.endsWith("\n");

  return (
    <div
      ref={rowRef}
      className="group relative -mx-3 flex items-start gap-4 rounded-lg px-3 py-1.5 focus-within:bg-[var(--surface-subtle)]"
    >
      <button
        type="button"
        aria-label={`${name} type: ${kindInfo.label}`}
        aria-haspopup="menu"
        title={kindInfo.label}
        // WebKit does not focus a clicked button, so the key input's blur would
        // see no relatedTarget and reap a row whose key is still empty.
        onMouseDown={(e) => e.preventDefault()}
        onClick={openTypeMenu}
        className="absolute right-full top-[5px] mr-1 flex h-[17px] w-[17px] items-center justify-center rounded text-[var(--text-icon-muted)] opacity-0 transition-opacity hover:text-[var(--text-primary)] focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
      >
        <HugeiconsIcon icon={kindInfo.icon} size={13} strokeWidth={1.6} color="currentColor" />
      </button>
      <input
        data-field="key"
        type="text"
        aria-label="Property name"
        value={entry.key}
        onChange={(e) => onUpdate(index, "key", e.target.value)}
        onKeyDown={(e) => onKeyDown(e, index, "key")}
        onBlur={handleBlur}
        ref={isPlaceholder ? focusOnMount : undefined}
        placeholder="key"
        spellCheck={false}
        className="w-[clamp(5rem,25%,9rem)] shrink-0 bg-transparent text-[13px] leading-[1.15] text-[var(--text-muted)] outline-none placeholder:text-[var(--text-muted)] placeholder:opacity-70"
      />

      {entry.kind === "text" && (
        <input
          data-field="value"
          type="text"
          aria-label={`${name} value`}
          value={entry.value}
          onChange={(e) => onUpdate(index, "value", e.target.value)}
          onKeyDown={(e) => onKeyDown(e, index, "value")}
          onBlur={handleBlur}
          placeholder="value"
          spellCheck={false}
          className={VALUE_CLASS}
        />
      )}

      {(entry.kind === "multiline" || entry.kind === "yaml") && (
        <div className="min-w-0 flex-1">
          <textarea
            data-field="value"
            aria-label={`${name} value`}
            aria-invalid={isInvalid}
            aria-errormessage={isInvalid ? errorId : undefined}
            value={endsWithNewline ? entry.value.slice(0, -1) : entry.value}
            rows={1}
            ref={fitHeight}
            onChange={(e) => {
              fitHeight(e.target);
              const text = e.target.value;
              onUpdate(index, "value", endsWithNewline && text !== "" ? `${text}\n` : text);
            }}
            onKeyDown={(e) => onKeyDown(e, index, "value")}
            onBlur={handleBlur}
            spellCheck={false}
            // The taller line box is pulled up 2px so its first line sits on the key's baseline.
            className={`${VALUE_BASE} -my-0.5 block w-full resize-none overflow-hidden leading-[1.45] placeholder:opacity-70`}
          />
          {isInvalid && (
            <p id={errorId} className="mt-1 text-[12px] leading-[1.3] text-[var(--text-muted)]">
              Not valid YAML yet. The file keeps the last valid value.
            </p>
          )}
        </div>
      )}

      {entry.kind === "list" && (
        <ListValue
          name={name}
          items={entry.items}
          onChange={(items) => onUpdateItems(index, items)}
          onBlur={handleBlur}
        />
      )}

      <button
        type="button"
        onClick={() => onRemove(index)}
        aria-label={`Remove ${name}`}
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--text-icon-muted)] opacity-0 transition-opacity hover:text-[var(--text-primary)] group-hover:opacity-100"
        tabIndex={-1}
      >
        <RemoveIcon />
      </button>
    </div>
  );
}

export function FrontmatterPanel({ filePath }: FrontmatterPanelProps) {
  const {
    entries,
    updateEntry,
    updateItems,
    changeKind,
    removeEntry,
    addEntry,
    blurEntry,
    hasFrontmatter,
  } = useFrontmatterEntries(filePath);
  const containerRef = useRef<HTMLDivElement>(null);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLElement>, index: number, field: "key" | "value") => {
      const entry = entries[index];
      if (!entry) return;
      if (
        e.key === "Enter" &&
        field === "value" &&
        entry.kind === "text" &&
        index === entries.length - 1
      ) {
        e.preventDefault();
        addEntry();
        // focusOnMount on the newly-mounted empty row handles focus — no RAF needed.
        return;
      }
      if (e.key === "Backspace" && isEmptyEntry(entry)) {
        e.preventDefault();
        removeEntry(index);
      }
    },
    [entries, addEntry, removeEntry],
  );

  if (!hasFrontmatter) return null;

  return (
    <div ref={containerRef} data-frontmatter className="space-y-2 pb-6">
      <div className="flex flex-col gap-1.5">
        {entries.map((entry, index) => (
          <FrontmatterRow
            key={entry.id}
            entry={entry}
            index={index}
            onUpdate={updateEntry}
            onUpdateItems={updateItems}
            onChangeKind={changeKind}
            onRemove={removeEntry}
            onBlur={blurEntry}
            onKeyDown={handleKeyDown}
          />
        ))}
      </div>

      <div className="flex items-center gap-4 pt-1">
        <button
          type="button"
          onClick={addEntry}
          className="flex items-center gap-1 text-[13px] leading-[1.15] text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
            <path d="M6 2v8M2 6h8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          Add property
        </button>
      </div>
    </div>
  );
}
