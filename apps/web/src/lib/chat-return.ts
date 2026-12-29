/** The history entry of the conversation a note was opened from. */
export interface ChatSource {
  id: string;
  key: string;
  idx: number | null;
}

export interface FromChatState {
  fromChat: ChatSource;
}

/**
 * How far down each conversation entry was left; null for its end. In memory only, while a navigation's state survives a
 * reload: after one the note shows no way back, and the browser's own back still works.
 */
const places = new Map<string, number | null>();

/** Not `historyIdx` of `phone-nav`: that is in the entry bundle, which would grow by an export for each use from a lazy chunk. */
export function chatHistoryIdx(): number | null {
  const idx = (window.history.state as { idx?: unknown } | null)?.idx;
  return typeof idx === "number" ? idx : null;
}

export function rememberChatPlace(key: string, top: number | null): void {
  places.set(key, top);
}

export function chatPlace(key: string): number | null {
  return places.get(key) ?? null;
}

export function readFromChat(state: unknown): ChatSource | null {
  if (typeof state !== "object" || state === null) return null;
  const from = (state as { fromChat?: unknown }).fromChat;
  if (typeof from !== "object" || from === null) return null;
  const { id, key, idx } = from as Partial<Record<keyof ChatSource, unknown>>;
  if (typeof id !== "string" || typeof key !== "string" || !(idx === null || typeof idx === "number")) return null;
  return places.has(key) ? { id, key, idx } : null;
}
