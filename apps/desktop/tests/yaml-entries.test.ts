import { describe, expect, test } from "vite-plus/test";
import { parse } from "yaml";
import {
  convertEntry,
  isEmptyEntry,
  isValidYaml,
  parseYamlEntries,
  serializeYamlEntries,
  setEntryValue,
  type YamlEntry,
} from "../src/lib/yaml-entries";

// `id` is a non-deterministic React-key field (a module-level counter) that is
// never serialized. Compare parsed output without it.
const strip = ({ id: _id, ...rest }: YamlEntry) => rest;
const byValue = (entries: YamlEntry[]) => entries.map(strip);

const text = (key: string, value: string): YamlEntry => ({ id: "t", key, kind: "text", value });
const multiline = (key: string, value: string): YamlEntry => ({
  id: "t",
  key,
  kind: "multiline",
  value,
});
const list = (key: string, items: string[]): YamlEntry => ({ id: "t", key, kind: "list", items });
const yaml = (key: string, value: string, lastValid = value): YamlEntry => ({
  id: "t",
  key,
  kind: "yaml",
  value,
  lastValid,
});

// Saving after parsing must give back the same data: an edit to one property
// must not change the others.
const roundTrip = (source: string) => parse(serializeYamlEntries(parseYamlEntries(source)));

describe("parseYamlEntries", () => {
  test("parses plain scalars as text", () => {
    expect(byValue(parseYamlEntries("title: Hello\ndraft: false\nweight: 42\npi: 3.14"))).toEqual([
      { key: "title", kind: "text", value: "Hello" },
      { key: "draft", kind: "text", value: "false" },
      { key: "weight", kind: "text", value: "42" },
      { key: "pi", kind: "text", value: "3.14" },
    ]);
  });

  test("parses null as an empty text value", () => {
    expect(byValue(parseYamlEntries("empty: null\nalso_empty:"))).toEqual([
      { key: "empty", kind: "text", value: "" },
      { key: "also_empty", kind: "text", value: "" },
    ]);
  });

  test("parses strings that a text value would coerce as multiline", () => {
    expect(byValue(parseYamlEntries('a: "true"\nb: "007"\nc: ""\nd: "null"'))).toEqual([
      { key: "a", kind: "multiline", value: "true" },
      { key: "b", kind: "multiline", value: "007" },
      { key: "c", kind: "multiline", value: "" },
      { key: "d", kind: "multiline", value: "null" },
    ]);
  });

  test("parses block strings as multiline, keeping the final line break", () => {
    expect(byValue(parseYamlEntries("summary: |\n  Line one\n  Line two"))).toEqual([
      { key: "summary", kind: "multiline", value: "Line one\nLine two\n" },
    ]);
  });

  test("parses folded strings without line breaks as text", () => {
    expect(byValue(parseYamlEntries("summary: >-\n  Line one\n  Line two"))).toEqual([
      { key: "summary", kind: "text", value: "Line one Line two" },
    ]);
  });

  test("parses block and flow lists of plain scalars as lists", () => {
    expect(byValue(parseYamlEntries("tags:\n  - markdown\n  - 2\nflags: [a, true]"))).toEqual([
      { key: "tags", kind: "list", items: ["markdown", "2"] },
      { key: "flags", kind: "list", items: ["a", "true"] },
    ]);
  });

  test("parses an empty list as a list", () => {
    expect(byValue(parseYamlEntries("tags: []"))).toEqual([
      { key: "tags", kind: "list", items: [] },
    ]);
  });

  test("parses lists whose items a chip would change as yaml", () => {
    for (const source of ['tags: ["007", "1.10"]', "tags: [a, null]", 'tags: [a, ""]']) {
      expect(parseYamlEntries(source)[0]!.kind).toBe("yaml");
    }
  });

  test("parses nested objects and lists of objects as yaml", () => {
    expect(byValue(parseYamlEntries("nested:\n  key: value\n  other: 123"))).toEqual([
      {
        key: "nested",
        kind: "yaml",
        value: "key: value\nother: 123",
        lastValid: "key: value\nother: 123",
      },
    ]);
    expect(byValue(parseYamlEntries("links:\n  - name: a\n    url: b"))).toEqual([
      {
        key: "links",
        kind: "yaml",
        value: "- name: a\n  url: b",
        lastValid: "- name: a\n  url: b",
      },
    ]);
  });

  test("returns no entries for empty or non-object YAML", () => {
    expect(parseYamlEntries("")).toEqual([]);
    expect(parseYamlEntries("   ")).toEqual([]);
    expect(parseYamlEntries("just a string")).toEqual([]);
  });

  test("returns the raw source as one row for unparseable YAML", () => {
    expect(byValue(parseYamlEntries("a: [1"))).toEqual([{ key: "", kind: "text", value: "a: [1" }]);
  });
});

describe("serializeYamlEntries", () => {
  test("coerces text values", () => {
    const out = serializeYamlEntries([
      text("title", "Hello"),
      text("draft", "false"),
      text("num", "42"),
      text("empty", ""),
    ]);
    expect(parse(out)).toEqual({ title: "Hello", draft: false, num: 42, empty: null });
  });

  test("skips entries with empty keys", () => {
    expect(serializeYamlEntries([text("", "orphan"), text("valid", "kept")])).toBe("valid: kept");
    expect(serializeYamlEntries([])).toBe("");
    expect(serializeYamlEntries([text("", "x")])).toBe("");
  });

  test("saves multiline values verbatim as a block scalar", () => {
    const out = serializeYamlEntries([multiline("summary", "Line one\nLine two\n")]);
    expect(out).toContain("summary: |");
    expect(parse(out)).toEqual({ summary: "Line one\nLine two\n" });
  });

  test("saves lists with each item coerced", () => {
    expect(parse(serializeYamlEntries([list("tags", ["a", "2", "true"])]))).toEqual({
      tags: ["a", 2, true],
    });
  });

  test("saves yaml values as structure", () => {
    expect(parse(serializeYamlEntries([yaml("author", "name: Jane\nurl: x")]))).toEqual({
      author: { name: "Jane", url: "x" },
    });
  });

  test("saves the last valid source of an invalid yaml value", () => {
    const out = serializeYamlEntries([
      yaml("author", "name: [", "name: Jane"),
      text("title", "Edited"),
    ]);
    expect(parse(out)).toEqual({ author: { name: "Jane" }, title: "Edited" });
  });
});

describe("round-trip", () => {
  test.each([
    ["scalars", "title: Test\nauthor: Jane\ndraft: false\nweight: 42"],
    ["null", "empty:\nalso: null"],
    ["quoted look-alikes", 'a: "true"\nb: "007"\nc: "1e3"\nd: "null"\ne: " 5"\nf: ""'],
    ["quoted look-alikes in a list", 'tags: ["007", "true", "1.10"]'],
    ["null and empty items in a list", 'tags: [a, null, ~, ""]'],
    ["plain lists", "tags:\n  - writing\n  - 2"],
    ["empty collections", "tags: []\nmeta: {}"],
    ["literal block", "summary: |\n  Line one\n  Line two"],
    ["kept final line breaks", "summary: |+\n  a\n  b\n\nnext: x"],
    ["folded block", "summary: >\n  Line one\n  Line two"],
    ["nested objects", "author:\n  name: Jane\n  url: https://example.com"],
    ["lists of objects", "links:\n  - name: a\n    url: b"],
    ["dates", "date: 2024-01-01\nupdated: 2024-01-01T10:00:00Z"],
  ])("%s", (_, source) => {
    expect(roundTrip(source)).toEqual(parse(source));
  });
});

describe("setEntryValue", () => {
  test("sets text and multiline values", () => {
    expect(strip(setEntryValue(text("a", "x"), "y"))).toEqual({
      key: "a",
      kind: "text",
      value: "y",
    });
  });

  test("moves lastValid only when the yaml parses", () => {
    const valid = setEntryValue(yaml("a", "b: 1"), "b: 2");
    expect(strip(valid)).toEqual({ key: "a", kind: "yaml", value: "b: 2", lastValid: "b: 2" });
    const invalid = setEntryValue(valid, "b: [");
    expect(strip(invalid)).toEqual({ key: "a", kind: "yaml", value: "b: [", lastValid: "b: 2" });
  });

  test("refuses list entries", () => {
    expect(() => setEntryValue(list("a", []), "x")).toThrow();
  });
});

describe("convertEntry", () => {
  test("returns the same entry for the same kind", () => {
    const e = text("title", "Hello");
    expect(convertEntry(e, "text")).toBe(e);
  });

  test("an empty value can become any kind", () => {
    expect(strip(convertEntry(text("", ""), "list")!)).toEqual({
      key: "",
      kind: "list",
      items: [],
    });
    expect(strip(convertEntry(text("", ""), "multiline")!)).toEqual({
      key: "",
      kind: "multiline",
      value: "",
    });
    expect(strip(convertEntry(list("a", []), "yaml")!)).toEqual({
      key: "a",
      kind: "yaml",
      value: "",
      lastValid: "",
    });
  });

  test("a text value becomes a one-item list, and back", () => {
    const asList = convertEntry(text("tags", "draft"), "list")!;
    expect(strip(asList)).toEqual({ key: "tags", kind: "list", items: ["draft"] });
    expect(strip(convertEntry(asList, "text")!)).toEqual({
      key: "tags",
      kind: "text",
      value: "draft",
    });
  });

  test("a list of several items cannot become text", () => {
    expect(convertEntry(list("tags", ["a", "b"]), "text")).toBeNull();
  });

  test("a text string becomes multiline, but a number does not", () => {
    expect(strip(convertEntry(text("a", "hello"), "multiline")!)).toEqual({
      key: "a",
      kind: "multiline",
      value: "hello",
    });
    expect(convertEntry(text("a", "42"), "multiline")).toBeNull();
  });

  test("multiline text with line breaks cannot become text or a list", () => {
    expect(convertEntry(multiline("a", "x\ny"), "text")).toBeNull();
    expect(convertEntry(multiline("a", "x\ny"), "list")).toBeNull();
  });

  test("any valid value becomes yaml that saves the same data", () => {
    for (const e of [text("a", "42"), multiline("a", "x\ny\n"), list("a", ["2", "true", "b"])]) {
      const converted = convertEntry(e, "yaml")!;
      expect(converted.kind).toBe("yaml");
      expect(parse(serializeYamlEntries([converted]))).toEqual(parse(serializeYamlEntries([e])));
    }
  });

  test("yaml becomes another kind only when that kind holds its value", () => {
    expect(strip(convertEntry(yaml("tags", "- a\n- 2"), "list")!)).toEqual({
      key: "tags",
      kind: "list",
      items: ["a", "2"],
    });
    expect(convertEntry(yaml("author", "name: Jane\nurl: x"), "text")).toBeNull();
    expect(convertEntry(yaml("author", "name: Jane\nurl: x"), "list")).toBeNull();
  });

  test("invalid yaml cannot change kind", () => {
    expect(convertEntry(yaml("a", "b: [", "b: 1"), "text")).toBeNull();
  });
});

describe("isValidYaml", () => {
  test("accepts YAML and rejects broken or multi-document source", () => {
    expect(isValidYaml("a: 1\nb: [x]")).toBe(true);
    expect(isValidYaml("")).toBe(true);
    expect(isValidYaml("a: [")).toBe(false);
    expect(isValidYaml("a: 1\n---\nb: 2")).toBe(false);
  });
});

describe("isEmptyEntry", () => {
  test("needs both an empty key and an empty value", () => {
    expect(isEmptyEntry(text("", ""))).toBe(true);
    expect(isEmptyEntry(list("", []))).toBe(true);
    expect(isEmptyEntry(text("a", ""))).toBe(false);
    expect(isEmptyEntry(list("", ["x"]))).toBe(false);
  });
});
