import { sql } from "drizzle-orm";
import type { Tx } from "../../../db/tx.js";
import { aiConversationSummaries } from "../../../db/schema.js";
import type { StoredSummary } from "../context.js";
import type { StoredUsage } from "../stored-usage.js";

/**
 * `usage` null unless the summary was made by hand. False when one that reaches as far or further is stored already: it stays.
 * Throws a foreign key error when the conversation is gone.
 */
export async function saveSummaryInTx(tx: Tx, s: { conversationId: string; summary: StoredSummary; usage: StoredUsage | null }): Promise<boolean> {
  const { fromSeq, throughSeq, text, atSeq } = s.summary;
  const saved = await tx
    .insert(aiConversationSummaries)
    .values({ conversationId: s.conversationId, fromSeq, throughSeq, text, atSeq, usage: s.usage })
    .onConflictDoUpdate({
      target: aiConversationSummaries.conversationId,
      set: { fromSeq, throughSeq, text, atSeq, usage: s.usage, createdAt: sql`now()` },
      setWhere: sql`excluded.through_seq > ${aiConversationSummaries.throughSeq}`,
    })
    .returning({ throughSeq: aiConversationSummaries.throughSeq });
  return saved.length > 0;
}
