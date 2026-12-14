import { useWorkspaceStore } from "@/stores/workspace-store";

export function getWorkspaceRoot() {
  return useWorkspaceStore.getState().root;
}

/** True when the window holds a folder or a virtual workspace, so it has a
 *  file index to search and resolve links against. */
export function hasWorkspaceIndex() {
  const { root, virtualFiles } = useWorkspaceStore.getState();
  return root !== null || virtualFiles !== null;
}

/** The files of this window's virtual workspace, or `null`. */
export function getVirtualFiles() {
  return useWorkspaceStore.getState().virtualFiles;
}

export function getWorkspaceIdentity() {
  const { root, workspaceGeneration } = useWorkspaceStore.getState();
  return { root, workspaceGeneration };
}

export function isCurrentWorkspaceIdentity(identity: ReturnType<typeof getWorkspaceIdentity>) {
  const current = getWorkspaceIdentity();
  return (
    current.root === identity.root && current.workspaceGeneration === identity.workspaceGeneration
  );
}
