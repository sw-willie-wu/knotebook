import { useCallback, useRef } from "react";
import { useLocation, useNavigate } from "react-router";
import type { SplitSide } from "@/lib/note-page-controls";
import { useHistoryLocation } from "@/lib/real-location";
import { readPaneNoteId, withoutPane } from "@/lib/split-pane";
import { focusNoteTitle } from "./focus-note-title";

/** The other note's part of the compare view, found from an element inside this one. */
export function otherSplitPart(from: Element, side: SplitSide): Element | null {
  const other = side === "first" ? "second" : "first";
  return from.closest("[data-split-side]")?.parentElement?.querySelector(`:scope > [data-split-side="${other}"]`) ?? null;
}

/**
 * A note view's compare-view exits. All read the location through a ref, so their identities never change. The closes push a
 * history entry, so Back reopens the closed note.
 */
export function useSplitNoteActions(side: SplitSide) {
  const location = useLocation();
  const navigate = useNavigate();
  const latest = useRef({ location, navigate });
  latest.current = { location, navigate };
  const readHistoryLocation = useHistoryLocation();
  const pendingTitleFocus = useRef<string | null>(null);

  const close = useCallback(
    (from: Element) => {
      const { location: rendered, navigate: go } = latest.current;
      // History may already hold a replace the router hasn't rendered yet (the first note writing its canonical path); building on
      // the rendered location would push the old address and re-resolve the first note. A click can't come from under a modal
      // route, so history here is the page's own address.
      const current = readHistoryLocation() ?? rendered;
      if (side === "second") {
        focusNoteTitle(otherSplitPart(from, side));
        void go({ pathname: current.pathname, search: withoutPane(current.search), hash: current.hash });
        return;
      }
      const paneId = readPaneNoteId(current.search);
      if (paneId === null) return;
      // This view changes note in place, so its header remounts with the second note: that mount takes the focus.
      pendingTitleFocus.current = paneId.toLowerCase();
      // By id: the route resolves from the second view's cached note (the same query key), then writes the canonical path.
      void go(`/notes/${encodeURIComponent(paneId)}`);
    },
    [side, readHistoryLocation],
  );

  /** The second view's exit when its note is gone. */
  const dropPane = useCallback(() => {
    const { location: current, navigate: go } = latest.current;
    void go({ pathname: current.pathname, search: withoutPane(current.search), hash: current.hash }, { replace: true, state: current.state });
  }, []);

  /** For a header mount: true once, when a close asked for this note's title. */
  const takeTitleFocus = useCallback((noteId: string) => {
    const pending = pendingTitleFocus.current;
    pendingTitleFocus.current = null;
    return pending !== null && pending === noteId.toLowerCase();
  }, []);

  return { close, dropPane, takeTitleFocus };
}
