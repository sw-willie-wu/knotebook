import { useMemo, useRef, type MouseEvent } from "react";
import { parsePath, useLocation, useNavigate } from "react-router";
import { TOP_SECTION_ID } from "@knotebook/shared";
import { blockIdFromHash } from "@/hooks/useBlockAnchor";
import type { NoteLinkProps, NoteOpener, NoteOpenTarget } from "@/lib/note-navigation-context";
import { useOpenNotePages } from "@/lib/note-page-bridge";
import type { SplitSide } from "@/lib/note-page-controls";
import { useHistoryLocation } from "@/lib/real-location";
import { useCloseSidebarDrawer } from "@/lib/sidebar-drawer";
import { paneAnchorState, planNoteOpen, type NoteOpenPlan } from "@/lib/split-open-plan";
import { withPaneNoteId } from "@/lib/split-pane";
import { focusNoteTitle } from "./focus-note-title";

function isPlainLeftClick(event: Pick<MouseEvent, "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

function focusSplitSide(side: SplitSide): void {
  focusNoteTitle(document.querySelector(`[data-split-side="${side}"]`));
}

/**
 * How a note opens while the compare view is open. One object for the view's lifetime that reads everything through a ref and
 * plans again at the click, so a registration never hands the callers a new opener. A second note that is hidden for lack of room
 * counts as not open: a link to it opens that note as the first.
 */
export function useNoteOpener(secondShown: boolean): NoteOpener {
  const navigate = useNavigate();
  const location = useLocation();
  const readHistoryLocation = useHistoryLocation();
  const pages = useOpenNotePages();
  const closeDrawer = useCloseSidebarDrawer();
  const latest = useRef({ navigate, location, readHistoryLocation, pages, closeDrawer, secondShown });
  latest.current = { navigate, location, readHistoryLocation, pages, closeDrawer, secondShown };

  return useMemo<NoteOpener>(() => {
    const plan = (side: SplitSide, target: NoteOpenTarget, search: string): NoteOpenPlan => {
      const { pages: open, secondShown: shown } = latest.current;
      return planNoteOpen({
        side,
        search,
        open: shown ? open : open.filter((page) => page.side !== "second"),
        href: target.href,
        noteId: target.noteId ?? null,
      });
    };

    const run = (chosen: NoteOpenPlan, target: NoteOpenTarget) => {
      const { navigate: go, location: rendered, readHistoryLocation: readHistory, pages: open, closeDrawer: close } = latest.current;
      const explicit = target.anchorBlockId !== undefined && target.anchorBlockId !== "" ? target.anchorBlockId : null;
      const blockId =
        explicit ??
        (target.anchorBlockId === undefined ? blockIdFromHash(parsePath(target.href).hash ?? "") : null) ??
        (target.findText === undefined ? null : TOP_SECTION_ID);
      if (chosen.kind === "focus") {
        close();
        const page = open.find((candidate) => candidate.side === chosen.side);
        if (page !== undefined && blockId !== null) {
          if (target.findText === undefined) page.anchors.requestAnchor(blockId);
          else page.anchors.requestAnchor(blockId, target.findText);
        }
        focusSplitSide(chosen.side);
        return;
      }
      if (chosen.kind === "route") {
        void go(chosen.to, target.state === undefined ? undefined : { state: target.state });
        return;
      }
      // History may be ahead of the rendered location (the first note writing its canonical path).
      const here = readHistory() ?? rendered;
      const anchor = blockId === null ? null : { noteId: chosen.noteId, blockId, ...(target.findText === undefined ? {} : { findText: target.findText }) };
      void go({ pathname: here.pathname, search: withPaneNoteId(here.search, chosen.noteId), hash: here.hash }, { state: paneAnchorState(anchor) });
    };

    return {
      open: (side, target) => {
        const { readHistoryLocation: readHistory, location: rendered } = latest.current;
        run(plan(side, target, (readHistory() ?? rendered).search), target);
      },
      link: (side, target, search): NoteLinkProps => {
        // Not from `pages`: the sidebar and the first view render before this view refreshes the ref, so they would read the
        // registrations from before the last one. Which notes are open only decides the click.
        const shown = planNoteOpen({ side, search, open: [], href: target.href, noteId: target.noteId ?? null });
        return {
          to: shown.kind === "route" ? shown.to : target.href,
          state: target.state,
          // Planned again at the click: the layout may have changed since this render.
          onClick: (event) => {
            const { readHistoryLocation: readHistory, location: rendered } = latest.current;
            const chosen = plan(side, target, (readHistory() ?? rendered).search);
            if (chosen.kind === "route" || !isPlainLeftClick(event)) return;
            event.preventDefault();
            run(chosen, target);
          },
        };
      },
    };
  }, []);
}
