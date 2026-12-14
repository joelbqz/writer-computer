use crate::commands::settings::config_value_to_json;
use crate::commands::workspace::{
    build_restore_bundle, load_recent_workspaces, RestoreWorkspaceResponse,
};
use crate::error::AppError;
use crate::state::AppState;
use serde::Serialize;
use serde_json::Value;
use std::path::Path;
use tauri::Manager;

const RESTORE_WORKSPACE_KEY: &str = "window.restore-workspace";

#[derive(Debug, Serialize)]
pub struct StartupState {
    pub settings: Value,
    pub recent_workspaces: Vec<String>,
    /// Workspace restore payload. Populated for folder opens and session
    /// restores; `None` for virtual workspaces and the welcome screen.
    pub restore_bundle: Option<RestoreWorkspaceResponse>,
    /// Files this window opens as a virtual workspace (opened from Finder or
    /// `writer`; see `SPECs/virtual-workspaces-spec.md`). Mutually exclusive
    /// with `restore_bundle`. The frontend opens the virtual workspace itself
    /// (`open_virtual_workspace`).
    pub open_files: Vec<String>,
    /// Folders in that virtual workspace.
    pub open_folders: Vec<String>,
    /// Name for that virtual workspace (`writer --name`), if one was given.
    pub open_files_name: Option<String>,
    /// A `.writerspace` file this window opens as a virtual workspace: one
    /// opened from Finder or `writer`, or the most recent workspace restored
    /// at launch. Mutually exclusive with `restore_bundle` and `open_files`.
    pub open_manifest: Option<String>,
}

#[tauri::command]
pub async fn get_startup_state(
    webview: tauri::Webview,
    app: tauri::AppHandle,
) -> Result<StartupState, AppError> {
    let label = webview.label().to_string();
    let state = app.state::<AppState>().get_or_create(&label);

    let (settings, restore_enabled) = {
        let guard = state.settings.read();
        match guard.as_ref() {
            Some(s) => {
                let merged = s.merged();
                let restore_enabled = merged
                    .get(RESTORE_WORKSPACE_KEY)
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
                let mut obj = serde_json::Map::new();
                for (k, v) in &merged {
                    obj.insert(k.clone(), config_value_to_json(v));
                }
                (Value::Object(obj), restore_enabled)
            }
            None => return Err(AppError::Io("Settings not initialized".into())),
        }
    };

    let recent_workspaces = load_recent_workspaces(&app).unwrap_or_default();
    let startup_open = state.take_startup_open();

    // Files opened on their own: a virtual workspace, no folder restore.
    if let Some(payload) = &startup_open {
        if payload.is_virtual() {
            return Ok(StartupState {
                settings,
                recent_workspaces,
                restore_bundle: None,
                open_files: payload.files.clone(),
                open_folders: payload.folders.clone(),
                open_files_name: payload.name.clone(),
                open_manifest: payload.manifest.clone(),
            });
        }
    }

    // Restoring a virtual workspace: the most recent workspace is a
    // workspace file.
    if startup_open.is_none() && restore_enabled {
        if let Some(path) = recent_workspaces.first().filter(|path| {
            crate::commands::workspace::is_manifest_workspace(path) && Path::new(path).is_file()
        }) {
            return Ok(StartupState {
                settings,
                open_manifest: Some(path.clone()),
                recent_workspaces,
                restore_bundle: None,
                open_files: Vec::new(),
                open_folders: Vec::new(),
                open_files_name: None,
            });
        }
    }

    // Pick a workspace to prefetch a bundle for so the frontend can hydrate
    // synchronously on first render — no second IPC waterfall, no welcome
    // screen flash. startup_open is set during window creation (from CLI
    // args or open_new_workspace_window) before the webview loads — same
    // lifecycle as settings. No runtime event touches it.
    let restore_target = if let Some(payload) = &startup_open {
        payload.workspace.clone()
    } else if restore_enabled {
        recent_workspaces
            .first()
            .filter(|path| Path::new(path).is_dir())
            .cloned()
    } else {
        None
    };

    let mut restore_bundle = if let Some(path) = restore_target {
        match build_restore_bundle(&app, &label, &path).await {
            Ok(bundle) => Some(bundle),
            Err(err) => {
                // Don't let a failed restore abort startup — settings still
                // need to hydrate and the welcome screen should render.
                eprintln!("failed to prefetch restore bundle for {path}: {err:?}");
                None
            }
        }
    } else {
        None
    };

    // A workspace+file payload (Open Note's Folder, a file opened in a
    // folder window) opens that file as a tab instead of restoring the
    // previous session: the user asked for a specific file.
    if let Some(pending) = startup_open {
        if pending.workspace.is_some() {
            if let Some(ref mut bundle) = restore_bundle {
                bundle.session = None;
                bundle.active_file = None;
                bundle.open_file = pending.file;
            }
        }
    }

    Ok(StartupState {
        settings,
        recent_workspaces,
        restore_bundle,
        open_files: Vec::new(),
        open_folders: Vec::new(),
        open_files_name: None,
        open_manifest: None,
    })
}
