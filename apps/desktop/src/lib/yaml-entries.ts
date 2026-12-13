import { parse, stringify } from "yaml";

// `id` is the stable React list key, generated on creation and never serialized.
// `kind` picks the control the panel renders and how the value is written back:
//   - text: one-line scalar, coerced to bool/number/null on save
//   - multiline: a string saved verbatim (line breaks, or text that would coerce)
//   - list: an array of text scalars, each item coerced like a text value
//   - yaml: any other value, edited as YAML source. `lastValid` is the latest
//     source that parsed; it is what gets saved while `value` does not parse.
export type YamlEntry =
  | { id: string; key: string; kind: "text" | "multiline"; value: string }
  | { id: string; key: string; kind: "list"; items: string[] }
  | { id: string; key: string; kind: "yaml"; value: string; lastValid: string };

export type YamlEntryKind = YamlEntry["kind"];

let nextEntryId = 0;
export function makeEntryId(): string {
  return `fm-${nextEntryId++}`;
}

export function isEmptyEntry(entry: YamlEntry): boolean {
  return entry.key === "" && isEmptyValue(entry);
}

function isEmptyValue(entry: YamlEntry): boolean {
  return entry.kind === "list" ? entry.items.length === 0 : entry.value === "";
}

export function isValidYaml(source: string): boolean {
  try {
    parse(source);
    return true;
  } catch {
    return false;
  }
}

function coerceScalar(value: string): unknown {
  if (value === "") return null;
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null") return null;
  const num = Number(value);
  if (!Number.isNaN(num) && value.trim() !== "") return num;
  return value;
}

// A value a one-line input can show and save back unchanged.
function isTextScalar(value: unknown): value is string | number | boolean {
  if (typeof value === "string") return !value.includes("\n") && coerceScalar(value) === value;
  if (typeof value === "number" || typeof value === "boolean") {
    return coerceScalar(String(value)) === value;
  }
  return false;
}

// The entry of `kind` that saves exactly `value`, or null if `kind` cannot hold it.
function entryFor(id: string, key: string, value: unknown, kind: YamlEntryKind): YamlEntry | null {
  switch (kind) {
    case "text":
      if (value === null || value === undefined) return { id, key, kind, value: "" };
      return isTextScalar(value) ? { id, key, kind, value: String(value) } : null;
    case "multiline":
      return typeof value === "string" ? { id, key, kind, value } : null;
    case "list":
      return Array.isArray(value) && value.every(isTextScalar)
        ? { id, key, kind, items: value.map(String) }
        : null;
    case "yaml": {
      const source = stringify(value).trim();
      return { id, key, kind, value: source, lastValid: source };
    }
  }
}

const PARSE_ORDER: YamlEntryKind[] = ["text", "multiline", "list", "yaml"];

export function parseYamlEntries(yamlString: string): YamlEntry[] {
  if (!yamlString.trim()) return [];

  let parsed: unknown;
  try {
    parsed = parse(yamlString);
  } catch {
    return [{ id: makeEntryId(), key: "", kind: "text", value: yamlString }];
  }

  if (
    parsed === null ||
    parsed === undefined ||
    typeof parsed !== "object" ||
    Array.isArray(parsed)
  ) {
    return [];
  }

  return Object.entries(parsed as Record<string, unknown>).map(([key, value]) => {
    const id = makeEntryId();
    for (const kind of PARSE_ORDER) {
      const entry = entryFor(id, key, value, kind);
      if (entry) return entry;
    }
    throw new Error(`No frontmatter kind holds the value of "${key}"`);
  });
}

function savedValue(entry: YamlEntry): unknown {
  switch (entry.kind) {
    case "text":
      return coerceScalar(entry.value);
    case "multiline":
      return entry.value;
    case "list":
      return entry.items.map(coerceScalar);
    case "yaml":
      return parse(isValidYaml(entry.value) ? entry.value : entry.lastValid);
  }
}

export function setEntryValue(entry: YamlEntry, value: string): YamlEntry {
  if (entry.kind === "list") throw new Error("List entries are edited through their items");
  if (entry.kind === "yaml") {
    return { ...entry, value, lastValid: isValidYaml(value) ? value : entry.lastValid };
  }
  return { ...entry, value };
}

// The entry converted to `kind`, or null when that would change what is saved
// (other than wrapping a single value in a list, or unwrapping a one-item list).
export function convertEntry(entry: YamlEntry, kind: YamlEntryKind): YamlEntry | null {
  if (entry.kind === kind) return entry;
  const { id, key } = entry;
  if (isEmptyValue(entry)) {
    if (kind === "list") return { id, key, kind, items: [] };
    if (kind === "yaml") return { id, key, kind, value: "", lastValid: "" };
    return { id, key, kind, value: "" };
  }
  if (entry.kind === "yaml" && !isValidYaml(entry.value)) return null;

  const value = savedValue(entry);
  if (kind === "list" && isTextScalar(value)) return entryFor(id, key, [value], kind);
  if (kind === "text" && Array.isArray(value) && value.length === 1) {
    return entryFor(id, key, value[0], kind);
  }
  return entryFor(id, key, value, kind);
}

export function serializeYamlEntries(entries: YamlEntry[]): string {
  const filtered = entries.filter((e) => e.key.trim() !== "");
  if (filtered.length === 0) return "";

  const obj: Record<string, unknown> = {};
  for (const entry of filtered) obj[entry.key] = savedValue(entry);
  return stringify(obj, { lineWidth: 0 }).trim();
}
