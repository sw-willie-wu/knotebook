import "@/i18n/references-strings";
import { useEffect, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { PaneResizeHandle } from "@/components/PaneResizeHandle";
import { focusFromCorner } from "@/components/corner-stack-state";
import { cardSurface } from "@/components/ui/card";
import { X } from "@/components/ui/icons";
import {
  useVersionsPanelPlacement,
  VERSIONS_PANEL_WIDTH_DEFAULT,
  VERSIONS_PANEL_WIDTH_MAX,
  VERSIONS_PANEL_WIDTH_MIN,
  VERSIONS_PANEL_WIDTH_STEP,
  useSharedPanelWidth,
} from "@/components/versions/versions-panel-width";
import { useReferences } from "@/lib/references-context";
import { cn } from "@/lib/utils";
import { PanelOwnerLabel } from "@/components/split/panel-owner";

export function ReferencesPanelShell({
  width,
  onWidthChange,
  subtitle,
  headerActions,
  focusAfterClose,
  children,
}: {
  width: number;
  onWidthChange: (px: number, commit: boolean) => void;
  subtitle: string;
  headerActions?: ReactNode;
  focusAfterClose: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const { close: closeReferences } = useReferences();
  const close = () => {
    closeReferences();
    requestAnimationFrame(() => focusAfterClose());
  };
  const { asideRef, shownWidth, handleWidthChange } = useSharedPanelWidth(width, onWidthChange);
  const placement = useVersionsPanelPlacement();
  // Opened from a bubble, or from a panel that just unmounted (focus is then on the page). The panel also remounts on every note switch
  // while it stays open: focus that is somewhere else stays there.
  useEffect(() => {
    if (focusFromCorner()) asideRef.current?.focus({ preventScroll: true });
  }, [asideRef]);

  return (
    <aside ref={asideRef} data-testid="references-panel" aria-label={t("references.title")} tabIndex={-1} className={cn(cardSurface, "flex shrink-0 flex-col outline-none", placement)}>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[inherit]">
        <div className="flex items-start justify-between gap-2 px-3 pt-3">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold">{t("references.title")}</h2>
            <p className="mt-0.5 text-[11px] leading-snug text-muted-foreground">{subtitle}</p>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {headerActions}
            <button type="button" aria-label={t("references.close")} onClick={close} className="rounded-sm p-1 text-muted-foreground hover:bg-accent hover:text-accent-foreground">
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        <PanelOwnerLabel />
        {children}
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
