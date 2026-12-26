import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const CHAT_LAZY = "@/components/chat/ChatLazy";
const CHUNK_ERROR = "Failed to fetch dynamically imported module: http://localhost/assets/ChatLazy-abc.js";

let factoryRuns: number;
let failing: boolean;

async function freshLoader() {
  vi.resetModules();
  factoryRuns = 0;
  vi.doMock(CHAT_LAZY, () => {
    factoryRuns += 1;
    if (failing) throw new TypeError(CHUNK_ERROR);
    return { createAndOpenConversation: () => "chat chunk" };
  });
  return import("./chat-chunk");
}

beforeEach(() => {
  failing = false;
});

afterEach(() => {
  vi.doUnmock(CHAT_LAZY);
});

describe("loadChatChunk", () => {
  it("resolves the chat chunk and loads it once for every caller", async () => {
    const { loadChatChunk } = await freshLoader();
    const first = loadChatChunk();
    expect(loadChatChunk()).toBe(first);
    const chunk = await first;
    expect((chunk.createAndOpenConversation as unknown as () => string)()).toBe("chat chunk");
    expect(await loadChatChunk()).toBe(chunk);
    expect(factoryRuns).toBe(1);
  });

  it("after a failed load, the next call loads again", async () => {
    failing = true;
    const { loadChatChunk } = await freshLoader();
    const failed = loadChatChunk();
    // Vitest wraps a throwing mock factory's error in its own message.
    await expect(failed).rejects.toThrow();
    failing = false;
    const retried = loadChatChunk();
    expect(retried).not.toBe(failed);
    const chunk = await retried;
    expect((chunk.createAndOpenConversation as unknown as () => string)()).toBe("chat chunk");
    expect(factoryRuns).toBe(2);
  });

  it("prefetching starts the load the later call reuses, and swallows a failure", async () => {
    failing = true;
    const { loadChatChunk, prefetchChatChunk } = await freshLoader();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      prefetchChatChunk();
      await vi.waitFor(() => expect(factoryRuns).toBe(1));
      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).not.toHaveBeenCalled();
      failing = false;
      prefetchChatChunk();
      const chunk = await loadChatChunk();
      expect(factoryRuns).toBe(2);
      expect(await loadChatChunk()).toBe(chunk);
      expect(factoryRuns).toBe(2);
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});
