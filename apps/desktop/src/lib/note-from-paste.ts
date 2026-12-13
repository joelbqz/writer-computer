import { parseFrontmatter } from "@/lib/frontmatter";

/** Longest note name taken from pasted text, in characters. */
const MAX_NAME_LENGTH = 100;
const FALLBACK_NAME = "Untitled";
// Characters a macOS or Windows file name can't hold, plus control characters.
// eslint-disable-next-line no-control-regex
const UNSAFE_FILE_NAME_CHARS = /[/\\:*?"<>|\u0000-\u001f\u007f]/g;

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/** A paste creates a note only when it carries more than one line of text. */
export function isMultilinePaste(text: string): boolean {
  return normalizeLineEndings(text).trim().includes("\n");
}

function truncateName(name: string): string {
  const chars = Array.from(name);
  if (chars.length <= MAX_NAME_LENGTH) return name;
  const cut = chars.slice(0, MAX_NAME_LENGTH).join("");
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > MAX_NAME_LENGTH / 2 ? cut.slice(0, lastSpace) : cut).trimEnd();
}

/**
 * The note name (file stem, no extension) for pasted text: its first
 * non-blank line after any frontmatter, without ATX heading marks, with
 * characters that can't go in a file name replaced by `-`.
 */
export function noteNameFromText(text: string): string {
  const { body } = parseFrontmatter(normalizeLineEndings(text));
  const firstLine = body.split("\n").find((line) => line.trim() !== "") ?? "";
  const name = firstLine
    .trim()
    .replace(/^#{1,6}(?:\s+|$)/, "")
    .replace(/\s+#+$/, "")
    .replace(/\s+/g, " ")
    .replace(UNSAFE_FILE_NAME_CHARS, "-")
    // A leading dot hides the file; Windows drops trailing dots and spaces.
    .replace(/^[.\s]+|[.\s]+$/g, "");
  return truncateName(name).replace(/[.\s]+$/, "") || FALLBACK_NAME;
}

/** Starting text for a note created from a typed name: the name as its H1,
 *  then an empty line where the body starts. */
export function titledNoteContent(name: string): string {
  const title = name.replace(/\s+/g, " ").trim();
  return title ? `# ${title}\n\n` : "# ";
}

/**
 * First `<dir>/<stem>.md`, `<dir>/<stem> 2.md`, ... that doesn't exist yet.
 * `createFile` refuses to overwrite, so a file appearing between this check
 * and the create fails instead of being overwritten.
 */
export async function resolveAvailableNotePath(
  dir: string,
  stem: string,
  exists: (path: string) => Promise<boolean>,
): Promise<string> {
  for (let n = 1; ; n += 1) {
    const candidate = `${dir}/${stem}${n === 1 ? "" : ` ${n}`}.md`;
    if (!(await exists(candidate))) return candidate;
  }
}
