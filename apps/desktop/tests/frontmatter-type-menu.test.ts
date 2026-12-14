import { describe, expect, test, vi } from "vite-plus/test";

// The Tauri menu modules pull in `@tauri-apps/api/core` at import time.
vi.mock("@tauri-apps/api/menu/menu", () => ({ Menu: { new: vi.fn() } }));
vi.mock("@tauri-apps/api/menu/checkMenuItem", () => ({ CheckMenuItem: { new: vi.fn() } }));

import { buildFrontmatterTypeMenuSpec } from "../src/components/editor-area/frontmatter-type-menu";
import type { YamlEntry, YamlEntryKind } from "../src/lib/yaml-entries";

const summary = (spec: ReturnType<typeof buildFrontmatterTypeMenuSpec>) =>
  spec.map(({ id, text, checked, enabled }) => ({ id, text, checked, enabled }));

describe("buildFrontmatterTypeMenuSpec", () => {
  test("an empty new property can take every type", () => {
    const entry: YamlEntry = { id: "t", key: "", kind: "text", value: "" };
    expect(summary(buildFrontmatterTypeMenuSpec(entry, () => {}))).toEqual([
      { id: "text", text: "Text", checked: true, enabled: true },
      { id: "multiline", text: "Multiline text", checked: false, enabled: true },
      { id: "list", text: "List", checked: false, enabled: true },
      { id: "yaml", text: "Object", checked: false, enabled: true },
    ]);
  });

  test("types that would lose data are disabled", () => {
    const entry: YamlEntry = { id: "t", key: "tags", kind: "list", items: ["a", "b"] };
    expect(summary(buildFrontmatterTypeMenuSpec(entry, () => {}))).toEqual([
      { id: "text", text: "Text", checked: false, enabled: false },
      { id: "multiline", text: "Multiline text", checked: false, enabled: false },
      { id: "list", text: "List", checked: true, enabled: true },
      { id: "yaml", text: "Object", checked: false, enabled: true },
    ]);
  });

  test("selecting an item reports its type", () => {
    const selected: YamlEntryKind[] = [];
    const entry: YamlEntry = { id: "t", key: "a", kind: "text", value: "x" };
    const spec = buildFrontmatterTypeMenuSpec(entry, (kind) => selected.push(kind));
    spec.find((item) => item.id === "yaml")!.action();
    expect(selected).toEqual(["yaml"]);
  });
});
