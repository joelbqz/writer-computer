use crate::config::Settings;
use crate::ignore::WorkspaceIgnore;
use crate::open_target::PendingOpenPayload;
use notify::RecommendedWatcher;
use parking_lot::{Mutex, RwLock};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

/// Per-window workspace state. Every open window has exactly one
/// `WorkspaceState`, keyed by the window's Tauri label inside [`AppState`].
/// All workspace-bound runtime data — the loaded file index, the file
/// watcher, the gitignore matcher, the per-window settings layer — lives
/// here so multiple windows can host different workspaces simultaneously
/// without clobbering each other.
pub struct WorkspaceState {
    pub workspace_root: RwLock<Option<PathBuf>>,
    pub file_index: RwLock<Vec<IndexedFile>>,
    pub file_index_revision: AtomicU64,
    pub recent_files_cache: RwLock<Option<Vec<IndexedFile>>>,
    pub dirs_with_markdown: RwLock<HashSet<PathBuf>>,
    /// Set to `true` after the first full index completes.
    /// When `false`, `dir_contains_markdown` falls back to recursive check.
    pub index_ready: AtomicBool,
    pub watcher_handle: RwLock<Option<RecommendedWatcher>>,
    /// Tracks recently written paths to avoid echo from file watcher.
    /// Maps path -> time of write. Entries older than 2s are stale.
    pub recent_writes: RwLock<HashMap<PathBuf, Instant>>,
    /// Gitignore matcher for the current workspace. Rebuilt when any
    /// `.gitignore` file changes. `None` until the first workspace is opened.
    pub workspace_ignore: RwLock<Option<Arc<WorkspaceIgnore>>>,
    /// Monotonic counter incremented on every workspace switch inside this
    /// window. Background tasks capture it at launch and re-check before
    /// writing; stale results are dropped. Watcher closures capture it too
    /// so events queued against a prior workspace never mutate the new
    /// workspace's state.
    pub workspace_epoch: AtomicU64,
    /// Cancellation flag threaded through the active index walker. On
    /// workspace switch the outgoing flag is flipped to `true` so the old
    /// walker exits within a directory boundary instead of running to
    /// completion; a fresh flag is installed for the new workspace.
    pub cancel_index: RwLock<Arc<AtomicBool>>,
    /// Per-window settings: global layer is loaded from the app data dir
    /// (shared by all windows) but the workspace layer reflects *this*
    /// window's workspace. Two windows with different workspaces therefore
    /// carry different merged settings without clobbering each other.
    pub settings: RwLock<Option<Settings>>,
    /// Open target set before this window's `get_startup_state` has read the
    /// startup slot. Usually seeded during window creation (CLI args or
    /// `open_new_workspace_window`); macOS `RunEvent::Opened` can also seed
    /// the hidden main window before React asks for startup state.
    pub startup_open: Mutex<Option<PendingOpenPayload>>,
    /// Flips to `true` once `get_startup_state` has attempted to read
    /// `startup_open`. After this point, open events must use `pending_open`
    /// because the startup slot will not be read again.
    pub startup_open_taken: AtomicBool,
    /// Runtime-only queue for drag-drop / dock-drop events after the startup
    /// slot has been read. Drained by the frontend once startup hydration
    /// completes. Never read by `get_startup_state`.
    pub pending_open: Mutex<VecDeque<PendingOpenPayload>>,
    /// The virtual workspace this window holds instead of a folder: a list
    /// of files (`SPECs/virtual-workspaces-spec.md`). `None` for folder
    /// workspaces and empty windows.
    pub virtual_files: RwLock<Option<VirtualWorkspace>>,
}

/// A workspace made of a list of files rather than a folder.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
pub struct VirtualWorkspace {
    pub id: String,
    /// Given with `writer --name`; shown instead of "N notes".
    pub name: Option<String>,
    pub files: Vec<PathBuf>,
    /// Folders listed in the workspace: everything under them belongs to it.
    pub folders: Vec<PathBuf>,
    /// The `.writerspace` file backing this workspace: one the user (or an
    /// agent) wrote, or one Writer keeps in its app data (`owned`).
    pub manifest: PathBuf,
    pub owned: bool,
    /// The manifest as written; `files`, `folders` and `name` are what it
    /// resolves to.
    pub source: crate::manifest::Manifest,
}

impl VirtualWorkspace {
    /// The listed folder holding `path`, if any.
    pub fn folder_containing(&self, path: &Path) -> Option<&PathBuf> {
        self.folders.iter().find(|folder| path.starts_with(folder))
    }

    /// True when `path` is a listed file or lies inside a listed folder.
    pub fn contains(&self, path: &Path) -> bool {
        self.files.iter().any(|file| file == path) || self.folder_containing(path).is_some()
    }
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct IndexedFile {
    pub path: PathBuf,
    pub relative_path: String,
    pub name: String,
    pub modified_at: u64,
}

pub type WorkspaceRuntimeDrop = (
    Option<RecommendedWatcher>,
    Vec<IndexedFile>,
    Option<Vec<IndexedFile>>,
    HashSet<PathBuf>,
    HashMap<PathBuf, Instant>,
    Option<Arc<WorkspaceIgnore>>,
);

impl Default for WorkspaceState {
    fn default() -> Self {
        Self {
            workspace_root: RwLock::new(None),
            file_index: RwLock::new(Vec::new()),
            file_index_revision: AtomicU64::new(0),
            recent_files_cache: RwLock::new(None),
            dirs_with_markdown: RwLock::new(HashSet::new()),
            index_ready: AtomicBool::new(false),
            watcher_handle: RwLock::new(None),
            recent_writes: RwLock::new(HashMap::new()),
            workspace_ignore: RwLock::new(None),
            workspace_epoch: AtomicU64::new(0),
            cancel_index: RwLock::new(Arc::new(AtomicBool::new(false))),
            settings: RwLock::new(None),
            startup_open: Mutex::new(None),
            startup_open_taken: AtomicBool::new(false),
            pending_open: Mutex::new(VecDeque::new()),
            virtual_files: RwLock::new(None),
        }
    }
}

impl WorkspaceState {
    fn reset_workspace_runtime(&self) -> WorkspaceRuntimeDrop {
        self.cancel_index.read().store(true, Ordering::SeqCst);
        *self.virtual_files.write() = None;
        let file_index = std::mem::take(&mut *self.file_index.write());
        self.file_index_revision.fetch_add(1, Ordering::SeqCst);
        let recent_cache = self.recent_files_cache.write().take();
        let dirs = std::mem::take(&mut *self.dirs_with_markdown.write());
        self.index_ready.store(false, Ordering::SeqCst);
        let recent_writes = std::mem::take(&mut *self.recent_writes.write());
        let ignore = self.workspace_ignore.write().take();
        if let Some(settings) = self.settings.write().as_mut() {
            settings.clear_workspace();
        }
        (
            self.watcher_handle.write().take(),
            file_index,
            recent_cache,
            dirs,
            recent_writes,
            ignore,
        )
    }

    /// Transition to a workspace under the same root write guard used by
    /// close. This is the single reset funnel for all workspace-owned runtime
    /// state, so open and close cannot drift into different cleanup rules.
    pub fn transition_to_workspace(
        &self,
        root: PathBuf,
    ) -> (u64, Arc<AtomicBool>, WorkspaceRuntimeDrop) {
        let workspace_loader = self
            .settings
            .read()
            .as_ref()
            .map(|settings| settings.workspace_loader());
        let workspace_settings = workspace_loader.map(|loader| loader.read(&root));
        let mut root_guard = self.workspace_root.write();
        let old_watcher = self.reset_workspace_runtime();
        let epoch = self.workspace_epoch.fetch_add(1, Ordering::SeqCst) + 1;
        *root_guard = Some(root.clone());

        let cancel = Arc::new(AtomicBool::new(false));
        *self.cancel_index.write() = Arc::clone(&cancel);
        *self.workspace_ignore.write() = Some(Arc::new(WorkspaceIgnore::bootstrap()));
        if let (Some(settings), Some(layer)) = (self.settings.write().as_mut(), workspace_settings)
        {
            settings.install_workspace_layer(layer);
        }

        (epoch, cancel, old_watcher)
    }

    /// Switch this window to a virtual workspace: drop any folder runtime,
    /// publish the member list and the index of its files, bump the epoch.
    /// The folders' part of the index is built in the background and
    /// published with [`Self::publish_virtual_folder_index`]. Returns the new
    /// epoch, the folder indexer's cancel flag and the outgoing runtime to
    /// drop off-thread.
    pub fn transition_to_virtual(
        &self,
        workspace: VirtualWorkspace,
        index: Vec<IndexedFile>,
    ) -> (u64, Arc<AtomicBool>, WorkspaceRuntimeDrop) {
        let mut root_guard = self.workspace_root.write();
        let old = self.reset_workspace_runtime();
        let epoch = self.workspace_epoch.fetch_add(1, Ordering::SeqCst) + 1;
        *root_guard = None;
        let cancel = Arc::new(AtomicBool::new(false));
        *self.cancel_index.write() = Arc::clone(&cancel);
        self.install_virtual_index(&workspace, index);
        *self.virtual_files.write() = Some(workspace);
        (epoch, cancel, old)
    }

    /// Replace the members of this window's virtual workspace (files or
    /// folders added or removed). Returns the new epoch, a fresh cancel flag
    /// for the folder indexer (the previous one is flipped) and the outgoing
    /// watcher, or `None` when the window holds no virtual workspace.
    pub fn replace_virtual_members(
        &self,
        updated: VirtualWorkspace,
        index: Vec<IndexedFile>,
    ) -> Option<(u64, Arc<AtomicBool>, Option<RecommendedWatcher>)> {
        let mut guard = self.virtual_files.write();
        let workspace = guard.as_mut()?;
        *workspace = updated;
        let epoch = self.workspace_epoch.fetch_add(1, Ordering::SeqCst) + 1;
        self.cancel_index.read().store(true, Ordering::SeqCst);
        let cancel = Arc::new(AtomicBool::new(false));
        *self.cancel_index.write() = Arc::clone(&cancel);
        self.install_virtual_index(workspace, index);
        Some((epoch, cancel, self.watcher_handle.write().take()))
    }

    /// Publish a virtual workspace's file index. With folders listed, the
    /// index is not ready (and only the safety-net ignore rules apply) until
    /// the folder indexer publishes the rest.
    fn install_virtual_index(&self, workspace: &VirtualWorkspace, index: Vec<IndexedFile>) {
        *self.file_index.write() = index;
        self.file_index_revision.fetch_add(1, Ordering::SeqCst);
        self.invalidate_recent_files_cache();
        self.dirs_with_markdown.write().clear();
        let has_folders = !workspace.folders.is_empty();
        self.index_ready.store(!has_folders, Ordering::SeqCst);
        *self.workspace_ignore.write() =
            has_folders.then(|| Arc::new(WorkspaceIgnore::bootstrap()));
    }

    /// Add the folders' part of a virtual workspace's index once it's built,
    /// with their ignore rules, unless the workspace changed since (`epoch`).
    /// Returns whether it was published.
    pub fn publish_virtual_folder_index(
        &self,
        epoch: u64,
        files: Vec<IndexedFile>,
        dirs: HashSet<PathBuf>,
        ignore: WorkspaceIgnore,
    ) -> bool {
        let guard = self.virtual_files.read();
        if guard.is_none() || self.workspace_epoch.load(Ordering::SeqCst) != epoch {
            return false;
        }
        {
            let mut index = self.file_index.write();
            let listed: HashSet<PathBuf> = index.iter().map(|file| file.path.clone()).collect();
            index.extend(
                files
                    .into_iter()
                    .filter(|file| !listed.contains(&file.path)),
            );
        }
        *self.dirs_with_markdown.write() = dirs;
        *self.workspace_ignore.write() = Some(Arc::new(ignore));
        self.file_index_revision.fetch_add(1, Ordering::SeqCst);
        self.invalidate_recent_files_cache();
        self.index_ready.store(true, Ordering::SeqCst);
        true
    }

    /// Members (files and folders) of the virtual workspace this window holds
    /// or is about to open (a pending open carrying some). `None` when
    /// neither.
    pub fn virtual_file_set(&self) -> Option<Vec<PathBuf>> {
        if let Some(workspace) = self.virtual_files.read().as_ref() {
            return Some(
                workspace
                    .files
                    .iter()
                    .chain(&workspace.folders)
                    .cloned()
                    .collect(),
            );
        }
        let startup = self.startup_open.lock().clone();
        let pending: Vec<PendingOpenPayload> = self.pending_open.lock().iter().cloned().collect();
        let members: Vec<PathBuf> = startup
            .into_iter()
            .chain(pending)
            .flat_map(|payload| payload.files.into_iter().chain(payload.folders))
            .map(PathBuf::from)
            .collect();
        (!members.is_empty()).then_some(members)
    }

    /// The name of the virtual workspace this window holds or is about to
    /// open, if it has one.
    pub fn virtual_name(&self) -> Option<String> {
        if let Some(workspace) = self.virtual_files.read().as_ref() {
            return workspace.name.clone();
        }
        let startup = self.startup_open.lock().clone();
        let pending: Vec<PendingOpenPayload> = self.pending_open.lock().iter().cloned().collect();
        startup
            .into_iter()
            .chain(pending)
            .filter(PendingOpenPayload::is_virtual)
            .find_map(|payload| payload.name)
    }

    /// A window showing the welcome screen with nothing on the way: it has
    /// read its startup slot, holds no workspace and has no queued opens.
    pub fn is_settled_empty(&self) -> bool {
        self.startup_open_taken.load(Ordering::Acquire)
            && self.workspace_root.read().is_none()
            && self.virtual_files.read().is_none()
            && self.startup_open.lock().is_none()
            && self.pending_open.lock().is_empty()
    }

    /// Atomically publish a workspace root together with its new epoch.
    /// Readers that need both values must use [`Self::workspace_snapshot`]
    /// so they cannot observe a new epoch paired with the outgoing root.
    #[cfg(test)]
    pub fn replace_workspace_root(&self, root: PathBuf) -> u64 {
        let mut root_guard = self.workspace_root.write();
        let epoch = self.workspace_epoch.fetch_add(1, Ordering::SeqCst) + 1;
        *root_guard = Some(root);
        epoch
    }

    pub fn workspace_snapshot(&self) -> Option<(PathBuf, u64)> {
        let root_guard = self.workspace_root.read();
        let epoch = self.workspace_epoch.load(Ordering::SeqCst);
        root_guard.clone().map(|root| (root, epoch))
    }

    /// Run one immediate workspace-bound side effect only while a captured
    /// root/epoch pair is still current. The root read guard remains held for
    /// the callback, preventing a workspace switch from being published
    /// between final validation and the side effect itself.
    pub fn with_workspace_snapshot<T>(
        &self,
        captured_root: &Path,
        captured_epoch: u64,
        f: impl FnOnce() -> T,
    ) -> Option<T> {
        let root_guard = self.workspace_root.read();
        let epoch = self.workspace_epoch.load(Ordering::SeqCst);
        if root_guard.as_deref() != Some(captured_root) || epoch != captured_epoch {
            return None;
        }
        Some(f())
    }

    /// Atomically invalidate and clear the currently hosted workspace. The
    /// root write guard stays held while workspace-owned state is reset so a
    /// concurrent open cannot publish its new root before cleanup finishes.
    pub fn clear_workspace_if_current(
        &self,
        expected_root: &Path,
    ) -> Result<WorkspaceRuntimeDrop, ()> {
        let mut root_guard = self.workspace_root.write();
        if root_guard.as_deref() != Some(expected_root) {
            return Err(());
        }

        self.workspace_epoch.fetch_add(1, Ordering::SeqCst);
        *root_guard = None;
        Ok(self.reset_workspace_runtime())
    }

    pub fn set_startup_open(&self, payload: PendingOpenPayload) {
        debug_assert!(
            !self.startup_open_taken.load(Ordering::Acquire),
            "startup_open was set after get_startup_state consumed it"
        );
        *self.startup_open.lock() = Some(payload);
    }

    // The payload comes back to the caller on `Err` so it can be queued
    // instead; it's a handful of strings, so boxing it would buy nothing.
    #[allow(clippy::result_large_err)]
    pub fn try_set_startup_open(
        &self,
        payload: PendingOpenPayload,
    ) -> Result<(), PendingOpenPayload> {
        let mut startup_open = self.startup_open.lock();
        if self.startup_open_taken.load(Ordering::Acquire) || startup_open.is_some() {
            return Err(payload);
        }
        *startup_open = Some(payload);
        Ok(())
    }

    pub fn take_startup_open(&self) -> Option<PendingOpenPayload> {
        let mut startup_open = self.startup_open.lock();
        let payload = startup_open.take();
        self.startup_open_taken.store(true, Ordering::Release);
        payload
    }

    pub fn push_pending_open(&self, payload: PendingOpenPayload) {
        let mut pending = self.pending_open.lock();
        if pending.back() == Some(&payload) {
            return;
        }
        pending.push_back(payload);
    }

    pub fn pop_pending_open(&self) -> Option<PendingOpenPayload> {
        self.pending_open.lock().pop_front()
    }

    pub fn invalidate_recent_files_cache(&self) {
        *self.recent_files_cache.write() = None;
    }

    pub fn recent_files_slice(&self, offset: usize, limit: usize) -> Vec<IndexedFile> {
        if self.recent_files_cache.read().is_none() {
            let mut files = self.file_index.read().clone();
            files.sort_by(|a, b| {
                b.modified_at
                    .cmp(&a.modified_at)
                    .then_with(|| a.relative_path.cmp(&b.relative_path))
            });
            *self.recent_files_cache.write() = Some(files);
        }

        self.recent_files_cache
            .read()
            .as_ref()
            .map(|files| files.iter().skip(offset).take(limit).cloned().collect())
            .unwrap_or_default()
    }

    pub fn update_index_modified_at(&self, path: &Path, modified_at: u64) {
        let mut changed = false;
        {
            let mut index = self.file_index.write();
            if let Some(file) = index.iter_mut().find(|file| file.path == path) {
                if file.modified_at != modified_at {
                    file.modified_at = modified_at;
                    changed = true;
                    self.file_index_revision.fetch_add(1, Ordering::SeqCst);
                }
            }
        }

        if changed {
            self.invalidate_recent_files_cache();
        }
    }

    pub fn has_pending_workspace(&self, path: &Path) -> bool {
        let matches = |payload: &PendingOpenPayload| {
            payload
                .workspace
                .as_deref()
                .is_some_and(|workspace| Path::new(workspace) == path)
        };
        if self.startup_open.lock().as_ref().is_some_and(matches) {
            return true;
        }
        self.pending_open.lock().iter().any(matches)
    }

    /// Workspaces this window is about to open (startup or queued opens).
    fn pending_workspaces(&self) -> Vec<PathBuf> {
        let startup = self
            .startup_open
            .lock()
            .as_ref()
            .and_then(|p| p.workspace.clone());
        let queued: Vec<String> = self
            .pending_open
            .lock()
            .iter()
            .filter_map(|p| p.workspace.clone())
            .collect();
        startup
            .into_iter()
            .chain(queued)
            .map(PathBuf::from)
            .collect()
    }
}

/// Process-wide registry of per-window `WorkspaceState`, keyed by Tauri
/// window label. The main window uses the label `"main"`; secondary
/// windows get uuid-based labels assigned by
/// `commands::workspace::open_workspace_in_new_window`.
pub struct AppState {
    windows: RwLock<HashMap<String, Arc<WorkspaceState>>>,
    /// Serializes initialization, migrations, and read-modify-write mutations
    /// of the global config shared by every window. Lock order is this mutex
    /// first, then an individual window's `settings` lock.
    pub global_settings_file_lock: Mutex<()>,
    /// Serializes read-modify-write on the shared `sessions.json` file so
    /// two windows can't clobber each other's tab state under the 500 ms
    /// debounce. Held only for the load→save span.
    pub sessions_file_lock: Mutex<()>,
    /// Serializes read-modify-write on the shared `recent_files.json` file
    /// so concurrent recents updates from multiple windows don't drop each
    /// other's entries. Held only for the load→save span.
    pub recent_files_lock: Mutex<()>,
    /// Window labels, least recently focused first. Decides which virtual
    /// workspace a file opened from Finder joins.
    focus_order: Mutex<Vec<String>>,
}

impl AppState {
    pub fn new() -> Self {
        Self {
            windows: RwLock::new(HashMap::new()),
            global_settings_file_lock: Mutex::new(()),
            sessions_file_lock: Mutex::new(()),
            recent_files_lock: Mutex::new(()),
            focus_order: Mutex::new(Vec::new()),
        }
    }

    /// Return the window's state, creating a fresh `WorkspaceState` if this
    /// label is unknown. Called by every Tauri command at the top of its
    /// body after deriving the window label from the invoking webview.
    pub fn get_or_create(&self, label: &str) -> Arc<WorkspaceState> {
        {
            let map = self.windows.read();
            if let Some(state) = map.get(label) {
                return state.clone();
            }
        }
        let mut map = self.windows.write();
        map.entry(label.to_string())
            .or_insert_with(|| Arc::new(WorkspaceState::default()))
            .clone()
    }

    pub fn get(&self, label: &str) -> Option<Arc<WorkspaceState>> {
        self.windows.read().get(label).cloned()
    }

    /// Remove and return a window's state. Called from the window-close
    /// event handler so the watcher's `Drop` runs (stopping FSEvents /
    /// inotify subscriptions) and the index memory is reclaimed.
    pub fn remove(&self, label: &str) -> Option<Arc<WorkspaceState>> {
        self.focus_order.lock().retain(|l| l != label);
        self.windows.write().remove(label)
    }

    /// Find an existing window already hosting or opening `path`. Used to
    /// focus rather than duplicate when the user opens a workspace that's
    /// already open in another window. Pending opens are included so two
    /// quick requests for the same workspace do not race before the new
    /// window hydrates and publishes `workspace_root`.
    pub fn find_by_workspace(&self, path: &Path) -> Option<String> {
        let map = self.windows.read();
        for (label, state) in map.iter() {
            let guard = state.workspace_root.read();
            if let Some(root) = guard.as_deref() {
                if root == path {
                    return Some(label.clone());
                }
            }
            drop(guard);

            if state.has_pending_workspace(path) {
                return Some(label.clone());
            }
        }
        None
    }

    /// The workspace root of an open (or opening) window that contains
    /// `file`, the deepest one when several do. A file opened on its own goes
    /// to that window as a tab instead of opening its folder again.
    pub fn find_containing_workspace(&self, file: &Path) -> Option<PathBuf> {
        let map = self.windows.read();
        let mut best: Option<PathBuf> = None;
        let mut consider = |root: &Path| {
            if file.starts_with(root)
                && best
                    .as_deref()
                    .is_none_or(|b| root.components().count() > b.components().count())
            {
                best = Some(root.to_path_buf());
            }
        };
        for state in map.values() {
            if let Some(root) = state.workspace_root.read().as_deref() {
                consider(root);
            }
            for workspace in state.pending_workspaces() {
                consider(&workspace);
            }
        }
        best
    }

    /// A window whose virtual workspace (held or pending) is exactly
    /// `files`, in any order, and has the name `name` when one is given.
    /// Repeating the same `writer a.md b.md` brings that window forward
    /// instead of opening another.
    pub fn find_virtual_with_files(&self, files: &[PathBuf], name: Option<&str>) -> Option<String> {
        let wanted: HashSet<&PathBuf> = files.iter().collect();
        let map = self.windows.read();
        map.iter().find_map(|(label, state)| {
            let set = state.virtual_file_set()?;
            let same_name = name.is_none_or(|name| state.virtual_name().as_deref() == Some(name));
            (same_name && set.iter().collect::<HashSet<_>>() == wanted).then(|| label.clone())
        })
    }

    /// A window whose virtual workspace (held or pending) is backed by the
    /// manifest at `path`.
    pub fn find_virtual_by_manifest(&self, path: &Path) -> Option<String> {
        let map = self.windows.read();
        map.iter()
            .find(|(_, state)| {
                let held = state
                    .virtual_files
                    .read()
                    .as_ref()
                    .is_some_and(|workspace| workspace.manifest == path);
                let pending = |payload: &PendingOpenPayload| {
                    payload
                        .manifest
                        .as_deref()
                        .is_some_and(|m| Path::new(m) == path)
                };
                held || state.startup_open.lock().as_ref().is_some_and(pending)
                    || state.pending_open.lock().iter().any(pending)
            })
            .map(|(label, _)| label.clone())
    }

    /// Manifests backing the virtual workspaces open in any window.
    pub fn manifests_in_use(&self) -> HashSet<PathBuf> {
        self.windows
            .read()
            .values()
            .filter_map(|state| {
                state
                    .virtual_files
                    .read()
                    .as_ref()
                    .map(|workspace| workspace.manifest.clone())
            })
            .collect()
    }

    /// A window whose virtual workspace lists a folder holding `file`.
    pub fn find_virtual_containing(&self, file: &Path) -> Option<String> {
        let map = self.windows.read();
        map.iter()
            .find(|(_, state)| {
                state
                    .virtual_files
                    .read()
                    .as_ref()
                    .is_some_and(|workspace| workspace.folder_containing(file).is_some())
            })
            .map(|(label, _)| label.clone())
    }

    /// The window whose virtual workspace (held or pending) is named `name`.
    pub fn find_virtual_by_name(&self, name: &str) -> Option<String> {
        let map = self.windows.read();
        map.iter()
            .find(|(_, state)| state.virtual_name().as_deref() == Some(name))
            .map(|(label, _)| label.clone())
    }

    /// Record that `label` was focused (or just created), for
    /// [`Self::most_recent`].
    pub fn note_focused(&self, label: &str) {
        let mut order = self.focus_order.lock();
        order.retain(|l| l != label);
        order.push(label.to_string());
    }

    /// The most recently focused window matching `pred`.
    pub fn most_recent(&self, pred: impl Fn(&WorkspaceState) -> bool) -> Option<String> {
        let order = self.focus_order.lock().clone();
        let map = self.windows.read();
        order
            .iter()
            .rev()
            .find(|label| map.get(*label).is_some_and(|state| pred(state)))
            .cloned()
    }

    /// Snapshot of all known window labels. Used by startup code to emit
    /// broadcast-style events without hard-coding labels.
    pub fn labels(&self) -> Vec<String> {
        self.windows.read().keys().cloned().collect()
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}

/// Registers all ancestor directories of a file path into the set.
/// Short-circuits when hitting a directory already in the set (its ancestors are too).
pub fn register_ancestors(dirs: &mut HashSet<PathBuf>, file_path: &Path, root: &Path) {
    let mut dir = file_path.parent();
    while let Some(d) = dir {
        if !dirs.insert(d.to_path_buf()) {
            break;
        }
        if d == root {
            break;
        }
        dir = d.parent();
    }
}

/// Rebuild dirs_with_markdown from the full file index.
pub fn rebuild_dirs_from_index(files: &[IndexedFile], root: &Path) -> HashSet<PathBuf> {
    let mut dirs = HashSet::with_capacity(files.len());
    for file in files {
        register_ancestors(&mut dirs, &file.path, root);
    }
    dirs
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn find_containing_workspace_picks_the_deepest_open_or_pending_root() {
        let app_state = AppState::new();
        let outer = app_state.get_or_create("outer");
        *outer.workspace_root.write() = Some(PathBuf::from("/notes"));
        let inner = app_state.get_or_create("inner");
        inner.set_startup_open(PendingOpenPayload {
            workspace: Some("/notes/work".into()),
            file: None,
            ..Default::default()
        });

        let find = |p: &str| app_state.find_containing_workspace(Path::new(p));
        assert_eq!(find("/notes/work/a.md"), Some(PathBuf::from("/notes/work")));
        assert_eq!(find("/notes/b.md"), Some(PathBuf::from("/notes")));
        assert_eq!(find("/notes-other/c.md"), None);
    }

    #[test]
    fn find_by_workspace_matches_startup_open() {
        let app_state = AppState::new();
        let window_state = app_state.get_or_create("startup-window");
        window_state.set_startup_open(PendingOpenPayload {
            workspace: Some("/tmp/workspace".to_string()),
            file: None,
            ..Default::default()
        });

        assert_eq!(
            app_state.find_by_workspace(Path::new("/tmp/workspace")),
            Some("startup-window".to_string())
        );
    }

    #[test]
    fn find_by_workspace_matches_pending_open() {
        let app_state = AppState::new();
        let window_state = app_state.get_or_create("pending-window");
        window_state.push_pending_open(PendingOpenPayload {
            workspace: Some("/tmp/workspace".to_string()),
            file: None,
            ..Default::default()
        });

        assert_eq!(
            app_state.find_by_workspace(Path::new("/tmp/workspace")),
            Some("pending-window".to_string())
        );
    }

    #[test]
    fn find_virtual_with_files_matches_hosted_and_pending_sets_in_any_order() {
        let app_state = AppState::new();
        let hosting = app_state.get_or_create("hosting");
        *hosting.virtual_files.write() = Some(VirtualWorkspace {
            id: "v1".into(),
            name: Some("Review".into()),
            files: vec![PathBuf::from("/n/a.md"), PathBuf::from("/n/b.md")],
            folders: vec![],
            ..Default::default()
        });
        let pending = app_state.get_or_create("pending");
        pending.set_startup_open(PendingOpenPayload::virtual_files(
            vec!["/n/c.md".into()],
            vec![],
            None,
        ));

        let find = |files: &[&str]| {
            let files: Vec<PathBuf> = files.iter().map(PathBuf::from).collect();
            app_state.find_virtual_with_files(&files, None)
        };
        assert_eq!(find(&["/n/b.md", "/n/a.md"]).as_deref(), Some("hosting"));
        assert_eq!(find(&["/n/c.md"]).as_deref(), Some("pending"));
        assert_eq!(find(&["/n/a.md"]), None);

        let files = [PathBuf::from("/n/a.md"), PathBuf::from("/n/b.md")];
        assert_eq!(
            app_state
                .find_virtual_with_files(&files, Some("Review"))
                .as_deref(),
            Some("hosting")
        );
        assert_eq!(
            app_state.find_virtual_with_files(&files, Some("Other")),
            None
        );
    }

    #[test]
    fn find_virtual_by_manifest_matches_held_and_pending_manifests() {
        let app_state = AppState::new();
        let held = app_state.get_or_create("held");
        *held.virtual_files.write() = Some(VirtualWorkspace {
            manifest: PathBuf::from("/n/a.writerspace"),
            ..Default::default()
        });
        let pending = app_state.get_or_create("pending");
        pending.set_startup_open(PendingOpenPayload {
            manifest: Some("/n/b.writerspace".into()),
            ..Default::default()
        });
        let find = |p: &str| app_state.find_virtual_by_manifest(Path::new(p));
        assert_eq!(find("/n/a.writerspace").as_deref(), Some("held"));
        assert_eq!(find("/n/b.writerspace").as_deref(), Some("pending"));
        assert_eq!(find("/n/c.writerspace"), None);
        assert!(app_state
            .manifests_in_use()
            .contains(Path::new("/n/a.writerspace")));
    }

    #[test]
    fn find_virtual_by_name_matches_held_and_pending_names() {
        let app_state = AppState::new();
        let held = app_state.get_or_create("held");
        *held.virtual_files.write() = Some(VirtualWorkspace {
            id: "v1".into(),
            name: Some("Review".into()),
            files: vec![PathBuf::from("/n/a.md")],
            folders: vec![],
            ..Default::default()
        });
        let pending = app_state.get_or_create("pending");
        pending.set_startup_open(PendingOpenPayload::virtual_files(
            vec!["/n/b.md".into()],
            vec![],
            Some("Research".into()),
        ));
        assert_eq!(
            app_state.find_virtual_by_name("Review").as_deref(),
            Some("held")
        );
        assert_eq!(
            app_state.find_virtual_by_name("Research").as_deref(),
            Some("pending")
        );
        assert_eq!(app_state.find_virtual_by_name("Nope"), None);
    }

    #[test]
    fn most_recent_follows_focus_order_and_forgets_closed_windows() {
        let app_state = AppState::new();
        for label in ["a", "b", "c"] {
            app_state.get_or_create(label);
            app_state.note_focused(label);
        }
        app_state.note_focused("a");
        assert_eq!(app_state.most_recent(|_| true).as_deref(), Some("a"));
        app_state.remove("a");
        assert_eq!(app_state.most_recent(|_| true).as_deref(), Some("c"));
    }

    #[test]
    fn settled_empty_window_is_one_with_nothing_held_or_queued() {
        let state = WorkspaceState::default();
        assert!(
            !state.is_settled_empty(),
            "not settled before startup is read"
        );
        state.take_startup_open();
        assert!(state.is_settled_empty());
        state.push_pending_open(PendingOpenPayload::virtual_files(
            vec!["/n/a.md".into()],
            vec![],
            None,
        ));
        assert!(!state.is_settled_empty());
    }

    #[test]
    fn pending_open_preserves_distinct_payloads_in_order() {
        let window_state = WorkspaceState::default();
        let first = PendingOpenPayload {
            workspace: Some("/tmp/workspace-a".to_string()),
            file: Some("/tmp/workspace-a/a.md".to_string()),
            ..Default::default()
        };
        let second = PendingOpenPayload {
            workspace: Some("/tmp/workspace-b".to_string()),
            file: Some("/tmp/workspace-b/b.md".to_string()),
            ..Default::default()
        };

        window_state.push_pending_open(first.clone());
        window_state.push_pending_open(second.clone());

        assert_eq!(window_state.pop_pending_open(), Some(first));
        assert_eq!(window_state.pop_pending_open(), Some(second));
        assert_eq!(window_state.pop_pending_open(), None);
    }

    #[test]
    fn pending_open_dedupes_repeated_tail_payload() {
        let window_state = WorkspaceState::default();
        let payload = PendingOpenPayload {
            workspace: Some("/tmp/workspace".to_string()),
            file: Some("/tmp/workspace/a.md".to_string()),
            ..Default::default()
        };

        window_state.push_pending_open(payload.clone());
        window_state.push_pending_open(payload.clone());

        assert_eq!(window_state.pop_pending_open(), Some(payload));
        assert_eq!(window_state.pop_pending_open(), None);
    }

    #[test]
    fn startup_open_cannot_be_seeded_after_take() {
        let window_state = WorkspaceState::default();
        assert_eq!(window_state.take_startup_open(), None);

        let payload = PendingOpenPayload {
            workspace: Some("/tmp/workspace".to_string()),
            file: None,
            ..Default::default()
        };

        assert_eq!(
            window_state.try_set_startup_open(payload.clone()),
            Err(payload)
        );
    }

    #[test]
    fn startup_open_try_seed_preserves_existing_payload() {
        let window_state = WorkspaceState::default();
        let first = PendingOpenPayload {
            workspace: Some("/tmp/workspace-a".to_string()),
            file: None,
            ..Default::default()
        };
        let second = PendingOpenPayload {
            workspace: Some("/tmp/workspace-b".to_string()),
            file: None,
            ..Default::default()
        };

        window_state.set_startup_open(first.clone());

        assert_eq!(
            window_state.try_set_startup_open(second.clone()),
            Err(second)
        );
        assert_eq!(window_state.take_startup_open(), Some(first));
    }

    #[test]
    fn guarded_workspace_snapshot_rejects_stale_callbacks_and_holds_read_guard() {
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let state = WorkspaceState::default();
        let first_root = first.path().canonicalize().unwrap();
        let first_epoch = state.replace_workspace_root(first_root.clone());

        let ran = std::cell::Cell::new(false);
        let result = state.with_workspace_snapshot(&first_root, first_epoch, || {
            ran.set(true);
            assert!(state.workspace_root.try_write().is_none());
            42
        });
        assert_eq!(result, Some(42));
        assert!(ran.get());

        state.replace_workspace_root(second.path().canonicalize().unwrap());
        ran.set(false);
        assert_eq!(
            state.with_workspace_snapshot(&first_root, first_epoch, || ran.set(true)),
            None
        );
        assert!(!ran.get());

        state.replace_workspace_root(first_root.clone());
        assert_eq!(
            state.with_workspace_snapshot(&first_root, first_epoch, || ran.set(true)),
            None
        );
        assert!(!ran.get());
    }

    #[test]
    fn close_workspace_invalidates_the_snapshot_and_rejects_stale_roots() {
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let first_root = first.path().canonicalize().unwrap();
        let second_root = second.path().canonicalize().unwrap();
        let state = WorkspaceState::default();
        let (first_epoch, _, _) = state.transition_to_workspace(first_root.clone());
        state.dirs_with_markdown.write().insert(first_root.clone());
        state.index_ready.store(true, Ordering::SeqCst);
        state
            .recent_writes
            .write()
            .insert(first_root.join("old.md"), Instant::now());

        state.clear_workspace_if_current(&first_root).unwrap();
        assert!(state.workspace_snapshot().is_none());
        assert!(state.dirs_with_markdown.read().is_empty());
        assert!(!state.index_ready.load(Ordering::SeqCst));
        assert!(state.recent_writes.read().is_empty());
        assert!(state.workspace_ignore.read().is_none());
        assert!(state
            .with_workspace_snapshot(&first_root, first_epoch, || ())
            .is_none());

        state.transition_to_workspace(second_root.clone());
        assert!(state.workspace_ignore.read().is_some());
        assert!(state.clear_workspace_if_current(&first_root).is_err());
        assert_eq!(
            state.workspace_snapshot().map(|(root, _)| root),
            Some(second_root)
        );
    }
}
