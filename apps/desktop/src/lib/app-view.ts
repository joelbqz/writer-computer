export type AppView = "compact-file" | "workspace-editor" | "workspace-welcome";

/**
 * Pick what a window renders. With no workspace open the welcome screen
 * stands in for the launcher, so any other active page (Settings, opened
 * with Cmd+, or the palette) still shows. Without this, opening Settings
 * before a workspace changed nothing on screen.
 */
export function resolveAppView(
  root: string | null,
  chromeMode: "workspace" | "compact-file",
  activeTabKind: string | null = null,
): AppView {
  if (chromeMode === "compact-file") return "compact-file";
  if (root) return "workspace-editor";
  return activeTabKind === null || activeTabKind === "launcher"
    ? "workspace-welcome"
    : "workspace-editor";
}
