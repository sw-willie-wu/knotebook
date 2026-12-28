import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate } from "react-router";
import { holdNoteConnection } from "@/collab/note-connection";
import { PaneResizeHandle } from "@/components/PaneResizeHandle";
import { Button } from "@/components/ui/button";
import { Link } from "@/components/ui/icons";
import { ArrowLeftRight } from "@/components/ui/icons-extra";
import "@/i18n/split-strings";
import { useOpenNotePages } from "@/lib/note-page-bridge";
import { SPLIT_DIVIDER } from "@/lib/split-layout";
import { useSplitPanelHost } from "@/lib/split-panel-host";
import { noteRouteParamsKey, withPaneNoteId } from "@/lib/split-pane";
import { clampSplitRatio, readSplitRatio, SPLIT_NOTE_MIN_SIZE, writeSplitRatio, type SplitOrientation } from "@/lib/split-ratio";
import { cn } from "@/lib/utils";
import { swapPanel } from "./split-view-panels";
import { useSyncScroll } from "./use-sync-scroll";
import { useWheelHandoff } from "./use-wheel-handoff";

export const SPLIT_DIVIDER_STEP = 16;
/** Covers the first note's re-resolve after a swap; the arriving editors normally end the hold at once. */
export const SPLIT_SWAP_HOLD_MS = 2_000;

export interface SplitRatio {
  orientation: SplitOrientation;
  /** Share of the first note on screen: the remembered one, clamped to the current size. */
  shown: number;
  remembered: number;
  /** The notes area along the divider's axis, the divider included. */
  axisSize: number;
  set(ratio: number, commit: boolean): void;
}

/** Remembered per orientation; a drag updates only this session's value until it is let go. */
export function useSplitRatio(orientation: SplitOrientation, axisSize: number): SplitRatio {
  const [ratios, setRatios] = useState(() => ({ row: readSplitRatio("row"), stacked: readSplitRatio("stacked") }));
  const set = useCallback(
    (ratio: number, commit: boolean) => {
      setRatios((previous) => (previous[orientation] === ratio ? previous : { ...previous, [orientation]: ratio }));
      if (commit) writeSplitRatio(orientation, ratio);
    },
    [orientation],
  );
  const remembered = ratios[orientation];
  return { orientation, shown: clampSplitRatio(remembered, axisSize, orientation), remembered, axisSize, set };
}

/** Null while the first note is still opening. */
function useSwap(secondId: string | undefined): (() => void) | null {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const paramsKey = noteRouteParamsKey(pathname);
  const first = useOpenNotePages().find((page) => page.side === "first");
  const firstId = first !== undefined && first.paramsKey === paramsKey ? first.noteId : undefined;
  const host = useSplitPanelHost();
  const swap = useCallback(() => {
    if (firstId === undefined || secondId === undefined) return;
    if (host !== null) swapPanel(host);
    holdNoteConnection(firstId, SPLIT_SWAP_HOLD_MS);
    holdNoteConnection(secondId, SPLIT_SWAP_HOLD_MS);
    // By id: the route resolves from the second view's cached note (the same query key), then writes the canonical path. The
    // hash belonged to the first note.
    void navigate({ pathname: `/notes/${encodeURIComponent(secondId)}`, search: withPaneNoteId("", firstId) }, { replace: true });
  }, [navigate, firstId, secondId, host]);
  return firstId === undefined || secondId === undefined || firstId === secondId ? null : swap;
}

export function SplitDivider({ ratio, secondId, shown }: { ratio: SplitRatio; secondId: string | undefined; shown: boolean }) {
  const { t } = useTranslation();
  const swap = useSwap(secondId);
  // Not stored: it starts off each time the compare view opens.
  const [syncScroll, setSyncScroll] = useState(false);
  const self = useRef<HTMLDivElement>(null);
  useSyncScroll(self, syncScroll && shown);
  // In sync, both notes move whichever of them the wheel reaches.
  useWheelHandoff(self, shown && !syncScroll);
  const stacked = ratio.orientation === "stacked";
  const content = Math.max(0, ratio.axisSize - SPLIT_DIVIDER);
  const min = SPLIT_NOTE_MIN_SIZE[ratio.orientation];
  const width = Math.round(ratio.shown * content);
  const resetting = useRef(false);
  const dragFrom = useRef<{ px: number; ratio: number } | null>(null);
  const onChange = (px: number, commit: boolean) => {
    if (!commit) dragFrom.current ??= { px: width, ratio: ratio.remembered };
    const from = dragFrom.current ?? { px: width, ratio: ratio.remembered };
    const reset = resetting.current;
    if (commit) {
      dragFrom.current = null;
      resetting.current = false;
    }
    if (content <= 0) return;
    // A press without movement, or a key at either end, commits the size it started from: storing it would replace the
    // remembered ratio with the clamped one. A double-click reports half and half, which can equal it at the narrowest width.
    // The moves before it already set this session's ratio to the clamped share, so put the remembered one back.
    if (commit && !reset && px === from.px) {
      ratio.set(from.ratio, false);
      return;
    }
    ratio.set(px / content, commit);
  };
  const handle = {
    width,
    onChange,
    min,
    max: Math.max(min, content - min),
    defaultWidth: content / 2,
    step: SPLIT_DIVIDER_STEP,
    label: t("split.resize"),
    valueText: `${Math.round(ratio.shown * 100)}%`,
  };
  return (
    <div
      ref={self}
      className={cn("relative shrink-0", stacked ? "h-3" : "w-3", !shown && "hidden")}
      onDoubleClickCapture={(event) => {
        if (event.target instanceof Element && event.target.closest('[role="separator"]')) resetting.current = true;
      }}
    >
      {stacked ? (
        <PaneResizeHandle {...handle} orientation="horizontal" edge="bottom" placementClassName="top-0" />
      ) : (
        <PaneResizeHandle {...handle} edge="right" placementClassName="left-0" />
      )}
      {/* At the divider's start, away from the close buttons at the end of each header. */}
      <div className={stacked ? "absolute top-1/2 left-2 z-10 flex -translate-y-1/2 gap-1" : "absolute top-2 left-1/2 z-10 flex -translate-x-1/2 flex-col gap-1"}>
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="bg-card aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          aria-label={t("split.swap")}
          title={t("split.swap")}
          // Not `disabled`: a swap makes it unavailable until the first note re-registers, and `disabled` would drop keyboard focus to the page.
          aria-disabled={swap === null ? true : undefined}
          onClick={() => swap?.()}
        >
          <ArrowLeftRight className={cn("h-4 w-4", stacked && "rotate-90")} />
        </Button>
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="bg-card aria-pressed:bg-brand-soft-strong aria-pressed:hover:bg-brand-deep"
          aria-label={t("split.syncScroll")}
          title={t("split.syncScroll")}
          aria-pressed={syncScroll}
          onClick={() => setSyncScroll((on) => !on)}
        >
          <Link aria-hidden="true" className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}
