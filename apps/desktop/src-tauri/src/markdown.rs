//! The one definition of which files Writer treats as markdown notes.
//!
//! Every surface that decides whether a file is a note — sidebar listing,
//! folder visibility, the file index, the watcher, search, recents and
//! direct open (CLI, drag-drop, Finder) — goes through [`is_markdown_path`],
//! so a file shown in one place can be opened, found and tracked in all of
//! them. MDX is edited as markdown source; its JSX is not rendered.

use std::path::Path;

/// Extensions recognized as markdown, compared ASCII-case-insensitively.
/// Keep in sync with `MARKDOWN_EXTENSIONS` in `src/lib/paths.ts`.
pub const MARKDOWN_EXTENSIONS: &[&str] = &["md", "markdown", "mdx"];

/// Whether `path` has a markdown extension. Looks at the name only; callers
/// check the file type themselves.
pub fn is_markdown_path(path: &Path) -> bool {
    path.extension().is_some_and(|ext| {
        MARKDOWN_EXTENSIONS
            .iter()
            .any(|known| ext.eq_ignore_ascii_case(known))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_every_markdown_extension_case_insensitively() {
        for name in [
            "a.md",
            "b.MD",
            "c.markdown",
            "d.Markdown",
            "e.mdx",
            "f.MDX",
            "notes/g.mdx",
        ] {
            assert!(is_markdown_path(Path::new(name)), "{name}");
        }
    }

    #[test]
    fn rejects_other_files() {
        for name in ["a.txt", "b.mdxx", "c.md.bak", "md", ".md", "d", "e.mdown"] {
            assert!(!is_markdown_path(Path::new(name)), "{name}");
        }
    }
}
