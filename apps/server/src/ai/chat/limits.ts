import type { SiteLimits } from "../../site-limits/store.js";
import type { ChatLoopLimits } from "./loop.js";
import type { ChatToolLimits } from "./tools.js";

/** The longest a question waits for the earlier conversation to be condensed. Before the first request this comes on top of `aiChatTimeoutMs`. */
export const CONDENSE_TIMEOUT_MS = 120_000;

export interface ChatQuestionLimits { loop: ChatLoopLimits; tools: ChatToolLimits; historyChars: number; toolResultChars: number; referencesListChars: number }

export function chatQuestionLimits(siteLimits: Pick<SiteLimits, "get">): ChatQuestionLimits {
  return {
    loop: {
      maxSteps: siteLimits.get("aiChatMaxSteps"),
      timeoutMs: siteLimits.get("aiChatTimeoutMs"),
      // Saving refuses idle > total, but stored values can still disagree after a later version changes a range.
      idleMs: Math.min(siteLimits.get("aiChatIdleMs"), siteLimits.get("aiChatTimeoutMs")),
      stepTextChars: siteLimits.get("aiChatStepTextChars"),
      maxToolCalls: siteLimits.get("aiChatMaxToolCalls"),
      responseBytes: siteLimits.get("aiChatResponseBytes"),
    },
    tools: { searchLimit: siteLimits.get("aiChatSearchLimit"), listNotesLimit: siteLimits.get("aiChatListNotesLimit"), listChars: siteLimits.get("aiChatListChars") },
    historyChars: siteLimits.get("aiChatHistoryChars"),
    toolResultChars: siteLimits.get("aiChatToolResultChars"),
    referencesListChars: siteLimits.get("aiChatReferencesListChars"),
  };
}
