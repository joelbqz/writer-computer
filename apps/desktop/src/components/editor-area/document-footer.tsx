import type { MouseEvent } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import { MoreHorizontalIcon } from "@hugeicons/core-free-icons";
import { useFileStats } from "@/hooks/use-tabs";
import { useBooleanSetting, useSetSetting } from "@/hooks/use-settings";
import {
  FOOTER_METRICS,
  showFooterContextMenu,
  type FooterMenuSettingKey,
} from "./footer-context-menu";

function FooterMetric({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="text-[var(--text-muted)]">{value.toLocaleString()}</span>
      <span>{label}</span>
    </div>
  );
}

export function DocumentFooter({ filePath }: { filePath: string }) {
  const stats = useFileStats(filePath);
  const setSetting = useSetSetting();
  const values: Record<FooterMenuSettingKey, boolean> = {
    "editor.read-only": useBooleanSetting("editor.read-only", false),
    "statusbar.show-words": useBooleanSetting("statusbar.show-words"),
    "statusbar.show-characters": useBooleanSetting("statusbar.show-characters"),
    "statusbar.show-paragraphs": useBooleanSetting("statusbar.show-paragraphs"),
  };
  const visibleMetrics = FOOTER_METRICS.filter((metric) => values[metric.settingKey]);

  const showMenu = (at?: { x: number; y: number }) => {
    void showFooterContextMenu(
      {
        values,
        onToggle: (key, value) => {
          void setSetting(key, value);
        },
      },
      at,
    ).catch((error) => {
      console.error("[footer] Failed to show the options menu:", error);
    });
  };

  const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    showMenu();
  };

  const handleMenuButtonClick = (event: MouseEvent<HTMLButtonElement>) => {
    // Drop the menu down from the button's bottom-left corner.
    const rect = event.currentTarget.getBoundingClientRect();
    showMenu({ x: rect.left, y: rect.bottom + 4 });
  };

  return (
    <div
      data-document-footer
      onContextMenu={handleContextMenu}
      className="flex absolute bottom-0 w-full z-10 h-11 shrink-0 items-center justify-end gap-5 px-6 text-[13px] leading-[1.15] text-[var(--text-muted)] md:px-8"
    >
      {values["editor.read-only"] && <span>Read-only</span>}
      {visibleMetrics.map((metric) => (
        <FooterMetric
          key={metric.settingKey}
          label={metric.footerLabel}
          value={stats[metric.statKey]}
        />
      ))}
      <button
        type="button"
        // Keep focus (and the caret) in the editor while the menu is open.
        onMouseDown={(event) => event.preventDefault()}
        onClick={handleMenuButtonClick}
        className="-mx-1.5 flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-icon-muted)] transition-colors hover:bg-[var(--surface-subtle)] hover:text-[var(--text-secondary)]"
        title="Note options"
        aria-label="Note options"
      >
        <HugeiconsIcon icon={MoreHorizontalIcon} size={16} color="currentColor" strokeWidth={2} />
      </button>
    </div>
  );
}
