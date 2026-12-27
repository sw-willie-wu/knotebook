import { useCallback, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate, type Location } from "react-router";
import type { SplitSide } from "@/lib/note-page-controls";
import { clearTitleFocusAfterOpen } from "@/lib/note-navigation-context";
import { useHistoryLocation } from "@/lib/real-location";
import { useSplitPanelHost } from "@/lib/split-panel-host";
import { readPaneNoteId, withoutPane } from "@/lib/split-pane";
import { focusNoteTitle } from "./focus-note-title";
import { leaveFirstPanel } from "./split-view-panels";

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
  const host = useSplitPanelHost();
  const latest = useRef({ location, navigate, host });
  latest.current = { location, navigate, host };
  const readHistoryLocation = useHistoryLocation();
  const queryClient = useQueryClient();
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
      leaveFirstPanel(latest.current.host);
      // By id: the route resolves from the second view's cached note (the same query key), then writes the canonical path.
      void go(`/notes/${encodeURIComponent(paneId)}`);
    },
    [side, readHistoryLocation],
  );

  /**
   * The view's exit when `noteId` is gone for this person. The first view hands the page to the second note, or goes home when
   * there is none. The second view drops `?pane=` only while it still names that note: a link may have moved it on meanwhile.
   */
  const leaveNote = useCallback(
    (noteId: string | undefined) => {
      const { location: rendered, navigate: go } = latest.current;
      // On history, as `close`: the rendered location can lag behind a replace in flight, and replacing from it would undo that replace.
      const current = readHistoryLocation() ?? rendered;
      const background = (current.state as { backgroundLocation?: Location } | null | undefined)?.backgroundLocation;
      const paneId = readPaneNoteId((background ?? current).search);
      const own = noteId?.toLowerCase();
      if (side === "first") {
        // Only to a second note that has opened: one still loading may be a dead link, and the route's invalid-link exit is gated by the
        // flag this exit has just set, so the page would stay on its loading card.
        const handTo = paneId !== null && paneId !== own && queryClient.getQueryData(["note", paneId]) !== undefined ? paneId : null;
        if (handTo !== null) leaveFirstPanel(latest.current.host);
        void go(handTo === null ? "/" : `/notes/${encodeURIComponent(handTo)}`, { replace: true });
        return;
      }
      if (paneId !== own) return;
      clearTitleFocusAfterOpen();
      if (background !== undefined) {
        // Rewrite the page behind the modal route instead: replacing the real URL would close the modal.
        const state = { ...(current.state as object), backgroundLocation: { ...background, search: withoutPane(background.search) } };
        void go({ pathname: current.pathname, search: current.search, hash: current.hash }, { replace: true, state });
        return;
      }
      // A menu or picker that opened this note left focus for its title, which never showed.
      if (document.activeElement === document.body) focusNoteTitle(document.querySelector('[data-split-side="first"]'));
      void go({ pathname: current.pathname, search: withoutPane(current.search), hash: current.hash }, { replace: true, state: current.state });
    },
    [side, readHistoryLocation, queryClient],
  );

  /** For a header mount: true once, when a close asked for this note's title. */
  const takeTitleFocus = useCallback((noteId: string) => {
    const pending = pendingTitleFocus.current;
    pendingTitleFocus.current = null;
    return pending !== null && pending === noteId.toLowerCase();
  }, []);

  return { close, leaveNote, takeTitleFocus };
}
