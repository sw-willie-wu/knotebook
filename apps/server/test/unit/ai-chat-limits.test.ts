import { describe, expect, it } from "vitest";
import { SITE_LIMIT_KEYS, type SiteLimitKey } from "@knotebook/shared";
import { chatQuestionLimits, condenseTimeoutMs } from "../../src/ai/chat/limits.js";

function fakeLimits(values: Partial<Record<SiteLimitKey, number>>) {
  return {
    get(key: SiteLimitKey): number {
      if (!SITE_LIMIT_KEYS.includes(key)) throw new Error(`not a site limit: ${key}`);
      const v = values[key];
      if (v === undefined) throw new Error(`unexpected key: ${key}`);
      return v;
    },
  };
}

const DISTINCT: Partial<Record<SiteLimitKey, number>> = {
  aiChatMaxSteps: 11,
  aiChatTimeoutMs: 300_001,
  aiChatIdleMs: 60_002,
  aiChatStepTextChars: 30_003,
  aiChatMaxToolCalls: 44,
  aiChatToolResultChars: 50_005,
  aiChatResponseBytes: 9_000_006,
  aiChatSearchLimit: 17,
  aiChatListNotesLimit: 3,
  aiChatListChars: 12_008,
  aiChatHistoryChars: 20_009,
  aiChatReferencesListChars: 6_010,
};

describe("chatQuestionLimits", () => {
  it("reads each field from its own key", () => {
    expect(chatQuestionLimits(fakeLimits(DISTINCT))).toEqual({
      loop: {
        maxSteps: 11,
        timeoutMs: 300_001,
        idleMs: 60_002,
        stepTextChars: 30_003,
        maxToolCalls: 44,
        responseBytes: 9_000_006,
      },
      condenseTimeoutMs: 300_001,
      tools: { searchLimit: 17, listNotesLimit: 3, listChars: 12_008 },
      historyChars: 20_009,
      toolResultChars: 50_005,
      referencesListChars: 6_010,
    });
  });

  it.each([
    [300_000, 240_000, 240_000],
    [60_000, 240_000, 60_000],
    [240_000, 240_000, 240_000],
  ])("idle %i with total %i gives an idle limit of %i", (idle, total, expected) => {
    expect(chatQuestionLimits(fakeLimits({ ...DISTINCT, aiChatIdleMs: idle, aiChatTimeoutMs: total })).loop.idleMs).toBe(expected);
  });

  it("condensing may take as long as a question, and never less than 120 seconds", () => {
    expect([30_000, 120_000, 240_000, 3_600_000].map(condenseTimeoutMs)).toEqual([120_000, 120_000, 240_000, 3_600_000]);
  });

  it("passes the response size per step from the setting", () => {
    expect(chatQuestionLimits(fakeLimits({ ...DISTINCT, aiChatResponseBytes: 5_242_880 })).loop.responseBytes).toBe(5_242_880);
  });
});
