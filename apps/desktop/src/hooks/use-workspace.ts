import { useCallback } from "react";
import { useWorkspaceStore } from "@/stores/workspace-store";

export function useWorkspace() {
  const root = useWorkspaceStore((s) => s.root);
  const virtualFiles = useWorkspaceStore((s) => s.virtualFiles);
  const virtualName = useWorkspaceStore((s) => s.virtualName);
  const virtualFolders = useWorkspaceStore((s) => s.virtualFolders);
  const virtualManifest = useWorkspaceStore((s) => s.virtualManifest);
  const isIndexing = useWorkspaceStore((s) => s.isIndexing);
  const openWorkspace = useWorkspaceStore((s) => s.openWorkspace);
  const recentWorkspaces = useWorkspaceStore((s) => s.recentWorkspaces);
  const removeRecentWorkspace = useWorkspaceStore((s) => s.removeRecentWorkspace);
  return {
    root,
    virtualFiles,
    virtualName,
    virtualFolders,
    virtualManifest,
    isIndexing,
    openWorkspace,
    recentWorkspaces,
    removeRecentWorkspace,
  };
}

export function useIsStartupResolved() {
  return useWorkspaceStore((s) => s.isStartupResolved);
}

/** The files of this window's virtual workspace, or `null`. */
export function useVirtualFiles() {
  return useWorkspaceStore((s) => s.virtualFiles);
}

/** The folders of this window's virtual workspace, or `null`. */
export function useVirtualFolders() {
  return useWorkspaceStore((s) => s.virtualFolders);
}

/** True when the window holds a folder or a virtual workspace. */
export function useHasWorkspace() {
  return useWorkspaceStore((s) => s.root !== null || s.virtualFiles !== null);
}

export function useWorkspaceRoot() {
  return useWorkspaceStore((s) => s.root);
}

export function useWorkspaceGeneration() {
  return useWorkspaceStore((s) => s.workspaceGeneration);
}

/** Close feedback is owned here so every close-workspace entry point reports
 * the same failure and callers cannot silently diverge. */
export function useCloseWorkspace() {
  const closeWorkspace = useWorkspaceStore((s) => s.closeWorkspace);
  return useCallback(() => {
    void closeWorkspace().catch((error: unknown) => {
      window.alert(
        `Failed to close workspace: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }, [closeWorkspace]);
}
