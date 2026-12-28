import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import type { ChatStatusDto } from "@knotebook/shared";
import { api, ApiFail } from "./client";

export const CHAT_QUERY_ROOT = "ai-chat";

/** Every key starts with the user id, so a new user never reads the previous user's cache. */
export const chatKeys = {
  root: (userId: string) => [CHAT_QUERY_ROOT, userId] as const,
  status: (userId: string) => [CHAT_QUERY_ROOT, userId, "status"] as const,
  conversations: (userId: string) => [CHAT_QUERY_ROOT, userId, "conversations"] as const,
  // Under `conversations`, so whatever refetches the sidebar's list refetches every note's list too.
  noteConversations: (userId: string, noteId: string) => [CHAT_QUERY_ROOT, userId, "conversations", { note: noteId }] as const,
  conversation: (userId: string, id: string) => [CHAT_QUERY_ROOT, userId, "conversation", id] as const,
  references: (userId: string, id: string) => [CHAT_QUERY_ROOT, userId, "conversation-references", id] as const,
  noteSearch: (userId: string, id: string, q: string) => [CHAT_QUERY_ROOT, userId, "conversation-references", id, "note-search", q] as const,
};

/** A 4xx comes back the same on a retry (off, not found, not yours), so it shows at once; anything else follows the client's default. */
export function useChatQueryRetry(): (failureCount: number, error: ApiFail) => boolean {
  const base = useQueryClient().getDefaultOptions().queries?.retry ?? 3;
  return (failureCount, error) => {
    if (error instanceof ApiFail && error.status >= 400 && error.status < 500) return false;
    if (typeof base === "function") return base(failureCount, error);
    return typeof base === "number" ? failureCount < base : base;
  };
}

/**
 * Whether the person sees anything of chat: while it can't answer, only someone who already has a conversation does. A server
 * from before `hasConversations` leaves it out, and chat then stays visible.
 */
export function chatShown(status: ChatStatusDto): boolean {
  return status.enabled && (status.available || status.hasConversations !== false);
}

export function fetchChatStatus(signal?: AbortSignal): Promise<ChatStatusDto> {
  return api<ChatStatusDto>("/api/ai/chat/status", { signal });
}

/** `userId` comes from the chat holder, not `useSession()`: the holder changes in the same render as the user. */
export function useChatStatus(
  userId: string | null,
  options?: { refetchOnMount?: false; retryOnMount?: false },
): UseQueryResult<ChatStatusDto, ApiFail> {
  const retry = useChatQueryRetry();
  return useQuery<ChatStatusDto, ApiFail>({
    queryKey: chatKeys.status(userId ?? ""),
    queryFn: ({ signal }) => fetchChatStatus(signal),
    enabled: userId !== null,
    retry,
    ...(options?.refetchOnMount === false ? { refetchOnMount: false } : {}),
    ...(options?.retryOnMount === false ? { retryOnMount: false } : {}),
  });
}
