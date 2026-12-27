import { useCallback, useEffect, useLayoutEffect, useSyncExternalStore } from "react";
import { notifyManager, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { ChatConversationSummaryDto } from "@knotebook/shared";
import { chatKeys } from "@/api/ai-chat-status";
import { useChatHolder } from "@/lib/chat-holder";
import { getChatStore, showsUnread } from "./store";

/** `null` when no list that is still current includes the conversation: an invalidated list may predate the answer. */
function listedUnread(queryClient: QueryClient, userId: string, conversationId: string): boolean | null {
  let listed: boolean | null = null;
  for (const query of queryClient.getQueryCache().findAll({ queryKey: chatKeys.conversations(userId) })) {
    if (query.state.isInvalidated) continue;
    const entry = (query.state.data as ChatConversationSummaryDto[] | undefined)?.find((c) => c.id === conversationId);
    if (entry === undefined) continue;
    if (entry.unread) return true;
    listed = false;
  }
  return listed;
}

/** Pass `null` while the content is loading or being reread, so the newest message of an old copy isn't sent. */
export function useMarkRead(conversationId: string, newestMessageId: string | null): void {
  const holder = useChatHolder();
  const queryClient = useQueryClient();
  const store = getChatStore(holder, queryClient);
  const userId = holder.userId ?? "";

  // Before paint, so the row of the conversation just opened is never drawn unread for a frame.
  useLayoutEffect(() => store.showOnScreen(conversationId), [store, conversationId]);

  const readOnScreen = () => conversationId in store.getSnapshot().onScreen;
  const onScreen = useSyncExternalStore(store.subscribe, readOnScreen, readOnScreen);

  const subscribeCache = useCallback((listener: () => void) => queryClient.getQueryCache().subscribe(notifyManager.batchCalls(listener)), [queryClient]);
  const readListed = () => listedUnread(queryClient, userId, conversationId);
  const listed = useSyncExternalStore(subscribeCache, readListed, readListed);

  useEffect(() => {
    if (onScreen && newestMessageId !== null && listed !== false) store.markRead(conversationId, newestMessageId);
  }, [store, conversationId, onScreen, newestMessageId, listed]);
}

/** Whether a list row draws its conversation's unread mark; re-renders only when that answer changes. */
export function useShowsUnread(conversationId: string, unread: boolean): boolean {
  const store = getChatStore(useChatHolder(), useQueryClient());
  const read = () => showsUnread(store.getSnapshot(), conversationId, unread);
  return useSyncExternalStore(store.subscribe, read, read);
}
