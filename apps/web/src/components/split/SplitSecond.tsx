import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import "@/i18n/split-strings";
import { useHistoryLocation } from "@/lib/real-location";
import type { PaneAnchor } from "@/lib/split-open-plan";
import { readPaneNoteId } from "@/lib/split-pane";
import { cn } from "@/lib/utils";
import { NoteView } from "@/pages/note-view/NoteView";
import { focusNoteTitle } from "./focus-note-title";
import { SplitDivider, useSplitRatio } from "./SplitDivider";
import { otherSplitPart } from "./use-split-note-actions";

/**
 * The second note and the space before it. Not keyed by note: like the first view, it changes note in place. Mounted while
 * hidden, so a window too small for two notes doesn't lose its editor, scroll or connection.
 */
export function SplitSecond({
  noteId,
  initialAnchor,
  shown,
  stacked,
  axisSize,
}: {
  noteId: string | undefined;
  initialAnchor: PaneAnchor | undefined;
  shown: boolean;
  stacked: boolean;
  /** The notes area along the divider's axis. */
  axisSize: number;
}) {
  const { t } = useTranslation();
  const leavingRef = useRef(false);
  const readHistoryLocation = useHistoryLocation();
  // The title must not save into this note once history has moved on to another second note (or none); a change of the first note doesn't count.
  const isNavigatingAway = useCallback(() => {
    const pending = readHistoryLocation();
    if (pending === undefined || noteId === undefined) return false;
    return readPaneNoteId(pending.search)?.toLowerCase() !== noteId.toLowerCase();
  }, [readHistoryLocation, noteId]);
  const partRef = useRef<HTMLDivElement>(null);
  // Before paint: a focused element that turns `display: none` would drop focus to the page.
  useLayoutEffect(() => {
    const part = partRef.current;
    if (shown || !part?.contains(document.activeElement)) return;
    focusNoteTitle(otherSplitPart(part, "second"));
  }, [shown]);
  const ratio = useSplitRatio(stacked ? "stacked" : "row", axisSize);
  // The same element across a drag's renders, so moving the divider never re-renders the note.
  const view = useMemo(
    () => (
      <NoteView
        side="second"
        noteId={noteId}
        resolveError={null}
        resolveRef={undefined}
        presenting={false}
        isNavigatingAway={isNavigatingAway}
        leavingRef={leavingRef}
        initialAnchor={initialAnchor}
      />
    ),
    [noteId, isNavigatingAway, initialAnchor],
  );
  return (
    <>
      <SplitDivider ratio={ratio} secondId={noteId} shown={shown} />
      <div
        ref={partRef}
        data-split-side="second"
        role="region"
        aria-label={t("split.secondLabel")}
        className={cn("min-h-0 min-w-0 flex-1 flex-col", shown ? "flex" : "hidden")}
        // The first note grows by 1, so this share leaves it `ratio.shown` of the room.
        style={{ flexGrow: (1 - ratio.shown) / ratio.shown }}
      >
        {view}
      </div>
    </>
  );
}
