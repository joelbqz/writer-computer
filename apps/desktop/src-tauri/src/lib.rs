mod commands;
mod config;
#[cfg(target_os = "macos")]
mod dock_menu;
mod error;
mod ignore;
#[cfg(target_os = "macos")]
mod macos;
mod manifest;
mod markdown;
pub mod open_target;
mod state;
mod telemetry;
#[cfg(desktop)]
mod updater;
mod watcher;
pub mod writer_cli;

use commands::settings::init_window_settings;
use error::AppError;
use open_target::resolve_path;
pub use open_target::PendingOpenPayload;
use state::AppState;
use std::path::{Path, PathBuf};
#[cfg(target_os = "macos")]
use tauri::menu::MenuItem;
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
#[cfg(target_os = "macos")]
use tauri::RunEvent;
use tauri::{DragDropEvent, Emitter, Manager, PhysicalPosition, WebviewWindow, WindowEvent};

#[cfg(target_os = "macos")]
const CLI_MENU_INSTALL_LABEL: &str = "Install 'writer' Command Line Tool…";
#[cfg(target_os = "macos")]
const CLI_MENU_UNINSTALL_LABEL: &str = "Uninstall 'writer' Command Line Tool…";

#[cfg(target_os = "macos")]
struct CliMenuItem(MenuItem<tauri::Wry>);

pub(crate) const MAIN_WINDOW_LABEL: &str = "main";

/// How a set of markdown files was opened (`SPECs/virtual-workspaces-spec.md`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenMode {
    /// Finder, the Dock, a drop, an in-app open, `writer --add`: files join
    /// the virtual workspace that's open.
    Add,
    /// `writer a.md b.md` (people and agents): a new virtual workspace with
    /// exactly these files.
    New,
}

/// Paths opened together, split into folders and markdown files. Anything
/// else is skipped.
#[derive(Debug, Default, PartialEq, Eq)]
struct OpenRequest {
    folders: Vec<String>,
    files: Vec<String>,
    /// `.writerspace` files: each opens as its own virtual workspace.
    manifests: Vec<String>,
    /// `writer --name`: names a new virtual workspace, or with `--add`
    /// picks the one to add to.
    name: Option<String>,
    /// Came from the `writer` command (a `writer://open` link, or argv with
    /// `--new` / `--add`) rather than a file manager.
    cli: bool,
}

impl OpenRequest {
    /// Folders join a virtual workspace, instead of each opening as a folder
    /// workspace, when the `writer` command groups them: with `--add`, with
    /// `--name`, or mixed with files in one call.
    fn groups_folders(&self, mode: OpenMode) -> bool {
        self.cli && (mode == OpenMode::Add || self.name.is_some() || !self.files.is_empty())
    }
}

fn classify_paths<P: AsRef<Path>>(paths: impl IntoIterator<Item = P>) -> OpenRequest {
    let mut request = OpenRequest::default();
    for path in paths {
        let Some(payload) = resolve_path(path.as_ref()) else {
            continue;
        };
        match (payload.workspace, payload.file, payload.manifest) {
            (Some(folder), _, _) if !request.folders.contains(&folder) => {
                request.folders.push(folder)
            }
            (None, Some(file), _) if !request.files.contains(&file) => request.files.push(file),
            (None, None, Some(manifest)) if !request.manifests.contains(&manifest) => {
                request.manifests.push(manifest)
            }
            _ => {}
        }
    }
    request
}

/// Parse `writer` arguments as they reach the app: `--new` / `--add`, then
/// paths. Without a flag (a file manager's Open With) files join the open
/// virtual workspace and folders open on their own.
fn parse_open_args(args: &[String]) -> (OpenMode, OpenRequest) {
    let mut mode = OpenMode::Add;
    let mut cli = false;
    let mut paths = Vec::new();
    let mut name = None;
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--new" => (mode, cli) = (OpenMode::New, true),
            "--add" => (mode, cli) = (OpenMode::Add, true),
            "--name" => name = args.next().cloned(),
            _ if arg.starts_with("--name=") => name = Some(arg["--name=".len()..].to_string()),
            _ if arg.starts_with('-') => {}
            _ => paths.push(PathBuf::from(arg)),
        }
    }
    let mut request = classify_paths(paths);
    request.name = clean_name(name);
    request.cli = cli;
    (mode, request)
}

/// A workspace name, trimmed; `None` when empty.
fn clean_name(name: Option<String>) -> Option<String> {
    name.map(|name| name.trim().to_string())
        .filter(|name| !name.is_empty())
}

/// Parse a `writer://open?mode=new&path=…&path=…` link, which macOS
/// `writer` uses because `open -a Writer <file>` can't be told apart from a
/// Finder open.
#[cfg(target_os = "macos")]
fn parse_open_url(url: &tauri::Url) -> Option<(OpenMode, OpenRequest)> {
    if url.scheme() != "writer" || url.host_str() != Some("open") {
        return None;
    }
    let mut mode = OpenMode::New;
    let mut paths = Vec::new();
    let mut name = None;
    for (key, value) in url.query_pairs() {
        match (key.as_ref(), value.as_ref()) {
            ("mode", "add") => mode = OpenMode::Add,
            ("mode", _) => mode = OpenMode::New,
            ("path", path) => paths.push(PathBuf::from(path)),
            ("name", value) => name = Some(value.to_string()),
            _ => {}
        }
    }
    let mut request = classify_paths(paths);
    request.name = clean_name(name);
    request.cli = true;
    Some((mode, request))
}

/// Hand an open to a window: through its startup slot if it hasn't read it
/// yet (it is still starting and will show itself), else through its
/// pending queue, bringing it forward.
fn deliver_open(app: &tauri::AppHandle, label: &str, payload: PendingOpenPayload) {
    let state = app.state::<AppState>().get_or_create(label);
    if let Err(payload) = state.try_set_startup_open(payload) {
        queue_open_event(app, label, payload);
        if let Some(window) = app.get_webview_window(label) {
            reveal_window(&window);
        }
    }
}

/// The window that should take files opened as a virtual workspace, if an
/// existing one should: the window they were dropped or opened in when it
/// holds a virtual workspace (Add) or nothing; else the most recently
/// focused virtual workspace window (Add); else the main window while it is
/// still starting (a cold launch by opening files); else an empty window.
fn pick_virtual_target(
    app: &tauri::AppHandle,
    mode: OpenMode,
    origin: Option<&str>,
) -> Option<String> {
    let app_state = app.state::<AppState>();
    let joins = |state: &state::WorkspaceState| {
        (mode == OpenMode::Add && state.virtual_file_set().is_some()) || state.is_settled_empty()
    };
    if let Some(label) = origin {
        if app_state.get(label).is_some_and(|state| joins(&state)) {
            return Some(label.to_string());
        }
    }
    if mode == OpenMode::Add {
        if let Some(label) = app_state.most_recent(|state| state.virtual_file_set().is_some()) {
            return Some(label);
        }
    }
    let main = app_state.get_or_create(MAIN_WINDOW_LABEL);
    if !main
        .startup_open_taken
        .load(std::sync::atomic::Ordering::Acquire)
        && main.startup_open.lock().is_none()
    {
        return Some(MAIN_WINDOW_LABEL.to_string());
    }
    app_state.most_recent(|state| state.is_settled_empty())
}

/// Route markdown files and folders opened together as a virtual workspace
/// (see [`OpenMode`]). `origin` is the window they were dropped or opened
/// in, if any. `name` (`writer --name`) names a new virtual workspace; with
/// [`OpenMode::Add`] it picks the one to add to, starting it when no window
/// has that name.
pub(crate) fn route_files(
    app: &tauri::AppHandle,
    files: Vec<String>,
    folders: Vec<String>,
    mode: OpenMode,
    origin: Option<&str>,
    name: Option<String>,
) {
    if files.is_empty() && folders.is_empty() {
        return;
    }
    let app_state = app.state::<AppState>();

    // Adding by name: the named set gets everything, even files inside an
    // open folder, since the caller asked for that set explicitly.
    if let (OpenMode::Add, Some(name)) = (mode, &name) {
        match app_state.find_virtual_by_name(name) {
            Some(label) => deliver_open(
                app,
                &label,
                PendingOpenPayload::virtual_files(files, folders, Some(name.clone())),
            ),
            None => {
                if let Err(err) = open_virtual_window(app, files, folders, Some(name.clone())) {
                    eprintln!("failed to open a virtual workspace window: {err:?}");
                }
            }
        }
        return;
    }

    let mut rest = Vec::new();
    match mode {
        OpenMode::New => {
            let set: Vec<PathBuf> = files.iter().chain(&folders).map(PathBuf::from).collect();
            if let Some(label) = app_state.find_virtual_with_files(&set, name.as_deref()) {
                if let Some(window) = app.get_webview_window(&label) {
                    reveal_window(&window);
                }
                return;
            }
            rest = files;
        }
        OpenMode::Add => {
            for file in files {
                let path = Path::new(&file);
                // A file inside an open folder window becomes a tab there; one
                // inside a virtual workspace's listed folder opens in that
                // window.
                if let Some((label, root)) = app_state
                    .find_containing_workspace(path)
                    .and_then(|root| Some((app_state.find_by_workspace(&root)?, root)))
                {
                    deliver_open(
                        app,
                        &label,
                        PendingOpenPayload::folder(root.to_string_lossy().into_owned(), Some(file)),
                    );
                } else if let Some(label) = app_state.find_virtual_containing(path) {
                    deliver_open(
                        app,
                        &label,
                        PendingOpenPayload::virtual_files(vec![file], Vec::new(), None),
                    );
                } else {
                    rest.push(file);
                }
            }
        }
    }
    if rest.is_empty() && folders.is_empty() {
        return;
    }
    match pick_virtual_target(app, mode, origin) {
        Some(label) => deliver_open(
            app,
            &label,
            PendingOpenPayload::virtual_files(rest, folders, name),
        ),
        None => {
            if let Err(err) = open_virtual_window(app, rest, folders, name) {
                eprintln!("failed to open a virtual workspace window: {err:?}");
            }
        }
    }
}

/// Open a `.writerspace` file: bring forward the window that already has
/// it, else open it in an empty window (`origin`, the main window while it
/// starts, or another empty one), else in a new window.
pub(crate) fn route_manifest(app: &tauri::AppHandle, manifest: String, origin: Option<&str>) {
    let app_state = app.state::<AppState>();
    if let Some(label) = app_state.find_virtual_by_manifest(Path::new(&manifest)) {
        if let Some(window) = app.get_webview_window(&label) {
            reveal_window(&window);
        }
        return;
    }
    let payload = PendingOpenPayload {
        manifest: Some(manifest),
        ..PendingOpenPayload::default()
    };
    match pick_virtual_target(app, OpenMode::New, origin) {
        Some(label) => deliver_open(app, &label, payload),
        None => {
            if let Err(err) = open_virtual_window_with(app, payload) {
                eprintln!("failed to open a workspace file: {err:?}");
            }
        }
    }
}

/// Route a folder opened from outside the app (Finder, the Dock, a
/// `writer` link): the window that has it, else the main window while it
/// starts or sits hidden, else a new window.
fn route_folder(app: &tauri::AppHandle, workspace: String) {
    let app_state = app.state::<AppState>();
    if let Some(label) = app_state.find_by_workspace(Path::new(&workspace)) {
        deliver_open(app, &label, PendingOpenPayload::folder(workspace, None));
        return;
    }
    let main_state = app_state.get_or_create(MAIN_WINDOW_LABEL);
    if let Err(payload) =
        main_state.try_set_startup_open(PendingOpenPayload::folder(workspace.clone(), None))
    {
        let main_visible = app
            .get_webview_window(MAIN_WINDOW_LABEL)
            .is_some_and(|window| window.is_visible().unwrap_or(false));
        if main_visible {
            // Keep what the visible main window shows; the folder gets its
            // own window.
            if let Err(err) = open_new_workspace_window(app, workspace, None) {
                eprintln!("failed to open a workspace window: {err:?}");
            }
        } else {
            // Startup state was read but the hidden main window is still
            // hydrating: let its startup drainer take the open.
            queue_open_event(app, MAIN_WINDOW_LABEL, payload);
        }
    }
}

/// Open a request that came from outside any window.
fn route_request(app: &tauri::AppHandle, mode: OpenMode, request: OpenRequest) {
    for manifest in &request.manifests {
        route_manifest(app, manifest.clone(), None);
    }
    if request.groups_folders(mode) {
        route_files(
            app,
            request.files,
            request.folders,
            mode,
            None,
            request.name,
        );
        return;
    }
    for folder in request.folders {
        route_folder(app, folder);
    }
    route_files(app, request.files, Vec::new(), mode, None, request.name);
}
/// Push an open payload into the target window's pending-open queue and emit
/// the notification so the frontend in that window drains it. Events are
/// routed via `emit_to` so a drop onto window A never triggers window B.
fn queue_open_event(app: &tauri::AppHandle, label: &str, payload: PendingOpenPayload) {
    if let Some(state) = app.state::<AppState>().get(label) {
        state.push_pending_open(payload.clone());
    }
    let _ = app.emit_to(label, "open:from-drop", payload);
}

/// Show a window and bring it forward. `set_focus` alone does nothing for a
/// window the user hid with the last Cmd+W, so every "focus the existing
/// window" path goes through here.
fn reveal_window(window: &WebviewWindow) {
    let _ = window.show();
    let _ = window.set_focus();
}

/// Wire up per-window event handlers: drag-drop routes to the window's own
/// pending-open queue, a close request on the main window hides it instead
/// of destroying it (destroying the last window would quit the app; hiding
/// keeps its state so a Dock click brings it straight back), and the destroy
/// event tears down the window's `WorkspaceState` (which drops the watcher,
/// stopping FSEvents / inotify subscriptions).
fn attach_window_handlers(app: &tauri::AppHandle, window: &WebviewWindow) {
    let label = window.label().to_string();
    let handle = app.clone();
    #[cfg(target_os = "macos")]
    let this_window = window.clone();
    window.on_window_event(move |event| match event {
        // macOS only: elsewhere there is no Dock to bring a hidden window
        // back, so a close must stay a close.
        #[cfg(target_os = "macos")]
        WindowEvent::CloseRequested { api, .. } if label == MAIN_WINDOW_LABEL => {
            api.prevent_close();
            let _ = this_window.hide();
        }
        WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) => {
            let request = classify_paths(paths);
            let holds_virtual = handle
                .state::<AppState>()
                .get(&label)
                .is_some_and(|state| state.virtual_files.read().is_some());
            for manifest in &request.manifests {
                route_manifest(&handle, manifest.clone(), Some(&label));
            }
            if holds_virtual {
                // Everything dropped on a virtual workspace joins it.
                route_files(
                    &handle,
                    request.files,
                    request.folders,
                    OpenMode::Add,
                    Some(&label),
                    None,
                );
                return;
            }
            // A dropped folder goes to this window, which decides whether it
            // opens here or in a new window. Dropped files are routed like a
            // Finder open, starting with this window.
            if let Some(folder) = request.folders.into_iter().next() {
                queue_open_event(&handle, &label, PendingOpenPayload::folder(folder, None));
            }
            route_files(
                &handle,
                request.files,
                Vec::new(),
                OpenMode::Add,
                Some(&label),
                None,
            );
        }
        WindowEvent::Focused(true) => {
            handle.state::<AppState>().note_focused(&label);
        }
        WindowEvent::Destroyed => {
            // Remove the state; the `WorkspaceState`'s `RecommendedWatcher`
            // drops on the last `Arc` release, unregistering FSEvents/inotify.
            handle.state::<AppState>().remove(&label);
        }
        _ => {}
    });
}

/// Open a new `WebviewWindow` inside this process for the given workspace.
/// Used by the `open_workspace_in_new_window` IPC and by the
/// single-instance plugin when a second Writer launch arrives with a path.
///
/// If any existing window already hosts `workspace_path`, focus it rather
/// than building a duplicate — the spec states each workspace gets at most
/// one window at a time.
pub(crate) fn open_new_workspace_window(
    app: &tauri::AppHandle,
    workspace_path: String,
    file: Option<String>,
) -> Result<(), AppError> {
    let raw_workspace = PathBuf::from(&workspace_path);
    if !raw_workspace.exists() || !raw_workspace.is_dir() {
        return Err(AppError::NotFound(workspace_path));
    }

    // Canonicalize before lookup and pending-open queueing so aliased paths
    // (`/var/foo` vs. `/private/var/foo`, symlinked workspaces) don't spawn
    // duplicate windows and the watcher's canonical workspace_root matches
    // the pending-open record.
    let workspace = raw_workspace
        .canonicalize()
        .map_err(|e| AppError::Io(e.to_string()))?;
    let workspace_str = workspace.to_string_lossy().to_string();

    if let Some(existing_label) = app.state::<AppState>().find_by_workspace(&workspace) {
        if let Some(window) = app.get_webview_window(&existing_label) {
            reveal_window(&window);
            queue_open_event(
                app,
                &existing_label,
                PendingOpenPayload::folder(workspace_str, file),
            );
            return Ok(());
        }
    }

    let label = format!("w-{}", uuid::Uuid::new_v4().simple());
    let state = app.state::<AppState>().get_or_create(&label);
    init_window_settings(app, &state)?;
    state.set_startup_open(PendingOpenPayload::folder(workspace_str, file));

    build_secondary_window(app, label)
}

/// Open a new window holding a virtual workspace of `files`, optionally named.
pub(crate) fn open_virtual_window(
    app: &tauri::AppHandle,
    files: Vec<String>,
    folders: Vec<String>,
    name: Option<String>,
) -> Result<(), AppError> {
    open_virtual_window_with(app, PendingOpenPayload::virtual_files(files, folders, name))
}

/// Open a new window that starts on `payload`, a virtual workspace open.
fn open_virtual_window_with(
    app: &tauri::AppHandle,
    payload: PendingOpenPayload,
) -> Result<(), AppError> {
    let label = format!("w-{}", uuid::Uuid::new_v4().simple());
    let app_state = app.state::<AppState>();
    let state = app_state.get_or_create(&label);
    init_window_settings(app, &state)?;
    state.set_startup_open(payload);
    // Count it as the most recent window now, so files opened before it
    // first gets focus (quick successive `writer --add`) join it.
    app_state.note_focused(&label);
    build_secondary_window(app, label)
}

/// Build a secondary `WebviewWindow` whose `WorkspaceState` has already been
/// seeded with a startup-open payload. Shared by folder and virtual
/// workspace window creation.
fn build_secondary_window(app: &tauri::AppHandle, label: String) -> Result<(), AppError> {
    // Clone the main window's config (titlebar overlay, traffic-light
    // position, transparency, hudWindow vibrancy, `visible: false`) so
    // secondary windows look and animate identically. Rewrite the label,
    // strip `center` so subsequent windows aren't stacked directly on top
    // of the previous one.
    let window_config = app
        .config()
        .app
        .windows
        .first()
        .cloned()
        .ok_or_else(|| AppError::Io("no window config in tauri.conf.json".into()));
    let mut window_config = match window_config {
        Ok(c) => c,
        Err(e) => {
            app.state::<AppState>().remove(&label);
            return Err(e);
        }
    };
    window_config.label = label.clone();
    window_config.center = false;

    let window = (|| -> Result<WebviewWindow, AppError> {
        tauri::WebviewWindowBuilder::from_config(app, &window_config)
            .map_err(|e| AppError::Io(e.to_string()))?
            .build()
            .map_err(|e| AppError::Io(e.to_string()))
    })();

    let window = match window {
        Ok(w) => w,
        Err(e) => {
            // Prevent an orphaned `WorkspaceState` from lingering in the
            // registry for a window that never opened (so `Destroyed` never
            // fires). Drops the watcher (none yet) and reclaims memory.
            app.state::<AppState>().remove(&label);
            return Err(e);
        }
    };

    attach_window_handlers(app, &window);
    position_new_window(app, &window);

    Ok(())
}

/// Place a freshly built secondary window at a random on-screen position so
/// multiple open windows don't stack on top of each other — scattering them
/// makes it obvious that more than one window is open. Each window gets a
/// random `(x, y)` inside the target monitor's work area (the screen minus the
/// menu bar / dock), clamped so the whole window stays visible. Runs while the
/// window is still `visible: false`, so there's no visible jump when it's shown.
///
/// Fail-soft: any missing monitor info or platform error leaves the window at
/// its OS-default position — a positioning hiccup must never stop a window from
/// opening.
fn position_new_window(app: &tauri::AppHandle, window: &WebviewWindow) {
    // Prefer the monitor under the cursor (where the user is working), then the
    // window's own monitor, then the primary monitor.
    let monitor = app
        .cursor_position()
        .ok()
        .and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten())
        .or_else(|| window.current_monitor().ok().flatten())
        .or_else(|| window.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else { return };
    let Ok(win_size) = window.outer_size() else {
        return;
    };

    let area = monitor.work_area();
    // Span of valid top-left positions that keep the whole window inside the
    // work area. `saturating_sub` guards a window larger than the work area
    // (span collapses to 0 → pinned to the work-area origin).
    let span_x = area.size.width.saturating_sub(win_size.width) as f64;
    let span_y = area.size.height.saturating_sub(win_size.height) as f64;

    // Two random fractions in [0, 1] from a fresh v4 UUID's bytes — `uuid` is
    // already a dependency, so no extra crate just for randomness.
    let bytes = uuid::Uuid::new_v4().into_bytes();
    let frac_x = bytes[0] as f64 / u8::MAX as f64;
    let frac_y = bytes[1] as f64 / u8::MAX as f64;

    let x = area.position.x + (span_x * frac_x).round() as i32;
    let y = area.position.y + (span_y * frac_y).round() as i32;

    let _ = window.set_position(PhysicalPosition::new(x, y));
}

/// Build the native menu bar and wire updater menu events. macOS only needs a
/// menu at all because of the auto-updater; the rest of the items are standard
/// predefined actions so nothing has to be rewired on the frontend.
#[cfg(desktop)]
fn install_app_menu(
    app: &tauri::AppHandle,
    app_data_dir: PathBuf,
) -> Result<(), Box<dyn std::error::Error>> {
    let check_item = MenuItemBuilder::with_id("updater.check", "Check for Updates…").build(app)?;

    let preferences_item = MenuItemBuilder::with_id("preferences.open", "Preferences…")
        .accelerator("CmdOrCtrl+,")
        .build(app)?;

    #[cfg(target_os = "macos")]
    let cli_item = MenuItemBuilder::with_id("cli.toggle", CLI_MENU_INSTALL_LABEL).build(app)?;

    let app_submenu = {
        let b = SubmenuBuilder::new(app, "Writer")
            .item(&PredefinedMenuItem::about(app, Some("About Writer"), None)?)
            .separator()
            .item(&check_item)
            .separator()
            .item(&preferences_item);
        #[cfg(target_os = "macos")]
        let b = b.item(&cli_item);
        b.separator()
            .item(&PredefinedMenuItem::services(app, None)?)
            .separator()
            .item(&PredefinedMenuItem::hide(app, None)?)
            .item(&PredefinedMenuItem::hide_others(app, None)?)
            .item(&PredefinedMenuItem::show_all(app, None)?)
            .separator()
            .item(&PredefinedMenuItem::quit(app, None)?)
            .build()?
    };

    let edit_submenu = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;

    let window_submenu = SubmenuBuilder::new(app, "Window")
        .minimize()
        .item(&PredefinedMenuItem::fullscreen(app, None)?)
        .item(&PredefinedMenuItem::close_window(app, None)?)
        .build()?;

    let menu = MenuBuilder::new(app)
        .item(&app_submenu)
        .item(&edit_submenu)
        .item(&window_submenu)
        .build()?;

    app.set_menu(menu)?;

    let menu_items = updater::UpdaterMenuItems { check: check_item };
    app.manage(updater::UpdaterManager::new(menu_items, app_data_dir));

    #[cfg(target_os = "macos")]
    {
        app.manage(CliMenuItem(cli_item));
        refresh_cli_menu(app);
    }

    app.on_menu_event(|app, event| match event.id().0.as_str() {
        "updater.check" => updater::start_check(app.clone(), true),
        "preferences.open" => {
            // Cmd+, has to work with every window hidden (the last Cmd+W
            // hides the main window), so bring the main window back to
            // receive it.
            let any_visible = app
                .webview_windows()
                .values()
                .any(|w| w.is_visible().unwrap_or(false));
            if !any_visible {
                if let Some(main) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                    reveal_window(&main);
                }
            }
            emit_to_focused_window(app, "menu:open-preferences")
        }
        #[cfg(target_os = "macos")]
        "cli.toggle" => run_cli_toggle(app.clone()),
        _ => {}
    });

    Ok(())
}

/// Send an event to whichever webview window currently has focus, scoped to
/// that window so other windows don't react. The native menu handler runs on
/// the `AppHandle` and isn't tied to a window, so we resolve the target here.
///
/// Fallback order if no window reports focus (focus race, platform error
/// from `is_focused`): the main window if visible, else any visible window.
/// `webview_windows()` returns a `HashMap` whose iteration order is
/// non-deterministic, so the explicit main-window preference matters.
fn emit_to_focused_window(app: &tauri::AppHandle, event: &str) {
    let windows = app.webview_windows();
    let target = windows
        .values()
        .find(|w| w.is_focused().unwrap_or(false))
        .or_else(|| {
            windows
                .get(MAIN_WINDOW_LABEL)
                .filter(|w| w.is_visible().unwrap_or(false))
        })
        .or_else(|| windows.values().find(|w| w.is_visible().unwrap_or(false)));
    if let Some(window) = target {
        let _ = app.emit_to(window.label(), event, ());
    }
}

#[cfg(target_os = "macos")]
fn refresh_cli_menu(app: &tauri::AppHandle) {
    let installed = commands::shell_install::cli_status(app.clone()).installed;
    let label = if installed {
        CLI_MENU_UNINSTALL_LABEL
    } else {
        CLI_MENU_INSTALL_LABEL
    };
    if let Some(item) = app.try_state::<CliMenuItem>() {
        let _ = item.0.set_text(label);
    }
}

#[cfg(target_os = "macos")]
fn run_cli_toggle(app: tauri::AppHandle) {
    if commands::shell_install::cli_status(app.clone()).installed {
        run_cli_uninstall(app);
    } else {
        run_cli_install(app);
    }
}

#[cfg(target_os = "macos")]
fn run_cli_install(app: tauri::AppHandle) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
    tauri::async_runtime::spawn_blocking(move || {
        match commands::shell_install::install_cli(app.clone()) {
            Ok(status) => {
                refresh_cli_menu(&app);
                app.dialog()
                    .message(format!(
                        "The `writer` command is now installed at {}.\n\nRun `writer .` from any terminal to open the current folder.",
                        status.target
                    ))
                    .kind(MessageDialogKind::Info)
                    .title("Writer CLI Installed")
                    .show(|_| {});
            }
            Err(err) => {
                app.dialog()
                    .message(format!("Could not install the writer command.\n\n{err}"))
                    .kind(MessageDialogKind::Error)
                    .title("Writer CLI")
                    .show(|_| {});
            }
        }
    });
}

#[cfg(target_os = "macos")]
fn run_cli_uninstall(app: tauri::AppHandle) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
    tauri::async_runtime::spawn_blocking(move || {
        match commands::shell_install::uninstall_cli(app.clone()) {
            Ok(status) => {
                refresh_cli_menu(&app);
                app.dialog()
                    .message(format!(
                        "The `writer` command has been removed from {}.",
                        status.target
                    ))
                    .kind(MessageDialogKind::Info)
                    .title("Writer CLI Removed")
                    .show(|_| {});
            }
            Err(err) => {
                app.dialog()
                    .message(format!("Could not remove the writer command.\n\n{err}"))
                    .kind(MessageDialogKind::Error)
                    .title("Writer CLI")
                    .show(|_| {});
            }
        }
    });
}

/// Handle a second Writer launch while one is already running. With
/// `tauri-plugin-single-instance` the OS routes the second process's argv
/// here via the existing process; we translate that into either opening a
/// new window for the argv path or surfacing the existing windows if the
/// user just re-launched the app without an argument.
fn handle_single_instance(app: &tauri::AppHandle, argv: Vec<String>) {
    let (mode, request) = parse_open_args(argv.get(1..).unwrap_or_default());
    if !request.folders.is_empty() || !request.files.is_empty() {
        route_request(app, mode, request);
        return;
    }
    // Re-launch with no path: bring an existing window forward.
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        reveal_window(&window);
        return;
    }
    // Fallback: focus any known window.
    if let Some(label) = app.state::<AppState>().labels().first() {
        if let Some(window) = app.get_webview_window(label) {
            reveal_window(&window);
        }
    }
}

/// Remember the main window's size, position and maximized state across
/// launches (issues #150, #163). The plugin saves on every move/resize and on
/// exit, and restores when the window is created, while it is still
/// `visible: false`, so it opens in place with no jump.
///
/// Scoped to the main window: secondary windows get random `w-<uuid>` labels
/// and are scattered by `position_new_window`, so tracking them would only
/// pile never-reused entries into the state file. `VISIBLE` is left out
/// because the frontend shows the window once it has hydrated, and restoring
/// "visible" would show it early. Full screen is left out too: entering a
/// full-screen Space for a hidden window at launch is not something to do
/// without the user asking.
fn window_state_plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    use tauri_plugin_window_state::StateFlags;
    tauri_plugin_window_state::Builder::new()
        .with_state_flags(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED)
        .with_filter(|label| label == MAIN_WINDOW_LABEL)
        .build()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            handle_single_instance(app, argv);
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(window_state_plugin());

    // Embed a W3C WebDriver server when built with `--features e2e` so the
    // local E2E suite can drive the WKWebView via `tauri-webdriver`. Never
    // enabled in release builds shipped to users.
    #[cfg(feature = "e2e")]
    let builder = builder.plugin(tauri_plugin_webdriver::init());

    builder
        .manage(AppState::new())
        .setup(|app| {
            // Initialize the main window's per-window state (settings layer,
            // pending-open queue). `get_or_create` lazily builds the
            // `WorkspaceState` for the `"main"` label.
            let main_state = app.state::<AppState>().get_or_create(MAIN_WINDOW_LABEL);
            init_window_settings(app.handle(), &main_state)?;

            // Telemetry reads its enabled/email values out of the settings
            // layer above, so it must come after `init_window_settings` and
            // before anything that can emit an event.
            {
                let (enabled, email) = main_state
                    .settings
                    .read()
                    .as_ref()
                    .map(telemetry::settings_snapshot)
                    .unwrap_or((false, None));
                telemetry::init(app.handle(), enabled, email);
                telemetry::report_app_opened();
            }

            // On macOS, opens arrive through RunEvent::Opened (Finder file
            // URLs, or the `writer://open` links the CLI sends), not argv. On
            // Linux/Windows they arrive through argv (or the single-instance
            // plugin).
            #[cfg(not(target_os = "macos"))]
            {
                let args: Vec<String> = std::env::args().skip(1).collect();
                let (mode, request) = parse_open_args(&args);
                route_request(app.handle(), mode, request);
            }

            #[cfg(desktop)]
            {
                let config_dir = app
                    .path()
                    .app_data_dir()
                    .expect("failed to get app data dir");
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
                install_app_menu(app.handle(), config_dir)?;
                #[cfg(target_os = "macos")]
                dock_menu::install(app.handle());

                // Kick off the launch check once the window is ready to show
                // any follow-up dialogs on top of a visible app.
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                    updater::start_check(handle.clone(), false);
                    updater::spawn_daily_check(handle);
                });
            }

            // Attach drag-drop + close handlers on the main window.
            if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                attach_window_handlers(app.handle(), &window);
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::fs::read_directory,
            commands::fs::read_recent_files,
            commands::fs::read_file_entries,
            commands::fs::read_file,
            commands::fs::write_file,
            commands::fs::create_file,
            commands::fs::create_directory,
            commands::fs::create_sidebar_entry,
            commands::fs::rename_entry,
            commands::fs::delete_entry,
            commands::fs::file_exists,
            commands::fs::reveal_in_file_manager,
            commands::workspace::open_workspace,
            commands::workspace::open_workspace_in_file_manager,
            commands::workspace::close_workspace,
            commands::workspace::open_workspace_in_terminal,
            commands::workspace::open_workspace_in_new_window,
            commands::workspace::restore_workspace,
            commands::workspace::get_recent_workspaces,
            commands::workspace::remove_recent_workspace,
            commands::workspace::take_pending_open,
            commands::workspace::save_session,
            commands::workspace::load_session,
            commands::workspace::open_files,
            commands::workspace::open_note_folder,
            commands::workspace::open_virtual_workspace,
            commands::workspace::add_virtual_files,
            commands::workspace::remove_virtual_file,
            commands::workspace::open_manifest,
            commands::workspace::workspace_titles,
            commands::fonts::list_system_fonts,
            commands::recents::record_recent_file,
            commands::recents::remove_recent_file,
            commands::recents::get_recent_files_global,
            commands::search::index_workspace,
            commands::search::fuzzy_search,
            commands::search::find_file_by_name,
            commands::images::save_clipboard_image,
            commands::settings::get_settings,
            commands::settings::get_setting,
            commands::settings::set_setting,
            commands::settings::reset_setting,
            telemetry::telemetry_should_prompt,
            telemetry::telemetry_mark_prompted,
            telemetry::telemetry_report_declined,
            commands::startup::get_startup_state,
            #[cfg(target_os = "macos")]
            commands::shell_install::cli_status,
            #[cfg(target_os = "macos")]
            commands::shell_install::install_cli,
            #[cfg(target_os = "macos")]
            commands::shell_install::uninstall_cli,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, _event| {
            // Dock click with every window hidden or closed: bring the main
            // window back. It is only ever hidden (never destroyed) by the
            // close-requested handler, so it still holds its workspace.
            #[cfg(target_os = "macos")]
            if let RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } = &_event
            {
                if let Some(window) = _app.get_webview_window(MAIN_WINDOW_LABEL) {
                    reveal_window(&window);
                }
            }

            // On macOS, Finder opens, Dock drops and `writer://` links arrive
            // as RunEvent::Opened. The variant only exists in the macOS build
            // of Tauri, so the handler must be gated behind a cfg.
            #[cfg(target_os = "macos")]
            if let RunEvent::Opened { urls } = &_event {
                // Finder and Dock opens are file URLs; the `writer` CLI
                // sends `writer://open` links carrying its mode.
                let mut finder_paths = Vec::new();
                for url in urls {
                    if let Some((mode, request)) = parse_open_url(url) {
                        route_request(_app, mode, request);
                    } else if let Ok(path) = url.to_file_path() {
                        finder_paths.push(path);
                    }
                }
                if !finder_paths.is_empty() {
                    route_request(_app, OpenMode::Add, classify_paths(finder_paths));
                }
            }
        });
}

#[cfg(test)]
mod open_parsing_tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    fn fixture() -> (tempfile::TempDir, String, String, String) {
        let dir = tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let a = root.join("a.md");
        let b = root.join("b.md");
        fs::write(&a, "").unwrap();
        fs::write(&b, "").unwrap();
        fs::write(root.join("image.png"), "").unwrap();
        let s = |p: &Path| p.to_string_lossy().into_owned();
        (dir, s(&root), s(&a), s(&b))
    }

    #[test]
    fn classify_paths_splits_folders_and_markdown_files_and_skips_the_rest() {
        let (_dir, root, a, b) = fixture();
        let png = format!("{root}/image.png");
        let request = classify_paths([&root, &a, &png, &b, &a]);
        assert_eq!(request.folders, vec![root]);
        assert_eq!(request.files, vec![a, b], "in order, without duplicates");
    }

    #[test]
    fn open_args_default_to_add_and_take_the_last_mode_flag() {
        let (_dir, _root, a, b) = fixture();
        let (mode, request) = parse_open_args(std::slice::from_ref(&a));
        assert_eq!(mode, OpenMode::Add);
        assert_eq!(request.files, vec![a.clone()]);

        let (mode, request) = parse_open_args(&["--new".into(), a.clone(), b.clone()]);
        assert_eq!(mode, OpenMode::New);
        assert_eq!(request.files, vec![a.clone(), b.clone()]);
        assert_eq!(request.name, None);
    }

    #[test]
    fn open_args_take_a_name_in_either_form_and_ignore_a_blank_one() {
        let (_dir, _root, a, _b) = fixture();
        let (_, request) = parse_open_args(&["--name".into(), "Review".into(), a.clone()]);
        assert_eq!(request.name.as_deref(), Some("Review"));
        assert_eq!(
            request.files,
            vec![a.clone()],
            "the name is not taken as a path"
        );

        let (_, request) = parse_open_args(&["--name= Plan ".into(), a.clone()]);
        assert_eq!(request.name.as_deref(), Some("Plan"));

        let (_, request) = parse_open_args(&["--name=".into(), a]);
        assert_eq!(request.name, None);
    }

    #[test]
    fn classify_paths_picks_out_workspace_files() {
        let (_dir, root, a, _b) = fixture();
        let manifest = format!("{root}/review.writerspace");
        std::fs::write(&manifest, "{}").unwrap();
        let request = classify_paths([&manifest, &a, &manifest]);
        assert_eq!(request.manifests, vec![manifest]);
        assert_eq!(request.files, vec![a]);
    }

    #[test]
    fn folders_group_only_when_the_writer_command_groups_them() {
        let (_dir, root, a, _b) = fixture();
        // A file manager's Open With (no flags): folders open on their own.
        let (mode, request) = parse_open_args(&[root.clone(), a.clone()]);
        assert!(!request.groups_folders(mode));

        // `writer folder` alone: a folder workspace.
        let (mode, request) = parse_open_args(&["--new".into(), root.clone()]);
        assert!(!request.groups_folders(mode));

        // Mixed with files, with --add, or with --name: they join.
        let (mode, request) = parse_open_args(&["--new".into(), root.clone(), a]);
        assert!(request.groups_folders(mode));
        let (mode, request) = parse_open_args(&["--add".into(), root.clone()]);
        assert!(request.groups_folders(mode));
        let (mode, request) =
            parse_open_args(&["--new".into(), "--name".into(), "Specs".into(), root]);
        assert!(request.groups_folders(mode));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn open_links_carry_mode_and_paths() {
        let (_dir, _root, a, b) = fixture();
        let mut url = tauri::Url::parse("writer://open").unwrap();
        url.query_pairs_mut()
            .append_pair("mode", "add")
            .append_pair("path", &a)
            .append_pair("path", &b);
        let (mode, request) = parse_open_url(&url).unwrap();
        assert_eq!(mode, OpenMode::Add);
        assert!(request.cli, "links come from the writer command");
        assert_eq!(request.files, vec![a.clone(), b]);

        let mut url = tauri::Url::parse("writer://open").unwrap();
        url.query_pairs_mut()
            .append_pair("path", &a)
            .append_pair("name", "Release review");
        let (mode, request) = parse_open_url(&url).unwrap();
        assert_eq!(mode, OpenMode::New);
        assert_eq!(request.name.as_deref(), Some("Release review"));

        let file_url = tauri::Url::from_file_path(&a).unwrap();
        assert!(parse_open_url(&file_url).is_none());
    }
}
