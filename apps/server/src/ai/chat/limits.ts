import type { SiteLimits } from "../../site-limits/store.js";
import type { ChatLoopLimits } from "./loop.js";
import type { ChatToolLimits } from "./tools.js";

const CONDENSE_TIMEOUT_MIN_MS = 120_000;
/** How long condensing the earlier conversation may take. In a question this comes on top of `aiChatTimeoutMs`. */
export const condenseTimeoutMs = (aiChatTimeoutMs: number): number => Math.max(aiChatTimeoutMs, CONDENSE_TIMEOUT_MIN_MS);

export interface ChatQuestionLimits { loop: ChatLoopLimits; condenseTimeoutMs: number; tools: ChatToolLimits; historyChars: number; toolResultChars: number; referencesListChars: number }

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
    condenseTimeoutMs: condenseTimeoutMs(siteLimits.get("aiChatTimeoutMs")),
    tools: { searchLimit: siteLimits.get("aiChatSearchLimit"), listNotesLimit: siteLimits.get("aiChatListNotesLimit"), listChars: siteLimits.get("aiChatListChars") },
    historyChars: siteLimits.get("aiChatHistoryChars"),
    toolResultChars: siteLimits.get("aiChatToolResultChars"),
    referencesListChars: siteLimits.get("aiChatReferencesListChars"),
  };
}
