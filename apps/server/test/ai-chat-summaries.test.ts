import { describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { chatBudget } from "../src/ai/chat/budget.js";
import { condenseHistory, loadSummary } from "../src/ai/chat/condense.js";
import type { SeqTurn, StoredSummary } from "../src/ai/chat/context.js";
import type { StoredUsage } from "../src/ai/chat/stored-usage.js";
import { saveSummaryInTx } from "../src/ai/chat/tx/summaries.js";
import type { Db } from "../src/db/index.js";
import { aiConversationSummaries, aiConversations, aiMessages } from "../src/db/schema.js";
import { seedUser } from "./group-helpers.js";
import { buildTestApp } from "./helpers.js";

const USAGE: StoredUsage = { unit: "char", limit: 71_000, total: 20_000, reported: false, parts: { fixed: 15_000, memory: 4_000, question: 1_000, read: 0 }, modelId: "m", summary: true };
const summary = (throughSeq: number, o: Partial<StoredSummary> = {}): StoredSummary => ({ fromSeq: 1, throughSeq, text: `through ${throughSeq}`, atSeq: throughSeq + 2, ...o });

async function setup() {
  const { db } = await buildTestApp();
  const alice = await seedUser(db);
  const [conversation] = await db.insert(aiConversations).values({ userId: alice.id }).returning();
  const conversationId = conversation!.id;
  const save = (s: StoredSummary, usage: StoredUsage | null = null) => db.transaction(tx => saveSummaryInTx(tx, { conversationId, summary: s, usage }));
  return { db, conversationId, save };
}

describe("the stored summary of a conversation (#779)", () => {
  it("is one per conversation; a newer one takes its place, and what was made by hand goes with the old one", async () => {
    const { db, conversationId, save } = await setup();
    expect(await loadSummary(db, conversationId)).toBeNull();
    expect(await save(summary(4), USAGE)).toBe(true);
    expect(await loadSummary(db, conversationId)).toEqual({ ...summary(4), usage: USAGE });
    await db.update(aiConversationSummaries).set({ createdAt: sql`now() - interval '1 day'` });
    expect(await save(summary(8, { fromSeq: 3 }))).toBe(true);
    expect(await loadSummary(db, conversationId)).toEqual({ ...summary(8, { fromSeq: 3 }), usage: null });
    const rows = await db.select().from(aiConversationSummaries);
    expect(rows).toHaveLength(1);
    expect(Date.now() - rows[0]!.createdAt.getTime()).toBeLessThan(3_600_000);
  });

  it("an older one, or one that reaches as far, changes nothing", async () => {
    const { db, conversationId, save } = await setup();
    await save(summary(8), USAGE);
    expect(await save(summary(6))).toBe(false);
    expect(await save(summary(8, { text: "other" }))).toBe(false);
    expect(await loadSummary(db, conversationId)).toEqual({ ...summary(8), usage: USAGE });
  });

  it("saved at the same time, the one that reaches furthest is kept whole", async () => {
    const { db, conversationId, save } = await setup();
    await Promise.all([6, 10, 4, 8].map(n => save(summary(n, { fromSeq: n - 1 }))));
    expect(await loadSummary(db, conversationId)).toEqual({ ...summary(10, { fromSeq: 9 }), usage: null });
  });

  it("a usage in a shape this release doesn't know is read as none", async () => {
    const { db, conversationId, save } = await setup();
    await save(summary(4), USAGE);
    await db.update(aiConversationSummaries).set({ usage: sql`'{"unit":"page"}'::jsonb` });
    expect(await loadSummary(db, conversationId)).toEqual({ ...summary(4), usage: null });
  });

  describe("while condensing", () => {
    const turns: SeqTurn[] = [1, 3, 5].flatMap(seq => [{ seq, role: "user" as const, text: `q${seq}` }, { seq: seq + 1, role: "assistant" as const, text: "a".repeat(30_000) }]);
    const condense = (db: Db, conversationId: string, answer: string) =>
      condenseHistory({
        turns, earlier: null,
        budget: chatBudget({ contextTokens: null, fixedChars: 15_000, limits: { questionChars: 4_000, historyChars: 12_000, toolResultChars: 40_000 } }),
        ask: async () => answer,
        save: async s => void (await db.transaction(tx => saveSummaryInTx(tx, { conversationId, summary: s, usage: null }))),
        signal: new AbortController().signal,
        onProgress: () => {},
      });

    it("the longest text fits the column, and the messages stay as they are", async () => {
      const { db, conversationId } = await setup();
      await db.insert(aiMessages).values(turns.map(t => ({ conversationId, seq: t.seq, role: t.role, text: t.text, status: "complete" as const })));
      const before = await db.select().from(aiMessages).where(eq(aiMessages.conversationId, conversationId));
      expect(await condense(db, conversationId, `要求\n${"摘\u{1F600}".repeat(3_000)}\u0000`)).toMatchObject({ kind: "ok", done: true });
      expect(await loadSummary(db, conversationId)).toMatchObject({ fromSeq: 1, throughSeq: 4, atSeq: 6 });
      expect(await db.select().from(aiMessages).where(eq(aiMessages.conversationId, conversationId))).toEqual(before);
    });

    it("a conversation deleted meanwhile is a failure, not an exception", async () => {
      const { db, conversationId } = await setup();
      await db.delete(aiConversations).where(eq(aiConversations.id, conversationId));
      expect(await condense(db, conversationId, "a\nb")).toMatchObject({ kind: "failed", reason: "storage" });
      expect(await db.select().from(aiConversationSummaries)).toEqual([]);
    });
  });
});
