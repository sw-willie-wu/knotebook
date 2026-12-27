import { parsePath, type Path } from "react-router";
import type { SplitSide } from "@/lib/note-page-controls";
import { noteIdOfHref, noteRouteParamsKey, readPaneNoteId, withPaneNoteId } from "@/lib/split-pane";

export interface OpenNoteSide {
  side: SplitSide;
  noteId: string;
}

export type NoteOpenPlan =
  | { kind: "focus"; side: SplitSide }
  | { kind: "route"; to: string | Partial<Path> }
  | { kind: "pane"; noteId: string };

/**
 * What opening a note does when asked from a view (`side`; the sidebar and everything outside a view count as the first).
 * A note already open on the other side is focused, never opened twice. The first view changes the route and takes `?pane=`
 * along, unless the target is the pane's own note; the second view changes `?pane=` and leaves the route alone. A second view
 * cannot name a note it has no id for, so that one leaves the compare view by changing the route.
 */
export function planNoteOpen(input: { side: SplitSide; search: string; open: readonly OpenNoteSide[]; href: string; noteId: string | null }): NoteOpenPlan {
  const id = input.noteId?.toLowerCase() ?? noteIdOfHref(input.href);
  const there = id === null ? undefined : input.open.find((page) => page.side !== input.side && page.noteId.toLowerCase() === id);
  if (there !== undefined) return { kind: "focus", side: there.side };
  // Its own note: scroll or focus, not a second history entry for the same address.
  if (input.side === "second" && id !== null && input.open.some((page) => page.side === "second" && page.noteId.toLowerCase() === id)) {
    return { kind: "focus", side: "second" };
  }
  if (input.side === "second" && id !== null) return { kind: "pane", noteId: id };
  const paneId = input.side === "second" ? null : readPaneNoteId(input.search);
  if (paneId === null || paneId === id) return { kind: "route", to: input.href };
  const to = parsePath(input.href);
  // Only another note keeps the compare view; any other page leaves it.
  if (noteRouteParamsKey(to.pathname ?? "") === null) return { kind: "route", to: input.href };
  return { kind: "route", to: { ...to, search: withPaneNoteId(to.search ?? "", paneId) } };
}

const PANE_ANCHOR_STATE_KEY = "kbPaneAnchor";

/** Where the second view scrolls when it opens `noteId`; travels in router state, like a search hit's find text. */
export interface PaneAnchor {
  noteId: string;
  blockId: string;
  findText?: string;
}

export function paneAnchorState(anchor: PaneAnchor | null): Record<string, unknown> | undefined {
  return anchor === null ? undefined : { [PANE_ANCHOR_STATE_KEY]: anchor };
}

export function readPaneAnchor(state: unknown): PaneAnchor | null {
  if (typeof state !== "object" || state === null) return null;
  const value = (state as Record<string, unknown>)[PANE_ANCHOR_STATE_KEY];
  if (typeof value !== "object" || value === null) return null;
  const { noteId, blockId, findText } = value as Record<string, unknown>;
  if (typeof noteId !== "string" || typeof blockId !== "string") return null;
  return typeof findText === "string" && findText !== "" ? { noteId, blockId, findText } : { noteId, blockId };
}
