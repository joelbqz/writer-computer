import { useCallback, useEffect, useMemo, useState, type MouseEvent } from "react";
import { useVirtualFiles, useVirtualFolders } from "@/hooks/use-workspace";
import { useSetting } from "@/hooks/use-settings";
import { useOpenFile } from "@/hooks/use-tabs";
import { useExpandedDirs, useRefreshDirectory, useToggleDirectory } from "@/hooks/use-file-tree";
import { getWorkspaceIdentity, isCurrentWorkspaceIdentity } from "@/hooks/workspace-api";
import { createSidebarEntryAndRename } from "./create-sidebar-entry-and-rename";
import { ScrollFade } from "@/components/scroll-fade";
import { showNativeContextMenu } from "@/components/editor-area/editor-context-menu";
import { useWorkspaceStore } from "@/stores/workspace-store";
import { getFileName, getParentDir } from "@/lib/paths";
import * as tauri from "@/lib/tauri";
import type { DirEntry } from "@/types/fs";
import { FileTree } from "./file-tree";
import { FileTreeNode } from "./file-tree-node";
import { fileTreeLabel } from "./use-file-tree-label";

const noopToggleDirectory = async () => {};

function toEntry(path: string, isDir: boolean): DirEntry {
  return {
    name: getFileName(path),
    path,
    is_dir: isDir,
    is_markdown: !isDir,
    modified_at: 0,
    created_at: 0,
    title: null,
  };
}

/** The members of a virtual workspace as one flat list: listed folders
 *  (each expanding into its tree), then listed files, each in the order
 *  they were added. A member whose name another member shares shows its
 *  parent folder, dimmed, after the name. */
export function VirtualFilesBrowser() {
  const files = useVirtualFiles() ?? [];
  const folders = useVirtualFolders() ?? [];
  const fileLabelMode = useSetting("appearance.sidebar-file-label") as string | undefined;
  const openFile = useOpenFile();
  const expandedDirs = useExpandedDirs();
  const toggleDirectory = useToggleDirectory();
  const refreshDirectory = useRefreshDirectory();
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  // Titles read from disk, so unopened notes show their heading like the
  // folder sidebar does. Until they arrive (or for a file that can't be
  // read) rows show the file name.
  const [loaded, setLoaded] = useState<Map<string, DirEntry>>(() => new Map());

  // Async Tauri I/O on file-list change; the result can't be derived during render.
  // eslint-disable-next-line react-doctor/no-derived-state
  useEffect(() => {
    let cancelled = false;
    tauri
      .readFileEntries(files)
      .then((entries) => {
        if (!cancelled) setLoaded(new Map(entries.map((entry) => [entry.path, entry])));
      })
      .catch((error: unknown) => {
        console.error("Failed to read virtual workspace titles", error);
      });
    return () => {
      cancelled = true;
    };
  }, [files]);

  const entries = useMemo(
    () => [
      ...folders.map((path) => toEntry(path, true)),
      ...files.map((path) => loaded.get(path) ?? toEntry(path, false)),
    ],
    [files, folders, loaded],
  );
  const sharedLabels = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of entries) {
      const label = fileTreeLabel(entry, fileLabelMode);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return new Set([...counts].filter(([, count]) => count > 1).map(([label]) => label));
  }, [entries, fileLabelMode]);

  const handleOpen = useCallback(
    async (path: string) => {
      await openFile(path);
    },
    [openFile],
  );

  // New Note / New Folder inside a listed folder: create it, show it in the
  // folder's tree and start renaming, as in a folder workspace.
  const createInFolder = useCallback(
    (folder: string, kind: tauri.SidebarEntryKind) => {
      const identity = getWorkspaceIdentity();
      void createSidebarEntryAndRename(kind, {
        expandParent: async () => {
          if (!useWorkspaceStore.getState().expandedDirs.has(folder)) {
            await toggleDirectory(folder);
          }
        },
        createEntry: (entryKind) => tauri.createSidebarEntry(folder, entryKind),
        refreshRoot: () => refreshDirectory(folder),
        startRenaming: setRenamingPath,
        isCurrentWorkspace: () => isCurrentWorkspaceIdentity(identity),
      }).catch((error: unknown) => {
        window.alert(
          `Failed to create ${kind}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    },
    [refreshDirectory, toggleDirectory],
  );

  const handleContextMenu = useCallback(
    (event: MouseEvent<HTMLElement>, entry: DirEntry) => {
      event.preventDefault();
      void showNativeContextMenu([
        ...(entry.is_dir
          ? [
              {
                kind: "item" as const,
                id: "new-note",
                text: "New Note",
                action: () => createInFolder(entry.path, "file"),
              },
              {
                kind: "item" as const,
                id: "new-folder",
                text: "New Folder",
                action: () => createInFolder(entry.path, "folder"),
              },
              { kind: "separator" as const },
            ]
          : []),
        {
          kind: "item",
          id: "remove-from-workspace",
          text: "Remove from Workspace",
          action: () => {
            // A note matched by a pattern in the workspace file can't be
            // removed on its own; say so rather than doing nothing.
            useWorkspaceStore
              .getState()
              .removeVirtualFile(entry.path)
              .catch((error: unknown) => {
                window.alert(error instanceof Error ? error.message : String(error));
              });
          },
        },
        {
          kind: "item",
          id: "reveal",
          text: "Reveal in Finder",
          action: () => {
            void tauri.revealInFileManager(entry.path).catch((error: unknown) => {
              console.error("Failed to reveal", error);
            });
          },
        },
      ]);
    },
    [createInFolder],
  );

  return (
    <ScrollFade className="min-h-0 flex-1 overflow-y-scroll scrollbar-none px-3">
      <div data-virtual-files role="tree" aria-label="Files" className="flex flex-col gap-px">
        {entries.map((entry) => {
          const detail = sharedLabels.has(fileTreeLabel(entry, fileLabelMode))
            ? getFileName(getParentDir(entry.path))
            : undefined;
          if (!entry.is_dir) {
            return (
              <FileTreeNode
                key={entry.path}
                entry={entry}
                depth={0}
                isExpanded={false}
                isRenaming={false}
                isSelected={false}
                onToggleDir={noopToggleDirectory}
                onOpenFile={handleOpen}
                onContextMenu={handleContextMenu}
                fileLabelMode={fileLabelMode}
                detail={detail}
              />
            );
          }
          const isExpanded = expandedDirs.has(entry.path);
          return (
            <div key={entry.path} data-virtual-folder={entry.path} className="flex flex-col gap-px">
              <FileTreeNode
                entry={entry}
                depth={0}
                isExpanded={isExpanded}
                isRenaming={false}
                isSelected={false}
                onToggleDir={toggleDirectory}
                onOpenFile={handleOpen}
                onContextMenu={handleContextMenu}
                fileLabelMode={fileLabelMode}
                detail={detail}
              />
              {isExpanded && (
                <FileTree
                  rootPath={entry.path}
                  baseDepth={1}
                  renamingPath={renamingPath}
                  onRenamingPathChange={setRenamingPath}
                />
              )}
            </div>
          );
        })}
      </div>
    </ScrollFade>
  );
}
