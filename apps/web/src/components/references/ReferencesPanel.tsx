import "@/i18n/references-strings";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { PaneResizeHandle } from "@/components/PaneResizeHandle";
import { focusCornerBubble, focusFromCorner } from "@/components/corner-stack-state";
import { cardSurface } from "@/components/ui/card";
import { X } from "@/components/ui/icons";
import { ChangeLog } from "@/components/ui/icons-extra";
import {
  VERSIONS_PANEL_PLACEMENT,
  VERSIONS_PANEL_WIDTH_DEFAULT,
  VERSIONS_PANEL_WIDTH_MAX,
  VERSIONS_PANEL_WIDTH_MIN,
  VERSIONS_PANEL_WIDTH_STEP,
  useSharedPanelWidth,
} from "@/components/versions/versions-panel-width";
import { useReferences } from "@/lib/references-context";
import { cn } from "@/lib/utils";
import { ReferenceLog } from "./ReferenceLog";
import { ReferencesContent, type ReferencesContentProps } from "./ReferencesContent";

export function ReferencesPanel({ width, onWidthChange, ...contentProps }: { width: number; onWidthChange: (px: number, commit: boolean) => void } & ReferencesContentProps) {
  const { t } = useTranslation();
  const { close: closeReferences, view, showLog, showList } = useReferences();
  // As with Esc, the bubble takes the focus the ✕ had.
  const close = () => {
    closeReferences();
    requestAnimationFrame(() => focusCornerBubble("references-bubble"));
  };
  const logButtonRef = useRef<HTMLButtonElement>(null);
  const backToList = () => {
    showList();
    requestAnimationFrame(() => logButtonRef.current?.focus());
  };
  const { asideRef, shownWidth, handleWidthChange } = useSharedPanelWidth(width, onWidthChange);
  // Opened from a bubble, or from a panel that just unmounted (focus is then on the page). The panel also remounts on every note switch
  // while it stays open: focus that is somewhere else stays there.
  useEffect(() => {
    if (focusFromCorner()) asideRef.current?.focus({ preventScroll: true });
  }, [asideRef]);

  return (
    <aside ref={asideRef} data-testid="references-panel" aria-label={t("references.title")} tabIndex={-1} className={cn(cardSurface, "flex shrink-0 flex-col outline-none", VERSIONS_PANEL_PLACEMENT)}>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[inherit]">
        <div className="flex items-start justify-between gap-2 px-3 pt-3">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold">{t("references.title")}</h2>
            <p className="mt-0.5 text-[11px] leading-snug text-muted-foreground">{t("references.removeOnlyHint")}</p>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              ref={logButtonRef}
              type="button"
              aria-label={t("references.changeLog")}
              title={t("references.changeLog")}
              aria-pressed={view === "log"}
              onClick={view === "log" ? showList : showLog}
              className="rounded-sm p-1 text-muted-foreground hover:bg-accent hover:text-accent-foreground aria-pressed:bg-accent aria-pressed:text-accent-foreground"
            >
              <ChangeLog aria-hidden="true" className="h-4 w-4" />
            </button>
            <button type="button" aria-label={t("references.close")} onClick={close} className="rounded-sm p-1 text-muted-foreground hover:bg-accent hover:text-accent-foreground">
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        {view === "log" && <ReferenceLog onBack={backToList} />}
        {/* Stays mounted behind the log: unmounting it would abort the uploads it owns. */}
        <div hidden={view === "log"} className="contents">
          <ReferencesContent {...contentProps} />
        </div>
      </div>
      <PaneResizeHandle
        width={shownWidth}
        onChange={handleWidthChange}
        min={VERSIONS_PANEL_WIDTH_MIN}
        max={VERSIONS_PANEL_WIDTH_MAX}
        defaultWidth={VERSIONS_PANEL_WIDTH_DEFAULT}
        step={VERSIONS_PANEL_WIDTH_STEP}
        edge="left"
        label={t("references.resize")}
        placementClassName="right-full"
      />
    </aside>
  );
}
