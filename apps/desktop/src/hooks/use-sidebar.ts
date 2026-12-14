import { create } from "zustand";
import { useSettingsStore } from "@/stores/settings-store";

// A window opened on a virtual workspace starts with its sidebar closed (one
// file) or open (several), whatever `appearance.sidebar-visible` says,
// without changing that setting for other windows. The override lives only in this window's JS (every
// window has its own stores) and is dropped the first time the user shows
// or hides the sidebar, which then writes the setting as usual.
const useSidebarOverride = create<{ visible: boolean | null }>(() => ({ visible: null }));

/** Show or hide the sidebar in this window only, until the user toggles it. */
export function setSidebarVisibleInThisWindow(visible: boolean) {
  useSidebarOverride.setState({ visible });
}

export function isSidebarVisibleNow() {
  const override = useSidebarOverride.getState().visible;
  if (override !== null) return override;
  return useSettingsStore.getState().settings["appearance.sidebar-visible"] !== false;
}

/** The one write path for showing or hiding the sidebar. */
export async function setSidebarVisible(visible: boolean) {
  useSidebarOverride.setState({ visible: null });
  if ((useSettingsStore.getState().settings["appearance.sidebar-visible"] !== false) === visible) {
    return;
  }
  await useSettingsStore.getState().setSetting("appearance.sidebar-visible", visible);
}

export function toggleSidebar() {
  void setSidebarVisible(!isSidebarVisibleNow());
}

export function useSidebar() {
  const override = useSidebarOverride((state) => state.visible);
  const settingVisible = useSettingsStore(
    (state) => (state.settings["appearance.sidebar-visible"] as boolean | undefined) ?? true,
  );
  const isSidebarVisible = override ?? settingVisible;
  const sidebarWidth =
    useSettingsStore((state) => state.settings["appearance.sidebar-width"] as number | undefined) ??
    240;
  const setSetting = useSettingsStore((state) => state.setSetting);

  return {
    isSidebarCollapsed: !isSidebarVisible,
    isSidebarVisible,
    sidebarWidth,
    setSidebarWidth: (width: number) => setSetting("appearance.sidebar-width", width),
    toggleSidebar,
  };
}
