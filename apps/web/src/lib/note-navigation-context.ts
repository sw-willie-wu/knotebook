import { createContext, useContext, useMemo, type MouseEvent } from "react";
import { parsePath, useLocation, useNavigate, type To } from "react-router";
import type { SplitSide } from "@/lib/note-page-controls";
import { useHistoryLocation } from "@/lib/real-location";
import { useCloseSidebarDrawer } from "@/lib/sidebar-drawer";
import { paneAddress, readPaneNoteId, withPaneNoteId } from "@/lib/split-pane";

/** Which view a link lives in; the sidebar and everything outside a note view act for the first. */
export const NoteNavigationContext = createContext<SplitSide>("first");

export interface NoteOpenTarget {
  href: string;
  /** Omitted when the address says it (`/notes/<id>`); a second view can only open a note it has an id for. */
  noteId?: string | null;
  /** Router state for a route change. */
  state?: unknown;
  /** Section to scroll to; "" for none. Omitted: the address's own `#b-` section, if any. */
  anchorBlockId?: string;
  findText?: string;
}

export interface NoteLinkProps {
  to: To;
  state: unknown;
  /** A click handled by the compare view instead of the link is `defaultPrevented`, so the sidebar's highlight does not move to that note. */
  onClick: (event: MouseEvent<HTMLAnchorElement>) => void;
}

export interface NoteNavigation {
  side: SplitSide;
  /** Opens the note as the calling view should. */
  open: (target: NoteOpenTarget) => void;
  /** `<Link>` props for the same. */
  link: (target: NoteOpenTarget) => NoteLinkProps;
}

/** Set by the compare view's code while `?pane=` is open; with none, every open is a route change. */
export interface NoteOpener {
  open: (side: SplitSide, target: NoteOpenTarget) => void;
  link: (side: SplitSide, target: NoteOpenTarget, search: string) => NoteLinkProps;
}
export const NoteOpenerContext = createContext<NoteOpener | null>(null);
export const SetNoteOpenerContext = createContext<((opener: NoteOpener | null) => void) | null>(null);

const NO_CLICK = () => {};

/** While the compare view's code is still loading, a note's address keeps the second note beside it. */
function carryPane(target: NoteOpenTarget, search: string): To {
  const pane = readPaneNoteId(search);
  if (pane === null || target.noteId == null || target.noteId.toLowerCase() === pane) return target.href;
  const to = parsePath(target.href);
  return { ...to, search: withPaneNoteId(to.search ?? "", pane) };
}

// The second note's header mounts only once its note and connection have loaded, so the focus waits for that mount.
let titleFocusAfterOpen: string | null = null;

/** For a mount of the second note's header: true once, for the note last opened alongside. Any mount ends the wait. */
export function takeTitleFocusAfterOpen(noteId: string): boolean {
  const pending = titleFocusAfterOpen;
  titleFocusAfterOpen = null;
  return pending === noteId.toLowerCase();
}

/** For a second note that left before its header showed: a later Back to it must not take the focus. */
export function clearTitleFocusAfterOpen(): void {
  titleFocusAfterOpen = null;
}

/** Opens a note as the second one beside the routed note; focus moves to its title once it shows. */
export function useOpenAlongside(): (target: { href: string; noteId: string }) => void {
  const opener = useContext(NoteOpenerContext);
  const navigate = useNavigate();
  const readHistoryLocation = useHistoryLocation();
  const closeDrawer = useCloseSidebarDrawer();
  return (target) => {
    // The pathname stays the same, so nothing else closes the drawer over the notes.
    closeDrawer();
    titleFocusAfterOpen = target.noteId.toLowerCase();
    if (opener !== null) {
      opener.open("second", target);
      return;
    }
    // From history, not a rendered location: history may be ahead (the first note writing its canonical path).
    const here = readHistoryLocation();
    if (here !== undefined) void navigate(paneAddress(here, target.noteId));
  };
}

export function useNoteNavigation(): NoteNavigation {
  const side = useContext(NoteNavigationContext);
  const opener = useContext(NoteOpenerContext);
  const navigate = useNavigate();
  const { search } = useLocation();
  return useMemo<NoteNavigation>(
    () =>
      opener === null
        ? {
            side,
            open: (target) => void navigate(carryPane(target, search), target.state === undefined ? undefined : { state: target.state }),
            link: (target) => ({ to: carryPane(target, search), state: target.state, onClick: NO_CLICK }),
          }
        : { side, open: (target) => opener.open(side, target), link: (target) => opener.link(side, target, search) },
    [opener, side, navigate, search],
  );
}
