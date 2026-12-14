import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import sidebarEntryKinds from "@shared/sidebar-entry-kinds.json";
import { MARKDOWN_EXTENSIONS } from "@/lib/paths";
import type {
  DirEntry,
  FileContent,
  IndexStats,
  SearchResult,
  WriteResult,
  WorkspaceInfo,
} from "@/types/fs";

// Filesystem commands
export function readDirectory(path: string): Promise<DirEntry[]> {
  return invoke("read_directory", { path });
}

export function readRecentFiles(limit: number, offset: number): Promise<DirEntry[]> {
  return invoke("read_recent_files", { limit, offset });
}

export function readFileEntries(paths: string[]): Promise<DirEntry[]> {
  return invoke("read_file_entries", { paths });
}

export function readFile(path: string): Promise<FileContent> {
  return invoke("read_file", { path });
}

export function writeFile(path: string, content: string): Promise<WriteResult> {
  return invoke("write_file", { path, content });
}

/** Creates `path` holding `content` (an empty `# ` title when omitted);
 *  fails instead of overwriting an existing file. */
export function createFile(path: string, content?: string): Promise<FileContent> {
  return invoke("create_file", content === undefined ? { path } : { path, content });
}

export function createDirectory(path: string): Promise<DirEntry> {
  return invoke("create_directory", { path });
}

export type SidebarEntryKind = keyof typeof sidebarEntryKinds;

export function createSidebarEntry(parentPath: string, kind: SidebarEntryKind): Promise<DirEntry> {
  return invoke("create_sidebar_entry", { parentPath, kind });
}

export function renameEntry(oldPath: string, newPath: string): Promise<void> {
  return invoke("rename_entry", { oldPath, newPath });
}

export function deleteEntry(path: string): Promise<void> {
  return invoke("delete_entry", { path });
}

export function fileExists(path: string): Promise<boolean> {
  return invoke("file_exists", { path });
}

/** Case-insensitive basename lookup across the workspace (gitignore-aware
 *  walk; shortest path wins on duplicates). Used by wiki image embeds. */
export function findFileByName(root: string, fileName: string): Promise<string | null> {
  return invoke("find_file_by_name", { root, fileName });
}

export function revealInFileManager(path: string): Promise<void> {
  return invoke("reveal_in_file_manager", { path });
}

// Workspace commands
export function openWorkspace(path: string): Promise<WorkspaceInfo> {
  return invoke("open_workspace", { path });
}

export function closeWorkspace(root: string): Promise<void> {
  return invoke("close_workspace", { root });
}

export function openWorkspaceInFileManager(): Promise<void> {
  return invoke("open_workspace_in_file_manager");
}

export function openDirectoryInTerminal(path: string | null): Promise<void> {
  return invoke("open_workspace_in_terminal", { path });
}

/** Open a new in-process window for the given workspace. Each window owns
 *  its own per-window `WorkspaceState` on the Rust side (watcher, file
 *  index, settings layer) so two windows hosting different workspaces don't
 *  share file events or search results. Pass `file` to have the new window
 *  focus a specific markdown file inside the workspace. If another window
 *  already hosts `path`, that window is focused instead. */
export function openWorkspaceInNewWindow(path: string, file?: string | null): Promise<void> {
  return invoke("open_workspace_in_new_window", { path, file: file ?? null });
}

/** Bundled startup-restore IPC. Returns workspace info, root directory
 *  entries, the recents list, the persisted session, and (when available)
 *  the active tab's file content in a single round trip. */
export interface RestoreWorkspaceResponse {
  workspace: WorkspaceInfo;
  entries: DirEntry[];
  recent_workspaces: string[];
  session: SessionData | null;
  active_file: FileContent | null;
  open_file: string | null;
}

export function restoreWorkspace(path: string): Promise<RestoreWorkspaceResponse> {
  return invoke("restore_workspace", { path });
}

export async function pickWorkspace(): Promise<string | null> {
  const selected = await openDialog({
    directory: true,
    multiple: false,
    title: "Open Folder",
  });
  return selected;
}

export async function pickFile(): Promise<string | null> {
  const selected = await openDialog({
    directory: false,
    multiple: false,
    title: "Open File",
    filters: [{ name: "Markdown", extensions: [...MARKDOWN_EXTENSIONS, "txt"] }],
  });
  return selected;
}

export function getRecentWorkspaces(): Promise<string[]> {
  return invoke("get_recent_workspaces");
}

export function removeRecentWorkspace(path: string): Promise<void> {
  return invoke("remove_recent_workspace", { path });
}

/** Open files picked in the app (welcome screen, palette recents) with the
 *  same rules as a Finder open: a tab in the folder window that holds the
 *  file, else this window's (or the most recent) virtual workspace. The
 *  result arrives through the pending-open queue. */
export function openFiles(paths: string[]): Promise<void> {
  return invoke("open_files", { paths });
}

/** Open a note's vault or repo root (else its own folder) as a folder
 *  workspace in its own window, with the note as its tab. */
export function openNoteFolder(path: string): Promise<void> {
  return invoke("open_note_folder", { path });
}

/** A workspace made of a list of files (`SPECs/virtual-workspaces-spec.md`). */
export interface VirtualWorkspaceInfo {
  id: string;
  /** A name given with `writer --name`; `null` when none was. */
  name: string | null;
  files: string[];
  /** Listed folders: everything under them is part of the workspace. */
  folders: string[];
  /** The `.writerspace` file backing the workspace; also its key for
   *  recent workspaces and the saved session. */
  manifest: string;
  epoch: number;
}

/** Turn this window into a virtual workspace holding `files` and `folders`. */
export function openVirtualWorkspace(
  files: string[],
  folders: string[] = [],
  name: string | null = null,
  manifest: string | null = null,
): Promise<VirtualWorkspaceInfo> {
  return invoke("open_virtual_workspace", { files, folders, name, manifest });
}

/** Open a `.writerspace` file (a recent workspace) with the same rules as a
 *  Finder open: the window that has it comes forward, else it opens in an
 *  empty window or a new one. */
export function openManifest(path: string): Promise<void> {
  return invoke("open_manifest", { path });
}

/** Menu titles for recent workspaces: folder names, or workspace files'
 *  names. */
export function workspaceTitles(paths: string[]): Promise<string[]> {
  return invoke("workspace_titles", { paths });
}

export function addVirtualFiles(
  files: string[],
  folders: string[] = [],
): Promise<VirtualWorkspaceInfo> {
  return invoke("add_virtual_files", { files, folders });
}

/** Take a file or folder out of this window's virtual workspace (nothing on
 *  disk changes). */
export function removeVirtualFile(path: string): Promise<VirtualWorkspaceInfo> {
  return invoke("remove_virtual_file", { path });
}

// Global recents (persisted across workspaces in the app data dir)
/** A recently-opened file with its last-opened time. `opened_at` is unix
 *  seconds; `0` marks a legacy entry whose open time is unknown. */
export interface RecentFile {
  path: string;
  name: string;
  title: string | null;
  opened_at: number;
}

export function recordRecentFile(path: string): Promise<void> {
  return invoke("record_recent_file", { path });
}

export function removeRecentFile(path: string): Promise<void> {
  return invoke("remove_recent_file", { path });
}

export function getRecentFilesGlobal(limit?: number): Promise<RecentFile[]> {
  return invoke("get_recent_files_global", { limit: limit ?? null });
}

// Session commands
export interface SessionData {
  tabs?: SessionTabData[];
  active_index?: number | null;
}

export interface SerializedLocationData {
  kind: string;
  [key: string]: unknown;
}

export interface SessionTabData {
  location: SerializedLocationData;
  back: SerializedLocationData[];
  forward: SerializedLocationData[];
}

export function saveSession(
  workspaceRoot: string,
  tabs: SessionTabData[],
  activeIndex: number | null,
): Promise<void> {
  return invoke("save_session", { workspaceRoot, tabs, activeIndex });
}

export function loadSession(workspaceRoot: string): Promise<SessionData | null> {
  return invoke("load_session", { workspaceRoot });
}

// Search commands
export function indexWorkspace(): Promise<IndexStats> {
  return invoke("index_workspace");
}

export function fuzzySearch(query: string, limit?: number): Promise<SearchResult[]> {
  return invoke("fuzzy_search", { query, limit });
}

// Font commands
export function listSystemFonts(): Promise<string[]> {
  return invoke("list_system_fonts");
}

// Settings commands
export function getSettings(): Promise<Record<string, unknown>> {
  return invoke("get_settings");
}

export function getSetting(key: string): Promise<unknown> {
  return invoke("get_setting", { key });
}

export function setSetting(
  key: string,
  value: unknown,
  scope: "global" | "workspace" = "global",
): Promise<unknown> {
  return invoke("set_setting", { key, value, scope });
}

export function resetSetting(key: string, scope: "global" | "workspace" = "global"): Promise<void> {
  return invoke("reset_setting", { key, scope });
}

// Telemetry consent. Enabling/disabling and the email itself go through the
// normal `setSetting` path above — these two only cover the one-time prompt.
export function telemetryShouldPrompt(): Promise<boolean> {
  return invoke("telemetry_should_prompt");
}

export function telemetryMarkPrompted(): Promise<void> {
  return invoke("telemetry_mark_prompted");
}

/** Report a declined prompt. Disclosed in the dialog and in `docs/telemetry.md`
 *  — the one thing sent on behalf of someone who said no. */
export function telemetryReportDeclined(): Promise<void> {
  return invoke("telemetry_report_declined");
}

// Pending open queue (drag-drop / CLI / Finder / Dock). Rust has already
// routed it: `workspace` (+ `file`) opens a folder with the file as a tab;
// `files` joins this window's virtual workspace, starting one if needed.
export interface PendingOpenPayload {
  workspace: string | null;
  file: string | null;
  files: string[];
  /** Folders joining that virtual workspace. */
  folders: string[];
  /** Name for a virtual workspace started from `files` (`writer --name`). */
  name: string | null;
  /** A `.writerspace` file to open as a virtual workspace. */
  manifest: string | null;
}

export function takePendingOpen(): Promise<PendingOpenPayload | null> {
  return invoke("take_pending_open");
}

// Startup state (single IPC call for all initialization data). The settings
// schema is NOT included — it's a build-time constant that the frontend
// imports statically from `@/lib/settings-schema` rather than fetching over
// IPC. Rust still uses the JSON internally (config.rs::settings_schema) for
// defaults; the IPC just doesn't expose it to TS.
export interface StartupState {
  settings: Record<string, unknown>;
  recent_workspaces: string[];
  restore_bundle: RestoreWorkspaceResponse | null;
  /** Files this window opens as a virtual workspace (from Finder or
   *  `writer`). Mutually exclusive with `restore_bundle`. */
  open_files: string[];
  /** Name for that virtual workspace (`writer --name`), if one was given. */
  open_files_name: string | null;
  open_folders: string[];
  /** A `.writerspace` file to open as a virtual workspace (from Finder,
   *  `writer`, or restoring the most recent workspace). */
  open_manifest: string | null;
}

export function getStartupState(): Promise<StartupState> {
  return invoke("get_startup_state");
}

// Window commands
export function showMainWindow(): Promise<void> {
  return getCurrentWindow().show();
}

/** Request a close of this window. Goes through the close-requested event,
 *  so the main window is hidden rather than destroyed (`lib.rs`). */
export function closeWindow(): Promise<void> {
  return getCurrentWindow().close();
}

// Image commands
export function saveClipboardImage(
  markdownFilePath: string,
  imageData: number[],
  format: string,
): Promise<{ relative_path: string; absolute_path: string }> {
  return invoke("save_clipboard_image", { markdownFilePath, imageData, format });
}
