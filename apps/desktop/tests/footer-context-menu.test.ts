import { describe, expect, test, vi } from "vite-plus/test";

// The Tauri menu modules pull in `@tauri-apps/api/core` at import time, so we
// stub them up front. The pure helper under test (`buildFooterMenuItemsSpec`)
// never touches these stubs.
vi.mock("@tauri-apps/api/menu/menu", () => ({ Menu: { new: vi.fn() } }));
vi.mock("@tauri-apps/api/menu/checkMenuItem", () => ({ CheckMenuItem: { new: vi.fn() } }));
vi.mock("@tauri-apps/api/menu/predefinedMenuItem", () => ({
  PredefinedMenuItem: { new: vi.fn() },
}));

import {
  buildFooterMenuItemsSpec,
  FOOTER_METRICS,
  type FooterContextMenuState,
  type FooterMenuEntry,
  type FooterMenuSettingKey,
} from "../src/components/editor-area/footer-context-menu";

function makeState(
  values: Record<FooterMenuSettingKey, boolean>,
): FooterContextMenuState & { toggles: Array<[FooterMenuSettingKey, boolean]> } {
  const toggles: Array<[FooterMenuSettingKey, boolean]> = [];
  return {
    toggles,
    values,
    onToggle: (key, value) => toggles.push([key, value]),
  };
}

function checkItems(spec: FooterMenuEntry[]) {
  return spec.flatMap((entry) => (entry.kind === "check" ? [entry] : []));
}

const VALUES = {
  "editor.read-only": false,
  "statusbar.show-words": true,
  "statusbar.show-characters": false,
  "statusbar.show-paragraphs": true,
} satisfies Record<FooterMenuSettingKey, boolean>;

describe("buildFooterMenuItemsSpec", () => {
  test("lists read-only, a separator, then every metric even when hidden", () => {
    const spec = buildFooterMenuItemsSpec(makeState(VALUES));

    expect(
      spec.map((entry) =>
        entry.kind === "separator" ? "---" : [entry.id, entry.text, entry.checked],
      ),
    ).toEqual([
      ["editor.read-only", "Read-only", false],
      "---",
      ["statusbar.show-words", "Words", true],
      ["statusbar.show-characters", "Characters", false],
      ["statusbar.show-paragraphs", "Paragraphs", true],
    ]);
  });

  test("each item requests the opposite of its current value", () => {
    const state = makeState({ ...VALUES, "editor.read-only": true });

    for (const entry of checkItems(buildFooterMenuItemsSpec(state))) entry.action();

    expect(state.toggles).toEqual([
      ["editor.read-only", false],
      ["statusbar.show-words", false],
      ["statusbar.show-characters", true],
      ["statusbar.show-paragraphs", false],
    ]);
  });

  test("registry stat keys stay aligned with the DocumentStats shape", () => {
    expect(FOOTER_METRICS.map((metric) => metric.statKey)).toEqual([
      "words",
      "characters",
      "paragraphs",
    ]);
  });
});
