import { createContext, useContext, type RefObject } from "react";
import type { CollabState } from "@/collab/connection";

// Not shared's UUID_RE: it sits in the module that imports yjs, and this file is in the entry bundle.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Deleting from the sidebar ⋮ must share NotePage's `leavingRef` / collab state (see the NoteMenu.tsx header). */
export interface NotePageControls {
  noteId: string;
  state: CollabState;
  leavingRef: RefObject<boolean>;
  openEdits: () => void;
  openReferences: () => void;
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
