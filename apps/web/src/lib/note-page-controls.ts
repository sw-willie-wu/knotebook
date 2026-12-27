import { createContext, useContext, type RefObject } from "react";
import type { CollabState } from "@/collab/connection";

// Not shared's UUID_RE: it sits in the module that imports yjs, and this file is in the entry bundle.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The routed note is `first`; the note opened beside it is `second`. */
export type SplitSide = "first" | "second";

/** Deleting from the sidebar ⋮ must share the view's `leavingRef` / collab state (see the NoteMenu.tsx header). */
export interface NotePageControls {
  side: SplitSide;
  /** First view only: the route params this `noteId` was resolved for (`noteParamsKey`); a registration for older params doesn't describe the current URL. */
  paramsKey?: string;
  noteId: string;
  state: CollabState;
  leavingRef: RefObject<boolean>;
  openEdits: () => void;
  openReferences: () => void;
  /** Where this view goes when its note is gone; the caller sets `leavingRef` and shows the toast. */
  leave: () => void;
}

export const NotePageControlsContext = createContext<NotePageControls | null>(null);

export interface OpenEditsState {
  openEdits: true;
}

export interface OpenReferencesState {
  openReferences: true;
}

export interface OpenChatState {
  openChat: string;
}

/** The lower-cased conversation id asked for in a navigation's state, or null. */
export function readOpenChat(state: unknown): string | null {
  if (typeof state !== "object" || state === null) return null;
  const id = (state as Partial<Record<keyof OpenChatState, unknown>>).openChat;
  return typeof id === "string" && UUID_RE.test(id) ? id.toLowerCase() : null;
}

export function useNotePageControls(): NotePageControls | null {
  return useContext(NotePageControlsContext);
}
