import { useEffect, useRef, useState, type ClipboardEvent } from "react";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "cmdk";
import type { SearchResult } from "@/types/fs";
import {
  useCloseCommandPalette,
  useCommandPaletteIntent,
  useCommandPaletteSearch,
  useIsCommandPaletteOpen,
  useOpenCommandPalette,
  useSetCommandPaletteSearch,
} from "@/hooks/use-command-palette";
import { useSidebar } from "@/hooks/use-sidebar";
import { useCloseWorkspace, useWorkspace } from "@/hooks/use-workspace";
import {
  useActiveFilePath,
  useActiveTabId,
  useCloseActiveTab,
  useCloseTab,
  useOpenFile,
  useOpenSettingsTab,
  useOpenTabs,
} from "@/hooks/use-tabs";
import { useTheme } from "@/hooks/use-theme";
import { useBooleanSetting, useSetSetting } from "@/hooks/use-settings";
import { resetZoom, zoomIn, zoomOut } from "@/hooks/zoom-api";
import { useFuzzySearch } from "./use-fuzzy-search";
import { useGlobalRecentFiles } from "@/hooks/use-global-recent-files";
import { openFolder } from "@/hooks/use-open-drop";
import { useWorkspaceStore } from "@/stores/workspace-store";
import { settingsKind } from "@/components/editor-area/page-kinds/settings";
import { getFileName, getFileStem, getParentDir } from "@/lib/paths";
import {
  isMultilinePaste,
  normalizeLineEndings,
  noteNameFromText,
  resolveAvailableNotePath,
  titledNoteContent,
} from "@/lib/note-from-paste";
import * as tauri from "@/lib/tauri";
import type { RecentFile } from "@/lib/tauri";

function toCreatePath(root: string, rawName: string) {
  const trimmed = rawName.trim();
  const fileName = trimmed.endsWith(".md") ? trimmed : `${trimmed}.md`;
  return `${root}/${fileName}`;
}

function matchesSearch(text: string, q: string) {
  return text.toLowerCase().includes(q.toLowerCase());
}

function HighlightedPath({ path, indices }: { path: string; indices: number[] }) {
  const set = new Set(indices);
  return (
    <span>
      {Array.from(path).map((char, i) => (
        <span key={i} className={set.has(i) ? "text-link font-semibold" : undefined}>
          {char}
        </span>
      ))}
    </span>
  );
}

export function CommandPalette() {
  const isOpen = useIsCommandPaletteOpen();
  const close = useCloseCommandPalette();
  const openCommandPalette = useOpenCommandPalette();
  const intent = useCommandPaletteIntent();
  const search = useCommandPaletteSearch();
  const setSearch = useSetCommandPaletteSearch();
  const { toggleSidebar } = useSidebar();
  const readOnly = useBooleanSetting("editor.read-only", false);
  const setSetting = useSetSetting();
  const { root, virtualFiles, isIndexing } = useWorkspace();
  // A folder or a virtual workspace has a file index to search.
  const hasIndex = root !== null || virtualFiles !== null;
  const closeWorkspace = useCloseWorkspace();
  const openFile = useOpenFile();
  const closeActiveTab = useCloseActiveTab();
  const closeTab = useCloseTab();
  const activeTabId = useActiveTabId();
  const activeFilePath = useActiveFilePath();
  const tabs = useOpenTabs();
  const { toggleTheme } = useTheme();
  const openSettingsTab = useOpenSettingsTab();

  const isCreateIntent = intent === "create-file";
  const trimmedSearch = search.trim();
  const fileQuery = isCreateIntent ? "" : search;
  // With no workspace there is no index — search filters the global recents
  // list client-side instead of hitting fuzzy_search.
  const results = useFuzzySearch(hasIndex ? fileQuery : "");
  const { files: globalRecents } = useGlobalRecentFiles(30, isOpen && !hasIndex);
  // Without a folder new notes are created next to the active one.
  const createBaseDir = root ?? (activeFilePath ? getParentDir(activeFilePath) : null);
  const createPath =
    createBaseDir && trimmedSearch ? toCreatePath(createBaseDir, trimmedSearch) : null;

  // In a workspace a search result opens as a tab. With none (the welcome
  // screen) a recent note opens like a Finder open.
  function openNote(path: string) {
    return hasIndex ? openFile(path) : tauri.openFiles([path]);
  }

  // A note created in a virtual workspace joins it.
  async function openCreated(path: string) {
    if (virtualFiles) await useWorkspaceStore.getState().addVirtualFiles([path]);
    await openNote(path);
  }

  function handleSelect(path: string) {
    void openNote(path);
    close();
  }

  function handleCreate() {
    if (!createPath) return;

    close();
    void (async () => {
      await tauri.createFile(createPath, titledNoteContent(getFileStem(createPath)));
      await openCreated(createPath);
    })();
  }

  // Pasting several lines into the new-note box creates the note at once: the
  // pasted text is its content, and its first line its name unless a name was
  // already typed. A single line pastes into the box as usual.
  function handleCreatePaste(event: ClipboardEvent<HTMLInputElement>) {
    if (!isCreateIntent || !createBaseDir) return;
    const text = event.clipboardData.getData("text/plain");
    if (!isMultilinePaste(text)) return;

    event.preventDefault();
    const dir = createBaseDir;
    const stem = trimmedSearch ? trimmedSearch.replace(/\.md$/i, "") : noteNameFromText(text);
    close();
    void (async () => {
      try {
        const path = await resolveAvailableNotePath(dir, stem, tauri.fileExists);
        await tauri.createFile(path, normalizeLineEndings(text));
        await openCreated(path);
      } catch (error) {
        console.error("Failed to create a note from pasted text", error);
      }
    })();
  }

  async function handleOpenWorkspace() {
    const picked = await tauri.pickWorkspace();
    if (picked) await openFolder(picked);
    close();
  }

  type Command = { id: string; label: string; description: string; run: () => void };

  const commands: Command[] = [
    hasIndex && {
      id: "toggle-sidebar",
      label: "Toggle Sidebar",
      description: "Command",
      run: () => {
        toggleSidebar();
        close();
      },
    },
    (root || activeFilePath) && {
      id: "new-file",
      label: "Create New File",
      description: "Command",
      run: () => openCommandPalette("create-file"),
    },
    virtualFiles &&
      activeFilePath && {
        id: "open-note-folder",
        label: "Open Note's Folder",
        description: "Command",
        run: () => {
          void tauri.openNoteFolder(activeFilePath);
          close();
        },
      },
    activeTabId && {
      id: "close-tab",
      label: "Close Current Tab",
      description: "Command",
      run: () => {
        closeActiveTab();
        close();
      },
    },
    tabs.length > 0 && {
      id: "close-all",
      label: "Close All Tabs",
      description: "Command",
      run: () => {
        for (const tab of tabs) closeTab(tab.id);
        close();
      },
    },
    {
      id: "open-workspace",
      label: "Open Workspace",
      description: "Command",
      run: () => void handleOpenWorkspace(),
    },
    root && {
      id: "close-workspace",
      label: "Close Workspace",
      description: "Command",
      run: () => {
        closeWorkspace();
        close();
      },
    },
    {
      id: "toggle-read-only",
      label: readOnly ? "Turn Off Read-only Mode" : "Turn On Read-only Mode",
      description: "Command",
      run: () => {
        void setSetting("editor.read-only", !readOnly);
        close();
      },
    },
    {
      id: "toggle-theme",
      label: "Toggle Dark Mode",
      description: "Command",
      run: () => {
        toggleTheme();
        close();
      },
    },
    {
      id: "zoom-in",
      label: "Zoom In",
      description: "Command",
      run: () => {
        zoomIn();
        close();
      },
    },
    {
      id: "zoom-out",
      label: "Zoom Out",
      description: "Command",
      run: () => {
        zoomOut();
        close();
      },
    },
    {
      id: "zoom-reset",
      label: "Reset Zoom",
      description: "Command",
      run: () => {
        resetZoom();
        close();
      },
    },
    {
      id: "open-settings",
      label: "Settings",
      description: settingsKind.description,
      run: () => {
        openSettingsTab();
        close();
      },
    },
  ].filter((c): c is Command => Boolean(c));

  const visibleFiles: SearchResult[] = !isCreateIntent && trimmedSearch && hasIndex ? results : [];
  const visibleRecents: RecentFile[] =
    !isCreateIntent && !hasIndex && trimmedSearch
      ? globalRecents.filter(
          (entry) =>
            matchesSearch(entry.title ?? "", trimmedSearch) ||
            matchesSearch(entry.name, trimmedSearch) ||
            matchesSearch(entry.path, trimmedSearch),
        )
      : [];
  const visibleCommands = isCreateIntent
    ? []
    : trimmedSearch
      ? commands.filter((c) => matchesSearch(c.label, trimmedSearch))
      : commands;
  const firstValue =
    visibleCommands[0]?.id ?? visibleFiles[0]?.path ?? visibleRecents[0]?.path ?? "";

  const listRef = useRef<HTMLDivElement>(null);
  const [selectedValue, setSelectedValue] = useState(firstValue);

  // Snap selection + scroll to the first item whenever the search/intent
  // changes, or when async file results arrive and the first item shifts.
  // firstValue is a primitive, so this is stable across renders.
  // selectedValue is also set by cmdk onValueChange (keyboard nav) and this effect also scrolls the list — not pure derived state.
  /* eslint-disable react-doctor/no-derived-state */
  useEffect(() => {
    setSelectedValue(firstValue);
    listRef.current?.scrollTo({ top: 0 });
  }, [search, intent, firstValue]);
  /* eslint-enable react-doctor/no-derived-state */

  const placeholder = isCreateIntent ? "Create a new note..." : "Search...";

  return (
    <CommandDialog
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      label="Command Palette"
      shouldFilter={false}
      value={selectedValue}
      onValueChange={setSelectedValue}
    >
      <CommandInput
        placeholder={placeholder}
        value={search}
        onValueChange={setSearch}
        onPaste={handleCreatePaste}
      />
      <CommandList ref={listRef}>
        {isCreateIntent ? (
          <>
            {!trimmedSearch && (
              <CommandEmpty>Type a note name to create it, or paste the note's text.</CommandEmpty>
            )}
            {createPath && (
              <CommandGroup heading="Create note">
                <CommandItem value={createPath} onSelect={handleCreate}>
                  Create: {getFileName(createPath)}
                </CommandItem>
              </CommandGroup>
            )}
          </>
        ) : (
          <>
            {visibleFiles.length === 0 &&
              visibleRecents.length === 0 &&
              visibleCommands.length === 0 && (
                <CommandEmpty>
                  {isIndexing && trimmedSearch && root
                    ? "Indexing workspace..."
                    : "No results found."}
                </CommandEmpty>
              )}

            {(visibleFiles.length > 0 ||
              visibleRecents.length > 0 ||
              visibleCommands.length > 0) && (
              <CommandGroup
                heading={
                  trimmedSearch ? (isIndexing ? "Results (indexing...)" : "Results") : "Suggested"
                }
              >
                {visibleCommands.map((c) => (
                  <CommandItem key={c.id} value={c.id} onSelect={c.run}>
                    <div className="flex flex-col">
                      <span>{c.label}</span>
                      <span className="text-[13px] text-text-muted">{c.description}</span>
                    </div>
                  </CommandItem>
                ))}

                {visibleFiles.map((r) => (
                  <CommandItem key={r.path} value={r.path} onSelect={() => handleSelect(r.path)}>
                    <div className="flex min-w-0 flex-col">
                      <span className="truncate">{getFileName(r.path)}</span>
                      <span className="truncate text-[13px] text-text-muted">
                        <HighlightedPath path={r.relative_path} indices={r.match_indices} />
                      </span>
                    </div>
                  </CommandItem>
                ))}

                {visibleRecents.map((entry) => (
                  <CommandItem
                    key={entry.path}
                    value={entry.path}
                    onSelect={() => handleSelect(entry.path)}
                  >
                    <div className="flex min-w-0 flex-col">
                      <span className="truncate">{entry.title || getFileStem(entry.name)}</span>
                      <span className="truncate text-[13px] text-text-muted">
                        {getParentDir(entry.path)}
                      </span>
                    </div>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
          </>
        )}
      </CommandList>
    </CommandDialog>
  );
}
