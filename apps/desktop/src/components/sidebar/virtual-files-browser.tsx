import { useCallback, useEffect, useMemo, useState, type MouseEvent } from "react";
import { useVirtualFiles } from "@/hooks/use-workspace";
import { useSetting } from "@/hooks/use-settings";
import { useOpenFile } from "@/hooks/use-tabs";
import { ScrollFade } from "@/components/scroll-fade";
import { showNativeContextMenu } from "@/components/editor-area/editor-context-menu";
import { useWorkspaceStore } from "@/stores/workspace-store";
import { getFileName, getParentDir } from "@/lib/paths";
import * as tauri from "@/lib/tauri";
import type { DirEntry } from "@/types/fs";
import { FileTreeNode } from "./file-tree-node";
import { SidebarSection } from "./sidebar-section";

const noopToggleDirectory = async () => {};

function toEntry(path: string): DirEntry {
  return {
    name: getFileName(path),
    path,
    is_dir: false,
    is_markdown: true,
    modified_at: 0,
    created_at: 0,
    title: null,
  };
}

/** The files of a virtual workspace, in one Files section, or one section
 *  per folder when they come from several. */
export function VirtualFilesBrowser() {
  const files = useVirtualFiles() ?? [];
  const fileLabelMode = useSetting("appearance.sidebar-file-label") as string | undefined;
  const openFile = useOpenFile();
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

  const groups = useMemo(() => {
    const byFolder = new Map<string, DirEntry[]>();
    for (const path of files) {
      const folder = getParentDir(path);
      const entry = loaded.get(path) ?? toEntry(path);
      byFolder.set(folder, [...(byFolder.get(folder) ?? []), entry]);
    }
    return [...byFolder.entries()];
  }, [files, loaded]);

  const handleOpen = useCallback(
    async (path: string) => {
      await openFile(path);
    },
    [openFile],
  );

  const handleContextMenu = useCallback((event: MouseEvent<HTMLElement>, entry: DirEntry) => {
    event.preventDefault();
    void showNativeContextMenu([
      {
        kind: "item",
        id: "remove-from-workspace",
        text: "Remove from Workspace",
        action: () => {
          void useWorkspaceStore.getState().removeVirtualFile(entry.path);
        },
      },
      {
        kind: "item",
        id: "reveal",
        text: "Reveal in Finder",
        action: () => {
          void tauri.revealInFileManager(entry.path).catch((error: unknown) => {
            console.error("Failed to reveal file", error);
          });
        },
      },
    ]);
  }, []);

  return (
    <ScrollFade className="min-h-0 flex-1 overflow-y-scroll scrollbar-none px-3">
      <div data-virtual-files className="flex flex-col gap-3">
        {groups.map(([folder, entries]) => (
          <SidebarSection key={folder} title={groups.length > 1 ? getFileName(folder) : "Files"}>
            <div role="tree" aria-label="Files" className="flex flex-col gap-px">
              {entries.map((entry) => (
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
                />
              ))}
            </div>
          </SidebarSection>
        ))}
      </div>
    </ScrollFade>
  );
}
