import { create } from "zustand";
import type { DirEntry } from "@/types/fs";
import type { RestoreWorkspaceResponse } from "@/lib/tauri";
import * as tauri from "@/lib/tauri";
import { getParentDir } from "@/lib/paths";
import { getPreference, setPreference } from "@/lib/preferences";
import { saveSession, loadSession } from "@/lib/session";
import { getEditorSessionSnapshot, useEditorStore } from "@/stores/editor-store";

interface WorkspaceState {
  root: string | null;
  /** The files of this window's virtual workspace (a list of files instead
   *  of a folder; `SPECs/virtual-workspaces-spec.md`). `null` for folder
   *  workspaces and empty windows. Never set together with `root`. */
  virtualFiles: string[] | null;
  /** The virtual workspace's name (`writer --name`), if it has one. */
  virtualName: string | null;
  /** The virtual workspace's listed folders (`null` with no virtual
   *  workspace). Everything under them is part of the workspace. */
  virtualFolders: string[] | null;
  /** The `.writerspace` file backing the virtual workspace; its key for
   *  recent workspaces and the saved session. */
  virtualManifest: string | null;
  workspaceEpoch: number | null;
  workspaceGeneration: number;
  fileCount: number;
  isIndexing: boolean;
  isStartupResolved: boolean;
  directoryCache: Map<string, DirEntry[]>;
  expandedDirs: Set<string>;
  pinnedFiles: string[];
  sidebarMetadataVersion: number;
  recentWorkspaces: string[];

  openWorkspace: (path: string) => Promise<void>;
  /** Make this window a virtual workspace of `files`, replacing whatever
   *  it held. */
  openVirtualWorkspace: (
    files: string[],
    folders?: string[],
    name?: string | null,
    manifest?: string | null,
  ) => Promise<void>;
  /** Take in a virtual workspace's members after its workspace file changed
   *  on disk (`virtual:changed`). */
  applyVirtualInfo: (info: tauri.VirtualWorkspaceInfo) => void;
  /** Add files and folders to this window's virtual workspace. */
  addVirtualFiles: (files: string[], folders?: string[]) => Promise<void>;
  /** Take a file out of this window's virtual workspace (the file stays). */
  removeVirtualFile: (path: string) => Promise<void>;
  /** Hydrate from a prefetched `RestoreWorkspaceResponse` (startup cold-path
   *  and user-initiated switches via the `restore_workspace` IPC). */
  restoreFromBundle: (bundle: RestoreWorkspaceResponse) => Promise<void>;
  closeWorkspace: () => Promise<void>;
  setStartupResolved: () => void;
  refreshDirectory: (path: string) => Promise<void>;
  toggleDirectory: (path: string) => Promise<void>;
  invalidatePath: (path: string) => void;
  /** Refresh one cached file's `modified_at` from a write result. The watcher
   *  suppresses Writer's own saves, so without this the tree's copy of the
   *  timestamp would go stale and time-based sorting would not react to edits. */
  updateEntryModifiedAt: (path: string, modifiedAt: number) => void;
  rewriteExpandedDir: (oldPath: string, newPath: string) => void;
  hydratePinnedFiles: (root: string) => Promise<void>;
  togglePinnedFile: (path: string) => void;
  removePinnedFile: (path: string) => void;
  removePinnedFilesWithPrefix: (prefix: string) => void;
  rewritePinnedPath: (oldPath: string, newPath: string) => void;
  bumpSidebarMetadataVersion: () => void;
  removeRecentWorkspace: (path: string) => Promise<void>;
}

function pinnedFilesPreferenceKey(root: string) {
  return `workspace:${root}:sidebar-pinned-files`;
}

function normalizePinnedFiles(root: string, paths: unknown): string[] {
  if (!Array.isArray(paths)) return [];
  const rootPrefix = `${root}/`;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const path of paths) {
    if (typeof path !== "string") continue;
    if (!path.startsWith(rootPrefix)) continue;
    if (seen.has(path)) continue;
    seen.add(path);
    result.push(path);
  }
  return result;
}

async function loadPinnedFiles(root: string) {
  const paths = await getPreference<unknown>(pinnedFilesPreferenceKey(root), []);
  return normalizePinnedFiles(root, paths);
}

function persistPinnedFiles(root: string, paths: string[]) {
  void setPreference(pinnedFilesPreferenceKey(root), paths);
}

function withoutPath(paths: string[], path: string) {
  return paths.filter((candidate) => candidate !== path);
}

function dedupe(paths: string[]) {
  return [...new Set(paths)];
}

function withNextWorkspaceGeneration(
  state: WorkspaceState,
  next: Partial<WorkspaceState>,
): Partial<WorkspaceState> {
  return { ...next, workspaceGeneration: state.workspaceGeneration + 1 };
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  root: null,
  virtualFiles: null,
  virtualName: null,
  virtualFolders: null,
  virtualManifest: null,
  workspaceEpoch: null,
  workspaceGeneration: 0,
  fileCount: 0,
  isIndexing: false,
  isStartupResolved: false,
  directoryCache: new Map(),
  expandedDirs: new Set(),
  pinnedFiles: [],
  sidebarMetadataVersion: 0,
  recentWorkspaces: [],

  openWorkspace: async (path: string) => {
    // Multi-window: when this window already has a workspace, open the new
    // one in a fresh in-process window instead of replacing the current
    // workspace. Each window has its own `WorkspaceState` on the Rust side
    // so file watchers, search indexes, and session state stay isolated.
    const prevRoot = get().root;
    if (prevRoot && prevRoot !== path) {
      await tauri.openWorkspaceInNewWindow(path);
      return;
    }
    if (prevRoot === path) {
      return;
    }

    // Clear editor state before switching
    useEditorStore.setState({
      openFiles: new Map(),
      tabs: [],
      activeTabId: null,
      activeFilePath: null,
    });

    const info = await tauri.openWorkspace(path);
    // Read the directory and load the session under the canonical root that
    // Rust returned, not the raw input. Otherwise watcher events (which fire
    // canonical paths) miss the cache key and the sidebar goes stale on
    // aliased workspaces (e.g. `/var/...` → `/private/var/...`).
    const [entries, recents] = await Promise.all([
      tauri.readDirectory(info.root),
      tauri.getRecentWorkspaces(),
    ]);
    set((state) =>
      withNextWorkspaceGeneration(state, {
        root: info.root,
        virtualFiles: null,
        virtualName: null,
        virtualFolders: null,
        virtualManifest: null,
        workspaceEpoch: info.epoch,
        fileCount: info.file_count,
        isIndexing: true,
        directoryCache: new Map([[info.root, entries]]),
        expandedDirs: new Set(),
        pinnedFiles: [],
        sidebarMetadataVersion: 0,
        recentWorkspaces: recents,
      }),
    );
    void get().hydratePinnedFiles(info.root);

    const session = await loadSession(info.root);
    if (session && session.tabs.length > 0) {
      await useEditorStore.getState().restoreSession(session.tabs, session.activeIndex);
      return;
    }

    useEditorStore.getState().ensureLauncherTab();
  },

  openVirtualWorkspace: async (
    files: string[],
    folders: string[] = [],
    name: string | null = null,
    manifest: string | null = null,
  ) => {
    useEditorStore.setState({
      openFiles: new Map(),
      tabs: [],
      activeTabId: null,
      activeFilePath: null,
    });
    const info = await tauri.openVirtualWorkspace(files, folders, name, manifest);
    set((state) =>
      withNextWorkspaceGeneration(state, {
        root: null,
        virtualFiles: info.files,
        virtualName: info.name,
        virtualFolders: info.folders,
        virtualManifest: info.manifest,
        workspaceEpoch: info.epoch,
        fileCount: info.files.length,
        isIndexing: false,
        directoryCache: new Map(),
        expandedDirs: new Set(),
        pinnedFiles: [],
        sidebarMetadataVersion: 0,
      }),
    );
    // Opening it put the workspace at the top of recent workspaces.
    void tauri
      .getRecentWorkspaces()
      .then((recentWorkspaces) => set({ recentWorkspaces }))
      .catch((error: unknown) => console.error("Failed to refresh recent workspaces", error));
  },

  applyVirtualInfo: (info) => {
    if (get().virtualManifest !== info.manifest) return;
    set({
      virtualFiles: info.files,
      virtualFolders: info.folders,
      virtualName: info.name,
      workspaceEpoch: info.epoch,
      fileCount: info.files.length,
    });
  },

  addVirtualFiles: async (files: string[], folders: string[] = []) => {
    if (!get().virtualFiles) return;
    const info = await tauri.addVirtualFiles(files, folders);
    set({
      virtualFiles: info.files,
      virtualFolders: info.folders,
      workspaceEpoch: info.epoch,
      fileCount: info.files.length,
    });
  },

  removeVirtualFile: async (path: string) => {
    if (!get().virtualFiles) return;
    const wasFolder = get().virtualFolders?.includes(path) ?? false;
    const info = await tauri.removeVirtualFile(path);
    set({
      virtualFiles: info.files,
      virtualFolders: info.folders,
      workspaceEpoch: info.epoch,
      fileCount: info.files.length,
    });
    // The sidebar shows every note open in a virtual workspace (see the
    // subscription below), so a removed note's tabs, or the tabs of notes in
    // a removed folder, close with it.
    if (wasFolder) {
      useEditorStore.getState().removePathsWithPrefix(path);
    } else {
      useEditorStore.getState().removePathReferences(path);
    }
  },

  closeWorkspace: async () => {
    const root = get().root;
    if (!root) return;
    const snapshot = getEditorSessionSnapshot(useEditorStore.getState());
    void saveSession(root, snapshot.tabs, snapshot.activeIndex);
    await tauri.closeWorkspace(root);
    if (get().root !== root) return;
    useEditorStore.setState({
      openFiles: new Map(),
      tabs: [],
      activeTabId: null,
      activeFilePath: null,
    });
    set((state) =>
      withNextWorkspaceGeneration(state, {
        root: null,
        virtualFiles: null,
        virtualName: null,
        virtualFolders: null,
        virtualManifest: null,
        workspaceEpoch: null,
        fileCount: 0,
        directoryCache: new Map(),
        expandedDirs: new Set(),
        pinnedFiles: [],
        sidebarMetadataVersion: 0,
        isIndexing: false,
      }),
    );
  },

  restoreFromBundle: async (bundle) => {
    // Clear editor state in case anything was hydrated by a parallel hook.
    useEditorStore.setState({
      openFiles: new Map(),
      tabs: [],
      activeTabId: null,
      activeFilePath: null,
    });

    set((state) =>
      withNextWorkspaceGeneration(state, {
        root: bundle.workspace.root,
        virtualFiles: null,
        virtualName: null,
        virtualFolders: null,
        virtualManifest: null,
        workspaceEpoch: bundle.workspace.epoch,
        fileCount: bundle.workspace.file_count,
        isIndexing: true,
        directoryCache: new Map([[bundle.workspace.root, bundle.entries]]),
        expandedDirs: new Set(),
        pinnedFiles: [],
        sidebarMetadataVersion: 0,
        recentWorkspaces: bundle.recent_workspaces,
      }),
    );
    void get().hydratePinnedFiles(bundle.workspace.root);

    if (bundle.session && bundle.session.tabs && bundle.session.tabs.length > 0) {
      // Fire-and-forget: `restoreSession` populates the active tab
      // synchronously (via prefetchedActiveFile) before it starts awaiting
      // background tab reads. We intentionally don't await the whole thing
      // so the startup flow doesn't block on tabs the user isn't looking at
      // yet — they load in the background and fill in on their own.
      void useEditorStore
        .getState()
        .restoreSession(
          bundle.session.tabs,
          bundle.session.active_index ?? null,
          bundle.active_file,
        )
        .catch((error) => {
          console.error("Failed to load background tabs from restored session", error);
        });
      return;
    }

    if (bundle.open_file) {
      // A markdown file opened in its folder: the file becomes the tab.
      void useEditorStore.getState().openFile(bundle.open_file);
      return;
    }

    useEditorStore.getState().ensureLauncherTab();
  },

  setStartupResolved: () => set({ isStartupResolved: true }),

  refreshDirectory: async (path: string) => {
    const { root, workspaceGeneration } = get();
    const entries = await tauri.readDirectory(path);
    set((state) => {
      if (state.root !== root || state.workspaceGeneration !== workspaceGeneration) return state;
      const cache = new Map(state.directoryCache);
      cache.set(path, entries);
      return { directoryCache: cache };
    });
  },

  toggleDirectory: async (path: string) => {
    const { root, workspaceGeneration, expandedDirs, directoryCache } = get();
    const newExpanded = new Set(expandedDirs);

    if (newExpanded.has(path)) {
      newExpanded.delete(path);
      set({ expandedDirs: newExpanded });
    } else {
      newExpanded.add(path);
      if (!directoryCache.has(path)) {
        const entries = await tauri.readDirectory(path);
        set((state) => {
          if (state.root !== root || state.workspaceGeneration !== workspaceGeneration)
            return state;
          const cache = new Map(state.directoryCache);
          cache.set(path, entries);
          return { directoryCache: cache, expandedDirs: newExpanded };
        });
      } else {
        set({ expandedDirs: newExpanded });
      }
    }
  },

  invalidatePath: (path: string) => {
    set((state) => {
      const cache = new Map(state.directoryCache);
      cache.delete(path);
      return { directoryCache: cache };
    });
  },

  updateEntryModifiedAt: (path: string, modifiedAt: number) => {
    set((state) => {
      const parent = getParentDir(path);
      const entries = state.directoryCache.get(parent);
      if (!entries) return state;
      const index = entries.findIndex((entry) => entry.path === path);
      if (index === -1 || entries[index].modified_at === modifiedAt) return state;
      const next = entries.slice();
      next[index] = { ...entries[index], modified_at: modifiedAt };
      const cache = new Map(state.directoryCache);
      cache.set(parent, next);
      return { directoryCache: cache };
    });
  },

  rewriteExpandedDir: (oldPath: string, newPath: string) => {
    set((state) => {
      const dirPrefix = `${oldPath}/`;
      const next = new Set<string>();
      let changed = false;

      for (const dir of state.expandedDirs) {
        if (dir === oldPath) {
          next.add(newPath);
          changed = true;
        } else if (dir.startsWith(dirPrefix)) {
          next.add(newPath + dir.slice(oldPath.length));
          changed = true;
        } else {
          next.add(dir);
        }
      }

      if (!changed) return state;

      // Also rekey directory cache entries under the old prefix
      const cache = new Map<string, DirEntry[]>();
      for (const [key, entries] of state.directoryCache) {
        if (key === oldPath) {
          cache.set(newPath, entries);
        } else if (key.startsWith(dirPrefix)) {
          cache.set(newPath + key.slice(oldPath.length), entries);
        } else {
          cache.set(key, entries);
        }
      }

      return { expandedDirs: next, directoryCache: cache };
    });
  },

  hydratePinnedFiles: async (root: string) => {
    const pinnedFiles = await loadPinnedFiles(root);
    if (get().root !== root) return;
    set({ pinnedFiles });
  },

  togglePinnedFile: (path: string) => {
    const root = get().root;
    if (!root || !path.startsWith(`${root}/`)) return;

    let next: string[] = [];
    set((state) => {
      next = state.pinnedFiles.includes(path)
        ? withoutPath(state.pinnedFiles, path)
        : [path, ...state.pinnedFiles];
      return { pinnedFiles: next };
    });
    persistPinnedFiles(root, next);
  },

  removePinnedFile: (path: string) => {
    const root = get().root;
    if (!root) return;

    let next: string[] | null = null;
    set((state) => {
      if (!state.pinnedFiles.includes(path)) return state;
      const updated = withoutPath(state.pinnedFiles, path);
      next = updated;
      return { pinnedFiles: updated };
    });
    if (next) persistPinnedFiles(root, next);
  },

  removePinnedFilesWithPrefix: (prefix: string) => {
    const root = get().root;
    if (!root) return;

    const prefixWithSlash = `${prefix}/`;
    let next: string[] | null = null;
    set((state) => {
      const filtered = state.pinnedFiles.filter(
        (path) => path !== prefix && !path.startsWith(prefixWithSlash),
      );
      if (filtered.length === state.pinnedFiles.length) return state;
      next = filtered;
      return { pinnedFiles: filtered };
    });
    if (next) persistPinnedFiles(root, next);
  },

  rewritePinnedPath: (oldPath: string, newPath: string) => {
    const root = get().root;
    if (!root) return;

    const oldPrefix = `${oldPath}/`;
    let next: string[] | null = null;
    set((state) => {
      let changed = false;
      const rewritten = state.pinnedFiles.map((path) => {
        if (path === oldPath) {
          changed = true;
          return newPath;
        }
        if (path.startsWith(oldPrefix)) {
          changed = true;
          return newPath + path.slice(oldPath.length);
        }
        return path;
      });
      if (!changed) return state;
      const updated = dedupe(rewritten);
      next = updated;
      return { pinnedFiles: updated };
    });
    if (next) persistPinnedFiles(root, next);
  },

  bumpSidebarMetadataVersion: () => {
    set((state) => ({ sidebarMetadataVersion: state.sidebarMetadataVersion + 1 }));
  },

  removeRecentWorkspace: async (path: string) => {
    await tauri.removeRecentWorkspace(path);
    set((state) => ({
      recentWorkspaces: state.recentWorkspaces.filter((p) => p !== path),
    }));
  },
}));

// Recent workspaces are hydrated by resolveStartup() via get_startup_state before the first render.

// Single write path keeping a virtual workspace's members in step with its tabs:
// a note that becomes active in it (followed link, back/forward, a search
// result) joins the list, so it shows in the sidebar and is watched for
// outside changes like the rest. Registered unconditionally (no SSR here) so
// unit tests exercise it.
useEditorStore.subscribe((state, prev) => {
  const path = state.activeFilePath;
  if (!path || path === prev.activeFilePath) return;
  const { virtualFiles, virtualFolders, addVirtualFiles } = useWorkspaceStore.getState();
  if (!virtualFiles || virtualFiles.includes(path)) return;
  // Notes inside a listed folder already belong to the workspace.
  if (virtualFolders?.some((folder) => path.startsWith(`${folder}/`))) return;
  addVirtualFiles([path]).catch((error: unknown) => {
    console.error("Failed to add a note to the virtual workspace", error);
  });
});

/** Where this window's open tabs are saved: the folder, or the virtual
 *  workspace's workspace file. */
export function sessionKey(): string | null {
  const { root, virtualManifest } = useWorkspaceStore.getState();
  return root ?? virtualManifest;
}

// Save session whenever tabs change (debounced) and on window close
if (typeof window !== "undefined") {
  let sessionSaveTimer: ReturnType<typeof setTimeout> | null = null;

  useEditorStore.subscribe((state, prev) => {
    if (state.tabs === prev.tabs && state.activeTabId === prev.activeTabId) return;
    if (sessionSaveTimer) clearTimeout(sessionSaveTimer);
    sessionSaveTimer = setTimeout(() => {
      // Keyed by the folder, or a virtual workspace's workspace file; an
      // empty window has no session.
      const key = sessionKey();
      if (!key) return;
      const snapshot = getEditorSessionSnapshot(useEditorStore.getState());
      void saveSession(key, snapshot.tabs, snapshot.activeIndex);
    }, 500);
  });

  window.addEventListener("beforeunload", () => {
    if (sessionSaveTimer) clearTimeout(sessionSaveTimer);
    const key = sessionKey();
    if (!key) return;
    const snapshot = getEditorSessionSnapshot(useEditorStore.getState());
    void saveSession(key, snapshot.tabs, snapshot.activeIndex);
  });
}
