import { useCallback, useSyncExternalStore } from "react";
import { NOTE_WIDTHS, type NoteWidth } from "@knotebook/shared";

/** Values `"wide"`/`"full"` under `note.width.<lowercase noteId>` or `conversation.width.<lowercase conversationId>` (standard = no key). Module `values` Map is the source of truth, seeded from localStorage; storage events from other tabs update it. Per browser, per note or conversation. Writes update the Map and notify first, then try localStorage (blocked storage still applies, just not remembered). The `storage` listener and the Map are dropped when the last subscriber leaves, because changes are missed while unlistened and would show stale values; so with blocked storage, switching notes drops the subscriber count to zero and clears the Map, consistent with "not remembered". */
export const NOTE_WIDTH_STORAGE_PREFIX = "note.width.";
const CONVERSATION_WIDTH_STORAGE_PREFIX = "conversation.width.";

export type WidthOwner = { noteId: string } | { conversationId: string };

// Both keyed by the storage key, so a note and a conversation never share an entry.
const values = new Map<string, NoteWidth>();
const listeners = new Map<string, Set<() => void>>();

export function toNoteWidth(value: unknown): NoteWidth {
  return (NOTE_WIDTHS as readonly unknown[]).includes(value) ? (value as NoteWidth) : "standard";
}

function keyOf(owner: WidthOwner): string {
  return "noteId" in owner
    ? NOTE_WIDTH_STORAGE_PREFIX + owner.noteId.toLowerCase()
    : CONVERSATION_WIDTH_STORAGE_PREFIX + owner.conversationId.toLowerCase();
}

function notify(key: string): void {
  for (const entry of [...(listeners.get(key) ?? [])]) entry();
}

function notifyAll(): void {
  for (const key of [...listeners.keys()]) notify(key);
}

function onStorage(event: StorageEvent): void {
  if (event.key === null) {
    values.clear();
    notifyAll();
    return;
  }
  if (!event.key.startsWith(NOTE_WIDTH_STORAGE_PREFIX) && !event.key.startsWith(CONVERSATION_WIDTH_STORAGE_PREFIX)) return;
  values.set(event.key, toNoteWidth(event.newValue));
  notify(event.key);
}

function readWidth(key: string): NoteWidth {
  const cached = values.get(key);
  if (cached !== undefined) return cached;
  let width: NoteWidth;
  try {
    width = toNoteWidth(window.localStorage.getItem(key));
  } catch {
    width = "standard";
  }
  values.set(key, width);
  return width;
}

function writeWidth(key: string, width: NoteWidth): void {
  values.set(key, width);
  notify(key);
  try {
    if (width === "standard") window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, width);
  } catch {
    // Unwritable storage: the width stays only in this tab's Map.
  }
}

function subscribeWidth(key: string, listener: () => void): () => void {
  // Fresh function per subscription so the same listener subscribed twice counts twice.
  const entry = () => listener();
  if (listeners.size === 0) window.addEventListener("storage", onStorage);
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(entry);
  return () => {
    if (!listeners.get(key)?.delete(entry)) return;
    if (listeners.get(key)!.size === 0) listeners.delete(key);
    if (listeners.size === 0) {
      window.removeEventListener("storage", onStorage);
      values.clear();
    }
  };
}

export function getNoteWidth(noteId: string): NoteWidth {
  return readWidth(keyOf({ noteId }));
}

export function setContentWidth(owner: WidthOwner, width: NoteWidth): void {
  writeWidth(keyOf(owner), width);
}

export function setNoteWidth(noteId: string, width: NoteWidth): void {
  setContentWidth({ noteId }, width);
}

export function subscribeNoteWidth(noteId: string, listener: () => void): () => void {
  return subscribeWidth(keyOf({ noteId }), listener);
}

const NOOP_UNSUBSCRIBE = () => {};

/** `null`: standard, and setting does nothing. */
export function useContentWidth(owner: WidthOwner | null): [NoteWidth, (width: NoteWidth) => void] {
  const key = owner === null ? null : keyOf(owner);
  const subscribe = useCallback((listener: () => void) => (key === null ? NOOP_UNSUBSCRIBE : subscribeWidth(key, listener)), [key]);
  const width = useSyncExternalStore(subscribe, () => (key === null ? "standard" : readWidth(key)));
  const setWidth = useCallback(
    (next: NoteWidth) => {
      if (key !== null) writeWidth(key, next);
    },
    [key],
  );
  return [width, setWidth];
}

export function useNoteWidth(noteId: string | null): [NoteWidth, (width: NoteWidth) => void] {
  return useContentWidth(noteId === null ? null : { noteId });
}

export function resetNoteWidthsForTest(): void {
  values.clear();
  listeners.clear();
  window.removeEventListener("storage", onStorage);
}
