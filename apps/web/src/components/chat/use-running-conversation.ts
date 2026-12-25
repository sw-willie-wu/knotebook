import { useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useChatHolder } from "@/lib/chat-holder";
import { getChatStore } from "./store";

/** Only the id, so the list doesn't re-render on every streamed piece of an answer. */
export function useRunningConversationId(): string | null {
  const store = getChatStore(useChatHolder(), useQueryClient());
  const read = () => store.getSnapshot().running?.conversationId ?? null;
  return useSyncExternalStore(store.subscribe, read, read);
}
