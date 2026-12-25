import { createContext, useContext } from "react";

/** One per signed-in user: replaced (never mutated to another user) when the session's user id changes. */
export interface ChatHolder {
  readonly userId: string | null;
  /** Set by the chat chunk the first time it is used; the entry bundle never imports the store. */
  store: unknown;
  abortRunning: (() => void) | null;
}

export function createChatHolder(userId: string | null): ChatHolder {
  return { userId, store: null, abortRunning: null };
}

/** Frozen: without a provider there is no session, so chat counts as off and no store can be attached. */
export const ChatHolderContext = createContext<ChatHolder>(Object.freeze(createChatHolder(null)));

export function useChatHolder(): ChatHolder {
  return useContext(ChatHolderContext);
}
