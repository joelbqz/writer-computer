export type AppView = "workspace-editor" | "workspace-welcome";

/**
 * Pick what a window renders. With no workspace (folder or virtual) the
 * welcome screen stands in for the launcher, so any other active page
 * (Settings) still shows.
 */
export function resolveAppView(
  hasWorkspace: boolean,
  activeTabKind: string | null = null,
): AppView {
  if (hasWorkspace) return "workspace-editor";
  return activeTabKind === null || activeTabKind === "launcher"
    ? "workspace-welcome"
    : "workspace-editor";
}
