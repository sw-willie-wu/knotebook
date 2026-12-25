import { eq, sql } from "drizzle-orm";
import type { ChatEndCode, ChatMessageStatus } from "@knotebook/shared";
import type { Tx } from "../../../db/tx.js";
import { aiConversations, aiMessages } from "../../../db/schema.js";

// Callers hold the asker's one question at a time, so no other write takes the same seq; the unique index is the last guard.
const nextSeq = (conversationId: string) =>
  sql<number>`(select coalesce(max(${aiMessages.seq}), 0) + 1 from ${aiMessages} where ${aiMessages.conversationId} = ${conversationId})`;

/** `text` is already trimmed and within the question limit; `title` is used only when the conversation has none yet. */
export async function insertUserMessageInTx(tx: Tx, m: { conversationId: string; text: string; title: string }): Promise<string> {
  const [row] = await tx
    .insert(aiMessages)
    .values({ conversationId: m.conversationId, seq: nextSeq(m.conversationId), role: "user", text: m.text, status: "complete" })
    .returning({ id: aiMessages.id });
  // updated_at is what retention goes by, so a conversation being answered is never purged.
  await tx
    .update(aiConversations)
    .set({ title: sql`coalesce(${aiConversations.title}, ${m.title})`, updatedAt: sql`now()` })
    .where(eq(aiConversations.id, m.conversationId));
  return row!.id;
}

/** A conversation deleted meanwhile fails the foreign key; callers report it as save_failed. */
export async function insertAssistantMessageInTx(
  tx: Tx,
  m: { conversationId: string; text: string; status: ChatMessageStatus; code: ChatEndCode | null; sourceNoteIds: readonly string[] },
): Promise<string> {
  const [row] = await tx
    .insert(aiMessages)
    .values({ conversationId: m.conversationId, seq: nextSeq(m.conversationId), role: "assistant", text: m.text, status: m.status, code: m.code, sourceNoteIds: [...m.sourceNoteIds] })
    .returning({ id: aiMessages.id });
  await tx.update(aiConversations).set({ updatedAt: sql`now()` }).where(eq(aiConversations.id, m.conversationId));
  return row!.id;
}
