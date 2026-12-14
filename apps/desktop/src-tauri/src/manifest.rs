//! Workspace manifests: `.writerspace` files describing a virtual workspace.
//!
//! A manifest is JSON with an optional `name` and lists of `files`,
//! `folders` and `globs`. Paths and globs are relative to the manifest's
//! folder (absolute paths work too); globs only match markdown files and
//! never reach outside that folder. Agents write manifests to show someone
//! a set of notes; Writer also keeps one in its app data for every virtual
//! workspace opened from files, which is what lets those workspaces be
//! remembered, listed with recent workspaces and restored at launch. See
//! `SPECs/virtual-workspaces-spec.md`.

use crate::error::AppError;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::path::{Component, Path, PathBuf};

pub const MANIFEST_EXTENSION: &str = "writerspace";

/// Upper bound on files a manifest's globs can add, so a pattern like
/// `**/*.md` in a huge folder can't flood the sidebar.
const MAX_GLOB_MATCHES: usize = 5_000;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Manifest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub folders: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub globs: Vec<String>,
}

/// The members a manifest resolves to: existing markdown files (listed and
/// glob-matched) and existing folders, canonical, in manifest order.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Resolved {
    pub files: Vec<PathBuf>,
    pub folders: Vec<PathBuf>,
}

pub fn is_manifest_path(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case(MANIFEST_EXTENSION))
}

pub fn read(path: &Path) -> Result<Manifest, AppError> {
    let data = std::fs::read_to_string(path)
        .map_err(|_| AppError::NotFound(path.to_string_lossy().into_owned()))?;
    serde_json::from_str(&data).map_err(|err| {
        AppError::InvalidPath(format!(
            "{} is not a valid workspace file: {err}",
            path.display()
        ))
    })
}

/// Write atomically (temp file + rename) so a watcher never reads half a
/// manifest.
pub fn write(path: &Path, manifest: &Manifest) -> Result<(), AppError> {
    let data = serde_json::to_string_pretty(manifest).map_err(|e| AppError::Io(e.to_string()))?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("{MANIFEST_EXTENSION}.tmp"));
    std::fs::write(&tmp, format!("{data}\n"))?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

fn base_dir(manifest_path: &Path) -> &Path {
    manifest_path.parent().unwrap_or(Path::new("/"))
}

fn resolve_entry(base: &Path, entry: &str) -> PathBuf {
    let path = Path::new(entry);
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        base.join(path)
    };
    joined.canonicalize().unwrap_or(joined)
}

pub fn resolve(manifest_path: &Path, manifest: &Manifest) -> Resolved {
    let base = base_dir(manifest_path);
    let mut resolved = Resolved::default();
    for entry in &manifest.files {
        let path = resolve_entry(base, entry);
        if path.is_file()
            && crate::markdown::is_markdown_path(&path)
            && !resolved.files.contains(&path)
        {
            resolved.files.push(path);
        }
    }
    for path in expand_globs(base, &manifest.globs) {
        if !resolved.files.contains(&path) {
            resolved.files.push(path);
        }
    }
    for entry in &manifest.folders {
        let path = resolve_entry(base, entry);
        if path.is_dir() && !resolved.folders.contains(&path) {
            resolved.folders.push(path);
        }
    }
    resolved
}

/// A glob is usable when it stays inside the manifest's folder.
fn is_contained_glob(glob: &str) -> bool {
    let path = Path::new(glob);
    !path.is_absolute()
        && !path.components().any(|c| {
            matches!(
                c,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
}

/// The folder a glob can match under: its leading components without glob
/// characters (`notes/2026/*.md` → `notes/2026`).
fn literal_prefix(glob: &str) -> PathBuf {
    let mut prefix = PathBuf::new();
    let components: Vec<&str> = glob.split('/').collect();
    for (i, part) in components.iter().enumerate() {
        if i == components.len() - 1 || part.contains(['*', '?', '[', '{']) {
            break;
        }
        prefix.push(part);
    }
    prefix
}

/// Markdown files under `base` matching any of `globs` (paths relative to
/// `base`, `*` stays within a folder, `**` crosses folders), skipping hidden
/// and gitignored files, sorted.
pub fn expand_globs(base: &Path, globs: &[String]) -> Vec<PathBuf> {
    let base = base.canonicalize().unwrap_or_else(|_| base.to_path_buf());
    let mut builder = globset::GlobSetBuilder::new();
    let mut roots: BTreeSet<PathBuf> = BTreeSet::new();
    for glob in globs.iter().filter(|g| is_contained_glob(g)) {
        let Ok(compiled) = globset::GlobBuilder::new(glob)
            .literal_separator(true)
            .build()
        else {
            continue;
        };
        builder.add(compiled);
        roots.insert(base.join(literal_prefix(glob)));
    }
    let Ok(set) = builder.build() else {
        return Vec::new();
    };
    if set.is_empty() {
        return Vec::new();
    }
    // Walk each root once, skipping roots inside another root.
    let roots: Vec<PathBuf> = roots
        .iter()
        .filter(|root| {
            !roots
                .iter()
                .any(|other| other != *root && root.starts_with(other))
        })
        .cloned()
        .collect();
    let mut found = BTreeSet::new();
    for root in roots.iter().filter(|root| root.is_dir()) {
        for entry in ignore::WalkBuilder::new(root)
            .hidden(true)
            .git_ignore(true)
            .require_git(false)
            .build()
            .flatten()
        {
            let path = entry.path();
            if !entry.file_type().is_some_and(|ft| ft.is_file())
                || !crate::markdown::is_markdown_path(path)
            {
                continue;
            }
            let Ok(relative) = path.strip_prefix(&base) else {
                continue;
            };
            if set.is_match(relative) {
                found.insert(path.to_path_buf());
                if found.len() >= MAX_GLOB_MATCHES {
                    return found.into_iter().collect();
                }
            }
        }
    }
    found.into_iter().collect()
}

/// How a path is written into a manifest: relative to its folder when it is
/// inside it and the manifest is the user's, absolute otherwise.
fn entry_for(manifest_path: &Path, owned: bool, path: &Path) -> String {
    let base = base_dir(manifest_path);
    match path.strip_prefix(base) {
        Ok(relative) if !owned => relative.to_string_lossy().into_owned(),
        _ => path.to_string_lossy().into_owned(),
    }
}

/// Add files and folders as explicit entries (ones already listed are left).
pub fn add(
    manifest: &mut Manifest,
    manifest_path: &Path,
    owned: bool,
    files: &[PathBuf],
    folders: &[PathBuf],
) {
    let base = base_dir(manifest_path);
    for (list, paths) in [
        (&mut manifest.files, files),
        (&mut manifest.folders, folders),
    ] {
        for path in paths {
            if list.iter().any(|entry| resolve_entry(base, entry) == *path) {
                continue;
            }
            list.push(entry_for(manifest_path, owned, path));
        }
    }
}

/// Remove the explicit entries for `path`. A file only matched by a glob
/// can't be removed on its own: that would need editing the pattern.
pub fn remove(manifest: &mut Manifest, manifest_path: &Path, path: &Path) -> Result<(), AppError> {
    let base = base_dir(manifest_path);
    let before = manifest.files.len() + manifest.folders.len();
    manifest
        .files
        .retain(|entry| resolve_entry(base, entry) != path);
    manifest
        .folders
        .retain(|entry| resolve_entry(base, entry) != path);
    if manifest.files.len() + manifest.folders.len() == before {
        return Err(AppError::InvalidPath(format!(
            "{} comes from a pattern in the workspace file; edit the pattern to remove it",
            path.display()
        )));
    }
    Ok(())
}

/// A title for a manifest in menus: its name, else a summary of its members
/// ("plan", "plan + 2 more"), else the manifest's file name.
pub fn title(manifest_path: &Path, manifest: &Manifest) -> String {
    if let Some(name) = manifest
        .name
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty())
    {
        return name.to_string();
    }
    let resolved = resolve(manifest_path, manifest);
    let members: Vec<&PathBuf> = resolved.files.iter().chain(&resolved.folders).collect();
    let stem = |p: &Path| {
        p.file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default()
    };
    match members.as_slice() {
        [] => stem(manifest_path),
        [one] => stem(one),
        [first, rest @ ..] => format!("{} + {} more", stem(first), rest.len()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    fn setup() -> (tempfile::TempDir, PathBuf) {
        let dir = tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        fs::create_dir_all(root.join("notes/2026")).unwrap();
        fs::create_dir_all(root.join("specs")).unwrap();
        fs::write(root.join("plan.md"), "").unwrap();
        fs::write(root.join("notes/a.md"), "").unwrap();
        fs::write(root.join("notes/2026/b.md"), "").unwrap();
        fs::write(root.join("notes/2026/c.txt"), "").unwrap();
        (dir, root)
    }

    #[test]
    fn resolves_relative_entries_and_skips_missing_ones() {
        let (_dir, root) = setup();
        let manifest_path = root.join("review.writerspace");
        let manifest = Manifest {
            name: Some("Review".into()),
            files: vec!["plan.md".into(), "missing.md".into()],
            folders: vec!["specs".into(), "nope".into()],
            globs: vec![],
        };
        let resolved = resolve(&manifest_path, &manifest);
        assert_eq!(resolved.files, vec![root.join("plan.md")]);
        assert_eq!(resolved.folders, vec![root.join("specs")]);
    }

    #[test]
    fn globs_match_markdown_inside_the_manifest_folder_only() {
        let (_dir, root) = setup();
        let all = expand_globs(&root, &["notes/**/*.md".into()]);
        assert_eq!(
            all,
            vec![root.join("notes/2026/b.md"), root.join("notes/a.md")]
        );
        let one_level = expand_globs(&root, &["notes/*.md".into()]);
        assert_eq!(one_level, vec![root.join("notes/a.md")]);
        assert!(expand_globs(&root, &["../**/*.md".into(), "/etc/*".into()]).is_empty());
    }

    #[test]
    fn add_and_remove_edit_explicit_entries_relative_to_the_manifest() {
        let (_dir, root) = setup();
        let manifest_path = root.join("review.writerspace");
        let mut manifest = Manifest {
            globs: vec!["notes/*.md".into()],
            ..Manifest::default()
        };
        add(
            &mut manifest,
            &manifest_path,
            false,
            &[root.join("plan.md")],
            &[root.join("specs")],
        );
        assert_eq!(manifest.files, vec!["plan.md".to_string()]);
        assert_eq!(manifest.folders, vec!["specs".to_string()]);

        remove(&mut manifest, &manifest_path, &root.join("plan.md")).unwrap();
        assert!(manifest.files.is_empty());
        assert!(
            remove(&mut manifest, &manifest_path, &root.join("notes/a.md")).is_err(),
            "a glob match can't be removed on its own"
        );

        // Writer's own manifests keep absolute paths.
        let mut owned = Manifest::default();
        add(
            &mut owned,
            &manifest_path,
            true,
            &[root.join("plan.md")],
            &[],
        );
        assert_eq!(
            owned.files,
            vec![root.join("plan.md").to_string_lossy().into_owned()]
        );
    }

    #[test]
    fn round_trips_through_disk_and_titles_itself() {
        let (_dir, root) = setup();
        let path = root.join("x.writerspace");
        let manifest = Manifest {
            files: vec!["plan.md".into(), "notes/a.md".into()],
            ..Manifest::default()
        };
        write(&path, &manifest).unwrap();
        assert_eq!(read(&path).unwrap(), manifest);
        assert_eq!(title(&path, &manifest), "plan + 1 more");
        let named = Manifest {
            name: Some("Review".into()),
            ..manifest
        };
        assert_eq!(title(&path, &named), "Review");
        assert!(is_manifest_path(&path));
        assert!(read(&root.join("plan.md")).is_err());
    }
}
