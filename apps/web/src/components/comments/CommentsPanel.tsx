import "@/i18n/comments-strings";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import type * as Y from "yjs";
import { PaneResizeHandle } from "@/components/PaneResizeHandle";
import { focusFromCorner, useFocusCornerBubble } from "@/components/corner-stack-state";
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
import { useComments } from "@/lib/comments-context";
import { cn } from "@/lib/utils";
import { CommentThread } from "./CommentThread";
import { PanelOwnerLabel } from "@/components/split/panel-owner";

export function CommentsPanel({ doc, width, onWidthChange }: { doc: Y.Doc; width: number; onWidthChange: (px: number, commit: boolean) => void }) {
  const { t } = useTranslation();
  const { close: closeComments, noteId } = useComments();
  const focusBubble = useFocusCornerBubble();
  // As with Esc, the bubble takes the focus the ✕ had.
  const close = () => {
    closeComments();
    requestAnimationFrame(() => focusBubble("comments-bubble"));
  };
  const { asideRef, shownWidth, handleWidthChange } = useSharedPanelWidth(width, onWidthChange);
  const placement = useVersionsPanelPlacement();
  // Opened from a bubble, or from the version history panel that just unmounted (focus is then on the page). The panel also remounts on
  // every note switch while it stays open: focus that is somewhere else stays there.
  useEffect(() => {
    if (focusFromCorner()) asideRef.current?.querySelector("textarea")?.focus({ preventScroll: true });
  }, [asideRef]);
  return (
    <aside ref={asideRef} data-testid="comments-panel" aria-label={t("comments.title")} className={cn(cardSurface, "flex shrink-0 flex-col", placement)}>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[inherit]">
        <div className="flex items-center justify-between px-3 pt-3">
          <h2 className="text-sm font-semibold">{t("comments.title")}</h2>
          <button type="button" aria-label={t("comments.close")} onClick={close} className="rounded-sm p-1 text-muted-foreground hover:bg-accent hover:text-accent-foreground">
            <X className="h-4 w-4" />
          </button>
        </div>
        <PanelOwnerLabel />
        <CommentThread key={noteId ?? ""} doc={doc} />
      </div>
      <PaneResizeHandle
        width={shownWidth}
        onChange={handleWidthChange}
        min={VERSIONS_PANEL_WIDTH_MIN}
        max={VERSIONS_PANEL_WIDTH_MAX}
        defaultWidth={VERSIONS_PANEL_WIDTH_DEFAULT}
        step={VERSIONS_PANEL_WIDTH_STEP}
        edge="left"
        label={t("comments.resize")}
        placementClassName="right-full"
      />
    </aside>
  );
}
