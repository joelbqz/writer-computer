import { Menu } from "@tauri-apps/api/menu/menu";
import { CheckMenuItem } from "@tauri-apps/api/menu/checkMenuItem";
import { LogicalPosition } from "@tauri-apps/api/dpi";
import type { IconSvgElement } from "@hugeicons/react";
import {
  HierarchyIcon,
  LeftToRightListBulletIcon,
  TextAlignLeftIcon,
  TextIcon,
} from "@hugeicons/core-free-icons";
import { convertEntry, type YamlEntry, type YamlEntryKind } from "@/lib/yaml-entries";

// One registry drives the row's type button and its menu; key order is menu order.
export const FRONTMATTER_KINDS = {
  text: { label: "Text", icon: TextIcon },
  multiline: { label: "Multiline text", icon: TextAlignLeftIcon },
  list: { label: "List", icon: LeftToRightListBulletIcon },
  yaml: { label: "Object", icon: HierarchyIcon },
} satisfies Record<YamlEntryKind, { label: string; icon: IconSvgElement }>;

export function buildFrontmatterTypeMenuSpec(
  entry: YamlEntry,
  onSelect: (kind: YamlEntryKind) => void,
): Array<{
  id: YamlEntryKind;
  text: string;
  checked: boolean;
  enabled: boolean;
  action: () => void;
}> {
  return (Object.keys(FRONTMATTER_KINDS) as YamlEntryKind[]).map((kind) => ({
    id: kind,
    text: FRONTMATTER_KINDS[kind].label,
    checked: kind === entry.kind,
    enabled: convertEntry(entry, kind) !== null,
    action: () => onSelect(kind),
  }));
}

// With no `at`, the menu opens at the pointer.
export async function showFrontmatterTypeMenu(
  entry: YamlEntry,
  onSelect: (kind: YamlEntryKind) => void,
  at?: { x: number; y: number },
): Promise<void> {
  const items = await Promise.all(
    buildFrontmatterTypeMenuSpec(entry, onSelect).map((item) => CheckMenuItem.new(item)),
  );
  const menu = await Menu.new({ items });
  await menu.popup(at ? new LogicalPosition(at.x, at.y) : undefined);
}
