// Runs under READ COMMITTED: the statement after a lock takes a fresh snapshot, so it sees rows the previous holder committed.
import { and, count, eq, inArray, sql } from "drizzle-orm";
import type { ChatEndCode, ChatMessageStatus, ChatWriteMode } from "@knotebook/shared";
import type { Tx } from "../../../db/tx.js";
import { aiConversationReferences, aiConversations, aiMessages, spaceItems, users } from "../../../db/schema.js";
import { accessQuery, noteAccessFromRow } from "../../../notes/service.js";
import { storeSuggestionsInTx } from "../../edits/tx/suggestions.js";
import type { NoteSuggestions } from "../../edits/types.js";
import type { StoredReadRecord } from "../record.js";
import type { StoredUsage } from "../stored-usage.js";
import { insertChatNoteInTx, type NewChatNote } from "./notes.js";

// Callers hold the conversation for its one question at a time, so no other write takes the same seq; the unique index is the last guard.
const nextSeq = (conversationId: string) =>
  sql<number>`(select coalesce(max(${aiMessages.seq}), 0) + 1 from ${aiMessages} where ${aiMessages.conversationId} = ${conversationId})`;

/**
 * `text` is already trimmed and within the question limit; `title` is used only when the conversation has none yet.
 * `referencesOnly` comes from the statement that stores the question, so a switch saved before the question counts and a later one doesn't.
 */
export async function insertUserMessageInTx(tx: Tx, m: { conversationId: string; text: string; title: string }): Promise<{ id: string; referencesOnly: boolean }> {
  const [row] = await tx
    .insert(aiMessages)
    .values({ conversationId: m.conversationId, seq: nextSeq(m.conversationId), role: "user", text: m.text, status: "complete" })
    .returning({ id: aiMessages.id });
  // updated_at is what retention goes by, so a conversation being answered is never purged.
  // unread: asking means the person is looking at this conversation; the read route's guard also relies on this clear.
  const [conversation] = await tx
    .update(aiConversations)
    .set({ title: sql`coalesce(${aiConversations.title}, ${m.title})`, updatedAt: sql`now()`, unread: false })
    .where(eq(aiConversations.id, m.conversationId))
    .returning({ referencesOnly: aiConversations.referencesOnly });
  return { id: row!.id, referencesOnly: conversation!.referencesOnly };
}

/** `note` and `edits` are stored with the answer or not at all; `applying` as for `storeSuggestionsInTx`. A conversation deleted meanwhile fails the foreign key; callers report it as save_failed. */
export async function insertAssistantMessageInTx(
  tx: Tx,
  m: { userId: string; conversationId: string; text: string; status: ChatMessageStatus; code: ChatEndCode | null; sourceNoteIds: readonly string[]; withoutReferences: boolean; readRecord: StoredReadRecord | null; usage: StoredUsage | null; note: Omit<NewChatNote, "messageId"> | null; edits: readonly NoteSuggestions[]; applying: ReadonlySet<string> },
): Promise<string> {
  const [row] = await tx
    .insert(aiMessages)
    .values({ conversationId: m.conversationId, seq: nextSeq(m.conversationId), role: "assistant", text: m.text, status: m.status, code: m.code, sourceNoteIds: [...m.sourceNoteIds], withoutReferences: m.withoutReferences, readRecord: m.readRecord, usage: m.usage })
    .returning({ id: aiMessages.id });
  await tx.update(aiConversations).set({ updatedAt: sql`now()`, unread: true }).where(eq(aiConversations.id, m.conversationId));
  if (m.note !== null) await insertChatNoteInTx(tx, { ...m.note, messageId: row!.id });
  await storeSuggestionsInTx(tx, { userId: m.userId, messageId: row!.id, notes: m.edits, applying: m.applying });
  return row!.id;
}

/** A lock timeout throws 55P03; callers map it to 409 server_busy. */
export async function lockAiConversationsInTx(tx: Tx, userId: string, lockTimeoutMs: number): Promise<void> {
  if (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs <= 0) {
    throw new Error(`lockAiConversationsInTx: lockTimeoutMs must be a positive integer (got ${lockTimeoutMs})`);
  }
  await tx.execute(sql`select set_config('lock_timeout', ${`${lockTimeoutMs}ms`}::text, true)`);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('ai-conversations:' || ${userId}::text, 0))`);
  await tx.execute(sql`set local lock_timeout to default`);
}

export type CreateAiConversationResult = { kind: "ok"; id: string } | { kind: "limit" } | { kind: "note_not_found" };

/**
 * Counted under the per-user lock, so two creates at once can't both pass the limit. A lowered limit only blocks new conversations.
 * `noteId` is a lowercased UUID or null; a note the asker can't read now fails exactly like a missing one, before the limit is looked at.
 * `referencesOnly` or `writeMode` undefined: the asker's own default.
 */
export async function createAiConversationInTx(
  tx: Tx,
  c: { userId: string; limit: number; lockTimeoutMs: number; noteId: string | null; referencesOnly?: boolean; writeMode?: ChatWriteMode },
): Promise<CreateAiConversationResult> {
  await lockAiConversationsInTx(tx, c.userId, c.lockTimeoutMs);
  if (c.noteId !== null && noteAccessFromRow((await accessQuery(tx, c.userId, c.noteId))[0], c.userId).role === "none") return { kind: "note_not_found" };
  const [row] = await tx.select({ n: count() }).from(aiConversations).where(eq(aiConversations.userId, c.userId));
  if (row!.n >= c.limit) return { kind: "limit" };
  const [created] = await tx
    .insert(aiConversations)
    .values({
      userId: c.userId,
      referencesOnly: c.referencesOnly ?? sql`(select ${users.chatReferencesOnly} from ${users} where ${users.id} = ${c.userId})`,
      writeMode: c.writeMode ?? sql`(select ${users.chatWriteMode} from ${users} where ${users.id} = ${c.userId})`,
    })
    .returning({ id: aiConversations.id });
  // A new conversation has no references and the reference limit is at least 10, so there is nothing to count here.
  if (c.noteId !== null) await tx.insert(aiConversationReferences).values({ conversationId: created!.id, targetNoteId: c.noteId });
  return { kind: "ok", id: created!.id };
}

export type AddConversationReferencesResult = { kind: "ok" } | { kind: "conversation_not_found" } | { kind: "note_not_found" } | { kind: "item_not_found" } | { kind: "limit" };

/**
 * `noteIds` and `itemIds` are lowercased UUIDs without repeats, not both empty. The conversation row is locked first, so two adds at once count each other's rows.
 * A note the asker can't read now fails exactly like a missing one; an item that isn't in the asker's personal library (a group library's, someone else's) fails exactly like a missing one.
 * Adding references doesn't touch `updated_at`: the list is ordered by the last message.
 */
export async function addConversationReferencesInTx(
  tx: Tx,
  r: { userId: string; conversationId: string; noteIds: readonly string[]; itemIds: readonly string[]; limit: number },
): Promise<AddConversationReferencesResult> {
  const [conversation] = await tx
    .select({ id: aiConversations.id })
    .from(aiConversations)
    .where(and(eq(aiConversations.id, r.conversationId), eq(aiConversations.userId, r.userId)))
    .for("update");
  if (conversation === undefined) return { kind: "conversation_not_found" };
  for (const noteId of r.noteIds) {
    if (noteAccessFromRow((await accessQuery(tx, r.userId, noteId))[0], r.userId).role === "none") return { kind: "note_not_found" };
  }
  if (r.itemIds.length > 0) {
    // Key share: an item deleted after this check waits for this transaction, and its cascade then removes the new row.
    const owned = await tx
      .select({ id: spaceItems.id })
      .from(spaceItems)
      .where(and(inArray(spaceItems.id, [...r.itemIds]), eq(spaceItems.ownerId, r.userId)))
      .for("key share");
    if (owned.length !== r.itemIds.length) return { kind: "item_not_found" };
  }
  const [stored] = await tx.select({ n: count() }).from(aiConversationReferences).where(eq(aiConversationReferences.conversationId, r.conversationId));
  const inConversation = eq(aiConversationReferences.conversationId, r.conversationId);
  const presentNotes = r.noteIds.length === 0 ? [] : await tx.select({ id: aiConversationReferences.id }).from(aiConversationReferences).where(and(inConversation, inArray(aiConversationReferences.targetNoteId, [...r.noteIds])));
  const presentItems = r.itemIds.length === 0 ? [] : await tx.select({ id: aiConversationReferences.id }).from(aiConversationReferences).where(and(inConversation, inArray(aiConversationReferences.targetItemId, [...r.itemIds])));
  const added = r.noteIds.length - presentNotes.length + r.itemIds.length - presentItems.length;
  if (stored!.n + added > r.limit) return { kind: "limit" };
  await tx
    .insert(aiConversationReferences)
    .values([
      ...r.noteIds.map(noteId => ({ conversationId: r.conversationId, targetNoteId: noteId })),
      ...r.itemIds.map(itemId => ({ conversationId: r.conversationId, targetItemId: itemId })),
    ])
    .onConflictDoNothing();
  return { kind: "ok" };
}
