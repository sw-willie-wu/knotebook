import { useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useChatHolder } from "@/lib/chat-holder";
import { getChatStore, type ChatStore, type ChatStoreSnapshot } from "./store";

export function useChatStore(): { store: ChatStore; snapshot: ChatStoreSnapshot } {
  const holder = useChatHolder();
  const queryClient = useQueryClient();
  const store = getChatStore(holder, queryClient);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  return { store, snapshot };
}
