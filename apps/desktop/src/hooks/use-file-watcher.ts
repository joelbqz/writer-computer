import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { useWorkspaceStore } from "@/stores/workspace-store";
import { useSettingsStore } from "@/stores/settings-store";
import * as editorApi from "./editor-api";
import * as tauri from "@/lib/tauri";
import { cancelSave, isSaveInFlight } from "@/lib/save";
import { isWorkspaceEventCurrent, type WorkspaceIdentity } from "@/lib/workspace-events";
import type { WriteResult } from "@/types/fs";

interface FileChangePayload {
  path: string;
  kind: "modified" | "created" | "deleted" | "renamed";
  workspace: WorkspaceIdentity | null;
}

interface IndexCompletePayload {
  workspace: WorkspaceIdentity;
  fileCount: number;
}

const WATCHER_DEBUG = import.meta.env.DEV;

function currentWorkspaceIdentity(): WorkspaceIdentity | null {
  const { root, workspaceEpoch } = useWorkspaceStore.getState();
  return root !== null && workspaceEpoch !== null ? { root, epoch: workspaceEpoch } : null;
}

export function useFileWatcher() {
  useEffect(() => {
    const unlistenFile = listen<FileChangePayload>("fs:file-changed", (event) => {
      const { path, kind, workspace } = event.payload;
      if (!isWorkspaceEventCurrent(workspace, currentWorkspaceIdentity())) return;
      if (WATCHER_DEBUG) console.debug("[watcher] fs:file-changed", kind, path);
      useWorkspaceStore.getState().bumpSidebarMetadataVersion();
      const openFiles = editorApi.getOpenFiles();
      const file = openFiles.get(path);

      if (!file) return;
      if (kind === "deleted") return;
      if (isSaveInFlight(path)) return;

      cancelSave(path);
      void tauri.readFile(path).then((content) => {
        const latest = editorApi.getOpenFiles().get(path);
        if (!latest || content.content === latest.diskContent) return;
        if (WATCHER_DEBUG) console.debug("[watcher] reload-from-disk", path);
        editorApi.reloadFromDisk(path, content.content);
      });
    });

    // A virtual workspace's workspace file changed on disk: its members
    // follow.
    const unlistenVirtual = listen<tauri.VirtualWorkspaceInfo>("virtual:changed", (event) => {
      useWorkspaceStore.getState().applyVirtualInfo(event.payload);
    });

    const unlistenIndexComplete = listen<IndexCompletePayload>("index:complete", (event) => {
      if (isWorkspaceEventCurrent(event.payload.workspace, currentWorkspaceIdentity())) {
        useWorkspaceStore.setState((state) => ({
          fileCount: event.payload.fileCount,
          isIndexing: false,
          sidebarMetadataVersion: state.sidebarMetadataVersion + 1,
        }));
      }
    });

    const unlistenSidebarMetadata = listen<WriteResult>("sidebar:metadata-changed", (event) => {
      const { bumpSidebarMetadataVersion, updateEntryModifiedAt } = useWorkspaceStore.getState();
      bumpSidebarMetadataVersion();
      updateEntryModifiedAt(event.payload.path, event.payload.modified_at);
    });

    const unlistenSettings = listen<WorkspaceIdentity>("settings:changed", (event) => {
      if (!isWorkspaceEventCurrent(event.payload, currentWorkspaceIdentity())) return;
      void useSettingsStore.getState().loadSettings();
    });

    const unlistenDir = listen<FileChangePayload>("fs:directory-changed", (event) => {
      const { path, workspace } = event.payload;
      if (!isWorkspaceEventCurrent(workspace, currentWorkspaceIdentity())) return;
      if (WATCHER_DEBUG) console.debug("[watcher] fs:directory-changed", path);
      const {
        root,
        virtualFolders,
        expandedDirs,
        invalidatePath,
        refreshDirectory,
        bumpSidebarMetadataVersion,
      } = useWorkspaceStore.getState();
      bumpSidebarMetadataVersion();
      // A virtual workspace's listed folders are tree roots like a folder
      // workspace's root.
      const isRoot = (dir: string) => dir === root || (virtualFolders?.includes(dir) ?? false);

      // For visible directories (expanded or root), refresh in-place so the
      // old entries stay visible until new data arrives.  Calling
      // invalidatePath first would delete the cache, causing the tree to
      // flash empty while the async refresh is in flight.
      if (expandedDirs.has(path) || isRoot(path)) {
        void refreshDirectory(path);
      } else {
        invalidatePath(path);
      }

      const parent = path.substring(0, path.lastIndexOf("/"));
      if (parent) {
        if (expandedDirs.has(parent) || isRoot(parent)) {
          void refreshDirectory(parent);
        } else {
          invalidatePath(parent);
        }
      }
    });

    return () => {
      void unlistenFile.then((fn) => fn());
      void unlistenVirtual.then((fn) => fn());
      void unlistenIndexComplete.then((fn) => fn());
      void unlistenSidebarMetadata.then((fn) => fn());
      void unlistenSettings.then((fn) => fn());
      void unlistenDir.then((fn) => fn());
    };
  }, []);
}
