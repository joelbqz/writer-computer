// The contract between the reader page (running in headless Chrome) and the
// CLI that drives it. Type-only: both sides import it with `import type`.

export type ReaderTheme = "light" | "dark";

/** What the CLI injects before the page's scripts run (`window.__READER_INIT__`). */
export interface ReaderInit {
  /** Absolute path of the document being shown. */
  path: string;
  content: string;
  theme: ReaderTheme;
  /** URL prefix the local file server exposes the workspace root under; an
   *  absolute file path appended (URI-encoded per segment) loads that file. */
  fsBase: string;
  /** Directory links and image paths may resolve inside. */
  workspaceRoot: string;
}

/** Messages the page sends to the CLI through the `__readerHost` CDP binding. */
export type HostMessage =
  | { type: "ready" }
  | { type: "open-url"; url: string }
  | { type: "open-path"; path: string }
  | { type: "navigate"; path: string; anchor?: string }
  | { type: "notice"; text: string }
  /** The user finished a drag selection; the CLI copies it to the clipboard. */
  | { type: "selection"; text: string };

/** A scroll request from the CLI; the page animates toward it. */
export type ScrollAction =
  | { kind: "pixels"; delta: number }
  | { kind: "lines"; delta: number }
  | { kind: "pages"; delta: number }
  | { kind: "edge"; edge: "top" | "bottom" };

/** The API the page exposes on `window.__reader` for the CLI to call. */
export interface ReaderApi {
  load(doc: { path: string; content: string; anchor?: string }): void;
  setTheme(theme: ReaderTheme): void;
  scroll(action: ScrollAction): void;
  /** Open (or update) the search bar with `query`, highlight its matches and
   *  scroll to the first one at or after the top of the screen. */
  search(query: string): void;
  searchStep(direction: 1 | -1): void;
  closeSearch(): void;
  /** Show a transient message at the bottom of the page (or clear it). */
  notice(text: string | null): void;
}
