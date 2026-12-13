import { describe, expect, test } from "vite-plus/test";
import {
  isMultilinePaste,
  noteNameFromText,
  resolveAvailableNotePath,
  titledNoteContent,
} from "../src/lib/note-from-paste";

describe("titledNoteContent", () => {
  test("puts the typed name in an H1 with an empty line for the body", () => {
    expect(titledNoteContent("Standup")).toBe("# Standup\n\n");
    expect(titledNoteContent("  Q4   plan ")).toBe("# Q4 plan\n\n");
  });

  test("falls back to the empty title template", () => {
    expect(titledNoteContent("   ")).toBe("# ");
  });
});

describe("isMultilinePaste", () => {
  test("single lines, even with surrounding newlines, are not multi-line", () => {
    expect(isMultilinePaste("Standup notes")).toBe(false);
    expect(isMultilinePaste("\nStandup notes\n")).toBe(false);
    expect(isMultilinePaste("")).toBe(false);
  });

  test("text with more than one line is multi-line, whatever the line endings", () => {
    expect(isMultilinePaste("Title\nBody")).toBe(true);
    expect(isMultilinePaste("Title\r\nBody")).toBe(true);
    expect(isMultilinePaste("Title\rBody")).toBe(true);
  });
});

describe("noteNameFromText", () => {
  test("uses the first line without heading marks", () => {
    expect(noteNameFromText("# Weekly sync\n\nNotes here")).toBe("Weekly sync");
    expect(noteNameFromText("### Weekly sync ###\nbody")).toBe("Weekly sync");
    expect(noteNameFromText("Weekly sync\nbody")).toBe("Weekly sync");
  });

  test("keeps a hashtag that isn't a heading", () => {
    expect(noteNameFromText("#standup\nbody")).toBe("#standup");
  });

  test("skips leading blank lines and frontmatter", () => {
    expect(noteNameFromText("\n\n  # Title  \nbody")).toBe("Title");
    expect(noteNameFromText("---\ndate: 2026-12-10\n---\n# Title\nbody")).toBe("Title");
    expect(noteNameFromText("---\r\ntags: [a]\r\n---\r\nTitle\r\nbody")).toBe("Title");
  });

  test("replaces characters that can't go in a file name", () => {
    expect(noteNameFromText("Q4 plan: 12/10 vs 1\\2 <draft>?\nbody")).toBe(
      "Q4 plan- 12-10 vs 1-2 -draft--",
    );
  });

  test("drops leading and trailing dots and collapses whitespace", () => {
    expect(noteNameFromText(".hidden  \t name...\nbody")).toBe("hidden name");
  });

  test("shortens long first lines at a word boundary", () => {
    const words = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
    const name = noteNameFromText(`${words}\nbody`);
    expect(name.length).toBeLessThanOrEqual(100);
    expect(words.startsWith(name)).toBe(true);
    expect(name.endsWith(" ")).toBe(false);
    expect(words.charAt(name.length)).toBe(" ");
  });

  test("falls back to Untitled when the first line has no usable name", () => {
    expect(noteNameFromText("#\nbody")).toBe("Untitled");
    expect(noteNameFromText("...\nbody")).toBe("Untitled");
    expect(noteNameFromText("---\ntitle: x\n---\n")).toBe("Untitled");
  });
});

describe("resolveAvailableNotePath", () => {
  test("uses the plain name when it's free", async () => {
    const path = await resolveAvailableNotePath("/w", "Sync", async () => false);
    expect(path).toBe("/w/Sync.md");
  });

  test("adds the next free number instead of overwriting", async () => {
    const taken = new Set(["/w/Sync.md", "/w/Sync 2.md"]);
    const path = await resolveAvailableNotePath("/w", "Sync", async (p) => taken.has(p));
    expect(path).toBe("/w/Sync 3.md");
  });
});
