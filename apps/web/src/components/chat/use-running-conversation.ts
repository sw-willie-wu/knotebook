import { useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useChatHolder } from "@/lib/chat-holder";
import { getChatStore } from "./store";

/** Only the ids, which keep their identity while answers stream, so the list doesn't re-render on every streamed piece. */
export function useRunningConversationIds(): readonly string[] {
  const store = getChatStore(useChatHolder(), useQueryClient());
  const read = () => store.getSnapshot().runningIds;
  return useSyncExternalStore(store.subscribe, read, read);
}
