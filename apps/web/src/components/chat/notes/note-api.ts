import type { QueryClient } from "@tanstack/react-query";
import type { ChatConversationDto, ChatNoteCreatedDto, ChatNoteDto } from "@knotebook/shared";
import { chatKeys } from "@/api/ai-chat-status";
import { api, ApiFail } from "@/api/client";
import { FOLDERS_QUERY_KEY } from "@/api/folders";
import { GROUPS_QUERY_KEY } from "@/api/groups";
import { TRASH_QUERY_KEY } from "@/api/trash";

const BASE = "/api/ai/chat";

export interface NewNote {
  title: string;
  groupId: string | null;
  folderId: string | null;
}

// The server refuses `null` for either id: a place without one leaves the key out.
function newNoteBody(n: NewNote): string {
  return JSON.stringify({ title: n.title, group_id: n.groupId ?? undefined, folder_id: n.folderId ?? undefined });
}

export function createNoteFromDraft(draftId: string, note: NewNote): Promise<ChatNoteCreatedDto> {
  return api<ChatNoteCreatedDto>(`${BASE}/notes/${encodeURIComponent(draftId)}/create`, { method: "POST", body: newNoteBody(note) });
}

export function setDraftState(draftId: string, state: "dropped" | "draft"): Promise<ChatNoteDto> {
  return api<ChatNoteDto>(`${BASE}/notes/${encodeURIComponent(draftId)}`, { method: "PATCH", body: JSON.stringify({ state }) });
}

export function saveAnswerAsNote(messageId: string, note: NewNote): Promise<ChatNoteCreatedDto> {
  return api<ChatNoteCreatedDto>(`${BASE}/messages/${encodeURIComponent(messageId)}/note`, { method: "POST", body: newNoteBody(note) });
}

export function failCode(err: unknown): string | null {
  return err instanceof ApiFail ? err.code : null;
}

const SIZE_CODES: ReadonlySet<string> = new Set(["note_too_large", "too_many_blocks", "content_too_large"]);
const FORMAT_CODES: ReadonlySet<string> = new Set(["unsupported_block", "unsupported_color", "unsupported_columns", "unsupported_size", "empty_content"]);

const CREATE_KEYS: Readonly<Record<string, string>> = {
  server_busy: "chat.note.busy",
  folder_not_found: "chat.note.error.folder_not_found",
  // The folder now belongs to another space, so it is gone from where it was picked.
  folder_cross_space: "chat.note.error.folder_not_found",
  group_not_found: "chat.note.error.group_not_found",
  forbidden: "chat.note.error.forbidden",
  too_many_requests: "chat.note.error.too_many_requests",
};

/** String keys chosen by code only: the message the server sends with a refused note is written for a model. */
export function createErrorKeys(err: unknown, from: "draft" | "answer"): string[] {
  const code = failCode(err);
  if (code !== null) {
    if (Object.hasOwn(CREATE_KEYS, code)) return [CREATE_KEYS[code]!];
    if (SIZE_CODES.has(code)) return [`errors.${code}`];
    if (from === "answer" && FORMAT_CODES.has(code)) return ["chat.save.format"];
  }
  return ["chat.note.error.failed"];
}

export function actionErrorKeys(err: unknown): string[] {
  const code = failCode(err);
  if (code === "server_busy") return ["chat.note.busy"];
  return code === null ? ["errors.fallback"] : [`errors.${code}`, "errors.fallback"];
}

export function isConversationStale(err: unknown): boolean {
  const code = failCode(err);
  return code === "conflict" || code === "not_found" || code === "server_busy";
}

export function isPlaceRefused(err: unknown): boolean {
  const code = failCode(err);
  return code === "folder_not_found" || code === "folder_cross_space" || code === "group_not_found" || code === "forbidden";
}

export function rereadPlaces(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: FOLDERS_QUERY_KEY });
  void queryClient.invalidateQueries({ queryKey: GROUPS_QUERY_KEY });
}

export function rereadNoteLists(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: ["notes"] });
  void queryClient.invalidateQueries({ queryKey: TRASH_QUERY_KEY });
}

/** Resolves when the read is over; if it failed, the old copy is still in the cache. */
export function rereadConversation(queryClient: QueryClient, userId: string, conversationId: string): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: chatKeys.conversation(userId, conversationId) });
}

export function cachedChatNote(queryClient: QueryClient, userId: string, conversationId: string, draftId: string): ChatNoteDto | undefined {
  const conversation = queryClient.getQueryData<ChatConversationDto>(chatKeys.conversation(userId, conversationId));
  return conversation?.messages.find((m) => m.note?.id === draftId)?.note;
}
