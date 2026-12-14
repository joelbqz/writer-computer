import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { useWorkspaceStore } from "@/stores/workspace-store";
import { useEditorStore } from "@/stores/editor-store";
import { useSettingsStore } from "@/stores/settings-store";
import { setSidebarVisibleInThisWindow } from "@/hooks/use-sidebar";
import { mark } from "@/lib/startup-metrics";
import type { PendingOpenPayload } from "@/lib/tauri";
import * as tauri from "@/lib/tauri";
import { loadSession } from "@/lib/session";

/** Apply files and folders routed to this window as a virtual workspace:
 *  start one or add them to the one it holds, then open the first file as
 *  the active tab. A new workspace starts with the sidebar closed when it is
 *  a single file, open otherwise (a folder is browsed in the sidebar). */
async function openVirtualFiles(
  files: string[],
  folders: string[] = [],
  name: string | null = null,
) {
  const store = useWorkspaceStore.getState();
  if (store.virtualFiles) {
    await store.addVirtualFiles(files, folders);
  } else {
    await store.openVirtualWorkspace(files, folders, name);
    setSidebarVisibleInThisWindow(files.length + folders.length > 1 || folders.length > 0);
  }
  // A folder that just joined starts expanded, so its notes are in view.
  const { expandedDirs, toggleDirectory } = useWorkspaceStore.getState();
  for (const folder of folders) {
    if (!expandedDirs.has(folder)) void toggleDirectory(folder);
  }
  const first = files[0];
  if (first) {
    await useEditorStore.getState().openFile(first);
  } else {
    useEditorStore.getState().ensureLauncherTab();
  }
}

/** Open a `.writerspace` file in this (empty) window and bring back the
 *  tabs it had last time, else its first note. */
async function openVirtualManifest(manifest: string) {
  await useWorkspaceStore.getState().openVirtualWorkspace([], [], null, manifest);
  const { virtualFiles, virtualFolders, expandedDirs, toggleDirectory } =
    useWorkspaceStore.getState();
  const files = virtualFiles ?? [];
  const folders = virtualFolders ?? [];
  setSidebarVisibleInThisWindow(files.length + folders.length > 1 || folders.length > 0);
  for (const folder of folders) {
    if (!expandedDirs.has(folder)) void toggleDirectory(folder);
  }
  const session = await loadSession(manifest);
  if (session && session.tabs.length > 0) {
    await useEditorStore.getState().restoreSession(session.tabs, session.activeIndex);
    return;
  }
  const first = files[0];
  if (first) {
    await useEditorStore.getState().openFile(first);
  } else {
    useEditorStore.getState().ensureLauncherTab();
  }
}

/** Apply an open payload. Resolves to `true` when the open landed in this
 *  window and `false` when it was delegated to another window, so the caller
 *  knows whether this window is the one to bring forward.
 *
 *  Rust has already routed the open (`route_files` in `lib.rs`): `files`
 *  join this window's virtual workspace; `workspace` (+ `file`) opens a
 *  folder with the file as a tab. */
export async function handleOpenPayload(payload: PendingOpenPayload): Promise<boolean> {
  const { root: current, virtualFiles } = useWorkspaceStore.getState();

  if (payload.manifest) {
    // Rust only sends a workspace file to an empty window; one that filled
    // up meanwhile hands it back to be routed again.
    if (current || virtualFiles) {
      await tauri.openManifest(payload.manifest);
      return false;
    }
    await openVirtualManifest(payload.manifest);
    return true;
  }

  if (payload.files.length > 0 || payload.folders.length > 0) {
    // A folder window never turns into a virtual workspace. Rust only sends
    // files here when this window looked empty, so this covers a window that
    // restored a folder in the meantime: let Rust route them again.
    if (current) {
      await tauri.openFiles(payload.files);
      return false;
    }
    await openVirtualFiles(payload.files, payload.folders, payload.name);
    return true;
  }

  if (!payload.workspace) return false;

  // Another folder, or a window holding a virtual workspace: open the folder
  // in a new window (or focus the window that has it) so nothing here is
  // replaced.
  if ((current && payload.workspace !== current) || (!current && virtualFiles)) {
    await tauri.openWorkspaceInNewWindow(payload.workspace, payload.file);
    return false;
  }

  if (!current) {
    await useWorkspaceStore.getState().openWorkspace(payload.workspace);
  }

  if (payload.file) {
    await useEditorStore.getState().openFile(payload.file);
  }
  return true;
}

/** Open a folder picked in the app: here when the window is empty, else in
 *  its own window. */
export async function openFolder(path: string) {
  await handleOpenPayload({
    workspace: path,
    file: null,
    files: [],
    folders: [],
    name: null,
    manifest: null,
  });
}
let openTask: Promise<void> = Promise.resolve();

function queueOpenTask(task: () => Promise<void>) {
  const nextTask = openTask.then(task);
  openTask = nextTask.catch(() => {});
  return nextTask;
}

function queueOpenPayload(payload: PendingOpenPayload) {
  return queueOpenTask(async () => {
    const landedHere = await handleOpenPayload(payload);
    // The main window may be hidden (last Cmd+W). Runtime opens only run
    // after startup has resolved and shown the window once, so this never
    // reveals a still-hydrating window; on a visible window it is a no-op.
    if (landedHere) await tauri.showMainWindow();
  });
}

export function createPendingOpenDrainer(
  takePendingOpen: () => Promise<PendingOpenPayload | null>,
  consumePendingOpen: (payload: PendingOpenPayload) => Promise<void>,
) {
  let drainRequested = false;
  let drainPromise: Promise<void> | null = null;

  return async function drainPendingOpens() {
    drainRequested = true;
    if (drainPromise) {
      await drainPromise;
      return;
    }

    drainPromise = (async () => {
      while (drainRequested) {
        drainRequested = false;
        while (true) {
          const payload = await takePendingOpen();
          if (!payload) break;
          try {
            await consumePendingOpen(payload);
          } catch (error) {
            console.error("Failed to process pending open", error);
          }
        }
      }
    })();

    try {
      await drainPromise;
    } finally {
      drainPromise = null;
    }
  };
}

const drainPendingOpens = createPendingOpenDrainer(tauri.takePendingOpen, queueOpenPayload);

// Guard against React 18 StrictMode double-mount
let startupInitiated = false;
let startupReady: Promise<void> = Promise.resolve();

async function resolveStartup() {
  mark("resolve-start");

  try {
    mark("ipc:get_startup_state:start");
    const startup = await tauri.getStartupState();
    mark("ipc:get_startup_state:end");

    useSettingsStore.getState().hydrateFromBackend({
      settings: startup.settings,
    });

    useWorkspaceStore.setState({
      recentWorkspaces: startup.recent_workspaces,
    });

    if (startup.open_manifest) {
      await openVirtualManifest(startup.open_manifest);
    } else if (startup.open_files.length > 0 || startup.open_folders.length > 0) {
      await openVirtualFiles(startup.open_files, startup.open_folders, startup.open_files_name);
    } else if (startup.restore_bundle) {
      await useWorkspaceStore.getState().restoreFromBundle(startup.restore_bundle);
    }
  } catch (error) {
    console.error("Failed to resolve startup state", error);
  }

  useWorkspaceStore.getState().setStartupResolved();
  mark("resolved");

  await tauri.showMainWindow();
}

export function useOpenDrop() {
  useEffect(() => {
    if (!startupInitiated) {
      startupInitiated = true;
      const startupTask = resolveStartup();
      startupReady = startupTask.catch(() => {});
    }

    // Listen for runtime open events (drag-drop, single-instance, macOS dock)
    const unlisten = listen("open:from-drop", () => {
      void startupReady.then(() => drainPendingOpens());
    });

    void unlisten.then(() => startupReady.then(() => drainPendingOpens()));

    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);
}
