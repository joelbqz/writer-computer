import { Menu } from "@tauri-apps/api/menu/menu";
import { CheckMenuItem } from "@tauri-apps/api/menu/checkMenuItem";
import { PredefinedMenuItem } from "@tauri-apps/api/menu/predefinedMenuItem";
import { LogicalPosition } from "@tauri-apps/api/dpi";
import type { DocumentStats } from "@/lib/document-stats";

/**
 * Registry of the footer metrics: which stat each one shows, the label
 * rendered in the footer, the label shown in the options menu, and the
 * setting key that controls its visibility. The footer and its menu both
 * iterate this list — add a metric here and both stay in sync.
 */
export const FOOTER_METRICS = [
  {
    settingKey: "statusbar.show-words",
    statKey: "words",
    footerLabel: "words",
    menuLabel: "Words",
  },
  {
    settingKey: "statusbar.show-characters",
    statKey: "characters",
    footerLabel: "characters",
    menuLabel: "Characters",
  },
  {
    settingKey: "statusbar.show-paragraphs",
    statKey: "paragraphs",
    footerLabel: "paragraphs",
    menuLabel: "Paragraphs",
  },
] as const satisfies ReadonlyArray<{
  settingKey: string;
  statKey: keyof DocumentStats;
  footerLabel: string;
  menuLabel: string;
}>;

export type FooterMetricSettingKey = (typeof FOOTER_METRICS)[number]["settingKey"];

/**
 * Note options that aren't footer metrics, listed above the metrics in the
 * menu. Each is a boolean setting toggled by a check item.
 */
export const NOTE_OPTIONS = [{ settingKey: "editor.read-only", menuLabel: "Read-only" }] as const;

export type NoteOptionSettingKey = (typeof NOTE_OPTIONS)[number]["settingKey"];

/** Every boolean setting the footer menu can toggle. */
export type FooterMenuSettingKey = NoteOptionSettingKey | FooterMetricSettingKey;

export const FOOTER_MENU_SETTING_KEYS: readonly FooterMenuSettingKey[] = [
  ...NOTE_OPTIONS.map((option) => option.settingKey),
  ...FOOTER_METRICS.map((metric) => metric.settingKey),
];

export interface FooterContextMenuState {
  /** Current value per setting key. */
  values: Record<FooterMenuSettingKey, boolean>;
  /** Called with the setting key and its new value. */
  onToggle: (key: FooterMenuSettingKey, value: boolean) => void;
}

export type FooterMenuEntry =
  | { kind: "check"; id: FooterMenuSettingKey; text: string; checked: boolean; action: () => void }
  | { kind: "separator" };

/**
 * Build the entries for the footer options menu: the note options, a
 * separator, then every metric (checked = currently visible, so a hidden
 * metric can be re-shown from the same menu). Pulled out from
 * `showFooterContextMenu` so it can be unit-tested without the Tauri runtime.
 */
export function buildFooterMenuItemsSpec(state: FooterContextMenuState): FooterMenuEntry[] {
  const check = (settingKey: FooterMenuSettingKey, menuLabel: string): FooterMenuEntry => ({
    kind: "check",
    id: settingKey,
    text: menuLabel,
    checked: state.values[settingKey],
    action: () => state.onToggle(settingKey, !state.values[settingKey]),
  });
  return [
    ...NOTE_OPTIONS.map(({ settingKey, menuLabel }) => check(settingKey, menuLabel)),
    { kind: "separator" },
    ...FOOTER_METRICS.map(({ settingKey, menuLabel }) => check(settingKey, menuLabel)),
  ];
}

/**
 * Build a Tauri native menu and pop it up: at `at` (logical window
 * coordinates) when given, else at the cursor. The menu dismisses through the
 * OS, not via JS.
 */
export async function showFooterContextMenu(
  state: FooterContextMenuState,
  at?: { x: number; y: number },
): Promise<void> {
  const spec = buildFooterMenuItemsSpec(state);

  const items = await Promise.all(
    spec.map((entry) =>
      entry.kind === "separator"
        ? PredefinedMenuItem.new({ item: "Separator" })
        : CheckMenuItem.new({
            id: entry.id,
            text: entry.text,
            checked: entry.checked,
            action: entry.action,
          }),
    ),
  );

  const menu = await Menu.new({ items });
  await menu.popup(at ? new LogicalPosition(at.x, at.y) : undefined);
}
