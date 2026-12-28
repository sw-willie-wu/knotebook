import { describe, expect, it, vi } from "vitest";
import { planChatNote } from "../../src/ai/chat/notes/plan.js";

const failingDb: unknown = new Proxy(() => undefined, {
  get: (_t, key) => (key === "then" ? (_ok: unknown, fail: (e: Error) => void) => fail(new Error("SECRET")) : () => failingDb),
});

describe("planChatNote when the database fails", () => {
  it.each([["auto", "failed"], ["custom", "failed"], ["ask", null]] as const)("%s: a draft for the person's own space, nothing created or charged", async (mode, reason) => {
    const consume = vi.fn(() => true);
    const error = vi.fn();
    const plan = await planChatNote(
      { db: failingDb as never, limiter: { consume }, log: { error } as never },
      { userId: "u", conversationId: "c", note: { title: "T", content: "x", group: "Sales", leftOut: 2 }, mode, question: "Put it in Sales", ownSourceIds: ["n1"], signal: new AbortController().signal },
    );
    expect(plan).toEqual({ create: false, draft: { id: expect.any(String), title: "T", markdown: "x", groupId: null, sourceNoteIds: ["n1"], leftOut: 2, reason } });
    expect(consume).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(error.mock.calls)).not.toContain("SECRET");
  });
});
