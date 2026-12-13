import { useEffect } from "react";
import { useUIStore } from "@/stores/ui-store";
import { useEditorStore } from "@/stores/editor-store";
import { useWorkspaceStore } from "@/stores/workspace-store";
import { toggleSidebar } from "@/hooks/use-sidebar";
import { resetZoom, zoomIn, zoomOut } from "@/hooks/zoom-api";
import { closeWindow } from "@/lib/tauri";

function isEditableTargetFocused(): boolean {
  const active = document.activeElement;
  if (!active) return false;
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return true;
  if ((active as HTMLElement).isContentEditable) return true;
  // CodeMirror editors render a contenteditable inside .cm-editor
  return active.closest(".cm-editor") !== null;
}

export function useKeyboardShortcuts() {
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      const mod = e.metaKey || e.ctrlKey;

      // Read current state at event time
      const { openCommandPalette } = useUIStore.getState();
      const { root, virtualFiles } = useWorkspaceStore.getState();
      const hasWorkspace = root !== null || virtualFiles !== null;
      const {
        tabs,
        activeTabId,
        activeFilePath,
        setActiveTab,
        openNewTab,
        closeActiveTab,
        navigateBack,
        navigateForward,
      } = useEditorStore.getState();

      // Alt+Arrow: history navigation when no editable target is focused;
      // inside the editor, let CodeMirror handle word-wise cursor motion.
      if (e.altKey && !e.shiftKey && e.key === "ArrowLeft" && !isEditableTargetFocused()) {
        e.preventDefault();
        void navigateBack();
        return;
      }

      if (e.altKey && !e.shiftKey && e.key === "ArrowRight" && !isEditableTargetFocused()) {
        e.preventDefault();
        void navigateForward();
        return;
      }

      // Cmd+P / Cmd+Shift+P — unified search (files + commands). Without a
      // folder there is no index; the palette searches the global recents.
      if (mod && (e.key === "p" || e.key === "P")) {
        e.preventDefault();
        openCommandPalette("search");
        return;
      }

      // Cmd+W — close current tab. Once the launcher is the only tab left
      // there is nothing to close (closing it would just recreate it), so
      // close the window instead; Rust turns that into a hide for the main
      // window (see `attach_window_handlers`). Any other tab, including
      // Settings, closes like a file tab.
      if (mod && e.key === "w") {
        e.preventDefault();
        const onlyLauncherLeft = tabs.every((tab) => tab.location.kind === "launcher");
        if (onlyLauncherLeft && tabs.length <= 1) {
          void closeWindow();
          return;
        }
        if (activeTabId) closeActiveTab();
        return;
      }

      // Cmd+\ — toggle sidebar
      if (mod && e.key === "\\") {
        e.preventDefault();
        toggleSidebar();
        return;
      }

      // Cmd+N — create new note. Without a folder it goes next to the
      // active note, so it needs one.
      if (mod && e.key === "n") {
        e.preventDefault();
        if (root || activeFilePath) openCommandPalette("create-file");
        return;
      }

      // Cmd+O — same as Cmd+P
      if (mod && e.key === "o") {
        e.preventDefault();
        openCommandPalette("search");
        return;
      }

      // Cmd+T — new tab
      if (mod && e.key === "t") {
        e.preventDefault();
        if (hasWorkspace) openNewTab();
        return;
      }

      // Ctrl+Tab / Ctrl+Shift+Tab — cycle tabs
      if (e.ctrlKey && e.key === "Tab") {
        e.preventDefault();
        if (tabs.length === 0 || !activeTabId) return;
        const idx = tabs.findIndex((tab) => tab.id === activeTabId);
        if (idx === -1) return;
        const next = e.shiftKey ? (idx - 1 + tabs.length) % tabs.length : (idx + 1) % tabs.length;
        setActiveTab(tabs[next]!.id);
        return;
      }

      // Cmd+= / Cmd++ / Cmd+numpad + — zoom in; Cmd+- — zoom out; Cmd+0 —
      // actual size. Editor text zoom (a percent on top of Font Size), so it
      // needs no workspace. Alt chords are
      // left alone: Cmd+Alt+0 is the editor's "strip heading".
      if (mod && !e.altKey) {
        if (e.key === "=" || e.key === "+" || e.code === "NumpadAdd") {
          e.preventDefault();
          zoomIn();
          return;
        }
        if (e.key === "-" || e.key === "_" || e.code === "NumpadSubtract") {
          e.preventDefault();
          zoomOut();
          return;
        }
        if (e.key === "0" || e.code === "Digit0" || e.code === "Numpad0") {
          e.preventDefault();
          resetZoom();
          return;
        }
      }

      // Cmd+1 through Cmd+9 — jump to Nth tab
      if (mod && e.key >= "1" && e.key <= "9") {
        e.preventDefault();
        const n = parseInt(e.key) - 1;
        if (n < tabs.length) {
          setActiveTab(tabs[n]!.id);
        }
        return;
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);
}
