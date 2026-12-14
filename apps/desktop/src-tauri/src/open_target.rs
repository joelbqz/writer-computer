//! Shared path → open-payload resolution used by both the Tauri runtime
//! (drag-drop, single-instance argv, RunEvent::Opened) and the standalone
//! `writer` CLI launcher.
//!
//! The two callers want slightly different error behavior:
//!
//! - Drag-drop silently ignores unsupported paths, because the source event
//!   may contain several paths and the user expects only the first valid one
//!   to open. Use [`resolve_path`].
//! - The CLI needs to surface a clear failure message to the shell when the
//!   path is missing or unsupported. Use [`validate_and_resolve`].
//!
//! Both paths share one canonicalization + classification routine so the two
//! entry surfaces can never drift.

use serde::Serialize;
use std::path::{Path, PathBuf};

/// Payload emitted to the frontend when a folder or file is opened via
/// drag-drop, CLI arguments, or the single-instance plugin.
///
/// [`classify`] produces one shape per path: a folder carries `workspace`
/// with no `file`; a markdown file carries `file` with no `workspace`. The
/// app then routes files (`crate::route_files`), so a window only ever
/// receives:
///
/// - `workspace` (+ optional `file`): open that folder, with the file as a
///   tab;
/// - `files` / `folders`: add these to this window's virtual workspace,
///   starting one when the window has none (see
///   `SPECs/virtual-workspaces-spec.md`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct PendingOpenPayload {
    pub workspace: Option<String>,
    pub file: Option<String>,
    pub files: Vec<String>,
    /// Folders joining a virtual workspace along with `files`.
    pub folders: Vec<String>,
    /// Name for a virtual workspace started from `files` (`writer --name`).
    pub name: Option<String>,
    /// A `.writerspace` manifest to open as a virtual workspace.
    pub manifest: Option<String>,
}

impl PendingOpenPayload {
    pub fn folder(workspace: String, file: Option<String>) -> Self {
        Self {
            workspace: Some(workspace),
            file,
            ..Self::default()
        }
    }

    pub fn virtual_files(files: Vec<String>, folders: Vec<String>, name: Option<String>) -> Self {
        Self {
            files,
            folders,
            name,
            ..Self::default()
        }
    }

    /// True when this payload opens or extends a virtual workspace.
    pub fn is_virtual(&self) -> bool {
        !self.files.is_empty() || !self.folders.is_empty() || self.manifest.is_some()
    }
}

/// Reasons [`validate_and_resolve`] can fail. Each variant maps 1:1 to the
/// CLI's user-facing error message.
#[derive(Debug)]
pub enum OpenTargetError {
    NotFound(PathBuf),
    Unsupported(PathBuf),
    Io(std::io::Error),
}

impl std::fmt::Display for OpenTargetError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotFound(p) => write!(f, "path does not exist: {}", p.display()),
            Self::Unsupported(p) => write!(
                f,
                "not a directory, markdown file or .writerspace file: {}",
                p.display()
            ),
            Self::Io(err) => write!(f, "{err}"),
        }
    }
}

impl std::error::Error for OpenTargetError {}

/// Lenient variant used by drag-drop and RunEvent::Opened. Returns `None`
/// for anything that isn't a directory or a markdown file, matching the
/// original `resolve_dropped_path` behavior.
pub fn resolve_path(path: &Path) -> Option<PendingOpenPayload> {
    classify(path).ok()
}

/// Strict variant used by the CLI. Produces a typed error the caller can
/// turn into a stderr message.
pub fn validate_and_resolve(path: &Path) -> Result<PendingOpenPayload, OpenTargetError> {
    if !path.exists() {
        return Err(OpenTargetError::NotFound(path.to_path_buf()));
    }
    classify(path)
}

/// Core classification shared by both entry points.
fn classify(path: &Path) -> Result<PendingOpenPayload, OpenTargetError> {
    let metadata = path.metadata().map_err(OpenTargetError::Io)?;

    if metadata.is_dir() {
        let canonical = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
        return Ok(PendingOpenPayload::folder(
            canonical.to_string_lossy().to_string(),
            None,
        ));
    }

    if metadata.is_file() && crate::markdown::is_markdown_path(path) {
        let canonical_file = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
        return Ok(PendingOpenPayload {
            file: Some(canonical_file.to_string_lossy().to_string()),
            ..PendingOpenPayload::default()
        });
    }

    if metadata.is_file() && crate::manifest::is_manifest_path(path) {
        let canonical = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
        return Ok(PendingOpenPayload {
            manifest: Some(canonical.to_string_lossy().to_string()),
            ..PendingOpenPayload::default()
        });
    }

    Err(OpenTargetError::Unsupported(path.to_path_buf()))
}

/// The folder a markdown file opened on its own should open as: the nearest
/// enclosing notes root (a folder holding `.obsidian` or `.git`), else the
/// file's own folder. `None` when that folder is too broad to index for one
/// note: the home folder, the filesystem root, or the root of a mounted
/// volume. The walk up never reaches those either, so a dotfiles repo at
/// `~/.git` doesn't turn every note under the home folder into a workspace.
///
/// `file` should be canonical; `home` is the canonical home folder.
pub fn notes_root_for(file: &Path, home: Option<&Path>) -> Option<PathBuf> {
    let parent = file.parent()?;
    for dir in parent.ancestors() {
        if is_too_broad(dir, home) {
            break;
        }
        if dir.join(".obsidian").is_dir() || dir.join(".git").exists() {
            return Some(dir.to_path_buf());
        }
    }
    (!is_too_broad(parent, home)).then(|| parent.to_path_buf())
}

fn is_too_broad(dir: &Path, home: Option<&Path>) -> bool {
    let Some(up) = dir.parent() else {
        return true; // filesystem root
    };
    Some(dir) == home
        || up == Path::new("/Volumes")
        || up == Path::new("/Users")
        || dir == Path::new("/Users")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn directory_resolves_to_workspace_only_payload() {
        let dir = tempdir().unwrap();
        let payload = validate_and_resolve(dir.path()).unwrap();
        assert!(payload.file.is_none());
        assert_eq!(
            payload.workspace.unwrap(),
            dir.path().canonicalize().unwrap().to_string_lossy()
        );
    }

    #[test]
    fn markdown_file_resolves_to_file_only_payload() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("note.md");
        fs::write(&file, "hello").unwrap();

        let payload = validate_and_resolve(&file).unwrap();
        assert!(
            payload.workspace.is_none(),
            "classify leaves routing a file to a workspace to the app"
        );
        assert_eq!(
            payload.file.unwrap(),
            file.canonicalize().unwrap().to_string_lossy()
        );
    }

    #[test]
    fn markdown_extensions_resolve_case_insensitively() {
        let dir = tempdir().unwrap();
        for name in ["a.md", "b.MD", "c.markdown", "d.MARKDOWN", "e.mdx", "f.MDX"] {
            let path = dir.path().join(name);
            fs::write(&path, "").unwrap();
            let payload = validate_and_resolve(&path).unwrap();
            assert!(payload.file.is_some(), "{name} should resolve as file");
        }
    }

    #[test]
    fn non_markdown_file_is_unsupported() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("image.png");
        fs::write(&file, "").unwrap();

        let err = validate_and_resolve(&file).unwrap_err();
        assert!(matches!(err, OpenTargetError::Unsupported(_)));
    }

    #[test]
    fn missing_path_is_not_found() {
        let dir = tempdir().unwrap();
        let missing = dir.path().join("nope.md");

        let err = validate_and_resolve(&missing).unwrap_err();
        assert!(matches!(err, OpenTargetError::NotFound(_)));
    }

    #[test]
    fn lenient_resolver_returns_none_for_unsupported() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("image.png");
        fs::write(&file, "").unwrap();
        assert!(resolve_path(&file).is_none());
    }

    fn canonical_dir() -> (tempfile::TempDir, PathBuf) {
        let dir = tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        (dir, root)
    }

    #[test]
    fn notes_root_is_the_files_folder_without_markers() {
        let (_dir, root) = canonical_dir();
        let sub = root.join("notes");
        fs::create_dir_all(&sub).unwrap();
        let file = sub.join("a.md");
        fs::write(&file, "").unwrap();
        assert_eq!(notes_root_for(&file, None), Some(sub));
    }

    #[test]
    fn notes_root_walks_up_to_the_nearest_vault_or_repo() {
        let (_dir, root) = canonical_dir();
        let vault = root.join("vault");
        let deep = vault.join("daily/2026");
        fs::create_dir_all(&deep).unwrap();
        fs::create_dir_all(vault.join(".obsidian")).unwrap();
        let file = deep.join("a.md");
        fs::write(&file, "").unwrap();
        assert_eq!(notes_root_for(&file, None), Some(vault.clone()));

        // A repo nested inside the vault is nearer, so it wins.
        let repo = vault.join("daily");
        fs::write(repo.join(".git"), "gitdir: elsewhere").unwrap();
        assert_eq!(notes_root_for(&file, None), Some(repo));
    }

    #[test]
    fn notes_root_never_reaches_the_home_folder() {
        let (_dir, home) = canonical_dir();
        fs::create_dir_all(home.join(".git")).unwrap();
        let docs = home.join("Documents");
        fs::create_dir_all(&docs).unwrap();

        // A dotfiles repo at the home folder doesn't swallow its notes.
        let in_docs = docs.join("a.md");
        fs::write(&in_docs, "").unwrap();
        assert_eq!(notes_root_for(&in_docs, Some(&home)), Some(docs));

        // A note directly in the home folder has no folder to open.
        let in_home = home.join("b.md");
        fs::write(&in_home, "").unwrap();
        assert_eq!(notes_root_for(&in_home, Some(&home)), None);
    }

    #[test]
    fn notes_root_is_none_at_the_filesystem_or_volume_root() {
        assert_eq!(notes_root_for(Path::new("/a.md"), None), None);
        assert_eq!(notes_root_for(Path::new("/Volumes/Drive/a.md"), None), None);
        assert_eq!(
            notes_root_for(Path::new("/Volumes/Drive/notes/a.md"), None),
            Some(PathBuf::from("/Volumes/Drive/notes"))
        );
    }

    #[test]
    fn lenient_resolver_returns_none_for_missing() {
        let dir = tempdir().unwrap();
        assert!(resolve_path(&dir.path().join("nope")).is_none());
    }
}
