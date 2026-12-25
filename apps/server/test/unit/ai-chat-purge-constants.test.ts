/** The docs state these figures (the AI chat section of docs/self-hosting.md), so changing a constant means changing the docs too. */
import { describe, expect, it } from "vitest";
import { AI_CHAT_PURGE_BATCH, AI_CHAT_PURGE_FIRST_DELAY_MS, AI_CHAT_PURGE_INTERVAL_MS, AI_CHAT_PURGE_MAX_BATCHES } from "../../src/ai/chat/retention.js";

describe("AI chat purge constants", () => {
  it("pins \"once an hour, the first time 5 minutes after it starts\"", () => {
    expect(AI_CHAT_PURGE_FIRST_DELAY_MS).toBe(5 * 60 * 1000);
    expect(AI_CHAT_PURGE_INTERVAL_MS).toBe(60 * 60 * 1000);
  });

  it("pins \"at most 20,000 per pass\": batches of 1000 x 20 batches", () => {
    expect(AI_CHAT_PURGE_BATCH).toBe(1000);
    expect(AI_CHAT_PURGE_MAX_BATCHES).toBe(20);
  });
});
