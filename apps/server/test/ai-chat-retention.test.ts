import { describe, expect, it } from "vitest";
import pino from "pino";
import { eq, inArray, sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { createAiChatPurger } from "../src/ai/chat/retention.js";
import type { Db } from "../src/db/index.js";
import { aiConversationReferences, aiConversations, aiMessages, notes } from "../src/db/schema.js";
import { chatApp, until } from "./ai-chat-helpers.js";
import { seedNote, seedUser } from "./group-helpers.js";
import { buildTestApp } from "./helpers.js";

const silent = pino({ level: "silent" }) as unknown as FastifyBaseLogger;
const setRetention = (db: Db, v: number | null) => db.execute(sql`update site_settings set ai_chat_retention_days = ${v}`);
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
const conversationIds = async (db: Db) => (await db.select({ id: aiConversations.id }).from(aiConversations)).map(r => r.id).sort();

async function seedConversation(db: Db, userId: string, updatedAt: Date, opts: { noteId?: string; unread?: boolean } = {}): Promise<string> {
  const [c] = await db.insert(aiConversations).values({ userId, updatedAt, unread: opts.unread ?? false }).returning({ id: aiConversations.id });
  if (opts.noteId !== undefined) {
    await db.insert(aiMessages).values([
      { conversationId: c!.id, seq: 1, role: "user", text: "q", status: "complete" },
      { conversationId: c!.id, seq: 2, role: "assistant", text: "a", status: "complete", sourceNoteIds: [opts.noteId] },
    ]);
    await db.insert(aiConversationReferences).values({ conversationId: c!.id, targetNoteId: opts.noteId });
  }
  return c!.id;
}

describe("the AI chat purge", () => {
  it("deletes conversations last updated before the retention days, empty ones too, with their messages and references", async () => {
    const { db } = await buildTestApp();
    const alice = await seedUser(db);
    const note = await seedNote(db, { ownerId: alice.id });
    await setRetention(db, 1);
    const oldWithMessages = await seedConversation(db, alice.id, daysAgo(2), { noteId: note.id });
    const oldEmpty = await seedConversation(db, alice.id, daysAgo(2));
    const fresh = await seedConversation(db, alice.id, new Date(), { noteId: note.id });
    const edge = await seedConversation(db, alice.id, new Date(Date.now() - 86_400_000 + 60_000));

    expect(await createAiChatPurger({ db, log: silent }).runOnce()).toBe(2);
    expect(await conversationIds(db)).toEqual([fresh, edge].sort());
    expect(await db.select().from(aiMessages).where(inArray(aiMessages.conversationId, [oldWithMessages, oldEmpty]))).toEqual([]);
    expect(await db.select().from(aiConversationReferences).where(inArray(aiConversationReferences.conversationId, [oldWithMessages, oldEmpty]))).toEqual([]);
    expect(await db.select().from(aiMessages).where(eq(aiMessages.conversationId, fresh))).toHaveLength(2);
    expect(await db.select({ id: notes.id }).from(notes).where(eq(notes.id, note.id))).toHaveLength(1);
  });

  it("an unread conversation expires like any other", async () => {
    const { db } = await buildTestApp();
    const alice = await seedUser(db);
    await setRetention(db, 1);
    await seedConversation(db, alice.id, daysAgo(2), { unread: true });
    await seedConversation(db, alice.id, daysAgo(2));
    const freshUnread = await seedConversation(db, alice.id, new Date(), { unread: true });
    const freshRead = await seedConversation(db, alice.id, new Date());

    expect(await createAiChatPurger({ db, log: silent }).runOnce()).toBe(2);
    expect(await conversationIds(db)).toEqual([freshUnread, freshRead].sort());
    const kept = await db.select({ id: aiConversations.id, unread: aiConversations.unread }).from(aiConversations);
    expect(Object.fromEntries(kept.map(r => [r.id, r.unread]))).toEqual({ [freshUnread]: true, [freshRead]: false });
  });

  it("null keeps everything; a change applies on the next round", async () => {
    const { db } = await buildTestApp();
    const alice = await seedUser(db);
    const purger = createAiChatPurger({ db, log: silent });
    await seedConversation(db, alice.id, daysAgo(100));
    await setRetention(db, null);
    expect(await purger.runOnce()).toBe(0);
    expect(await conversationIds(db)).toHaveLength(1);
    await setRetention(db, 200);
    expect(await purger.runOnce()).toBe(0);
    await setRetention(db, 90);
    expect(await purger.runOnce()).toBe(1);
    expect(await conversationIds(db)).toEqual([]);
  });

  it("works in bounded batches, oldest first", async () => {
    const { db } = await buildTestApp();
    const alice = await seedUser(db);
    await setRetention(db, 1);
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) ids.push(await seedConversation(db, alice.id, daysAgo(10 + i)));
    const purger = createAiChatPurger({ db, log: silent, batchSize: 2, maxBatches: 1 });
    expect(await purger.runOnce()).toBe(2);
    expect(await conversationIds(db)).toEqual(ids.slice(0, 3).sort());
    expect(await createAiChatPurger({ db, log: silent, batchSize: 2, maxBatches: 2 }).runOnce()).toBe(3);
    expect(await conversationIds(db)).toEqual([]);
  });

  it("never deletes a conversation being answered: the question moves updated_at to now before the model is called", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    await setRetention(s.ctx.db, 1);
    const conv = await s.create(alice);
    await s.setUpdatedAt(conv, daysAgo(2));
    const hold = s.holdNext();
    const question = s.ask(alice, conv, "still here?");
    await until("the held question", hold.started);
    expect(await createAiChatPurger({ db: s.ctx.db, log: silent }).runOnce()).toBe(0);
    hold.finish();
    expect((await question).events.at(-1)!.data).toMatchObject({ status: "complete" });
    expect(await conversationIds(s.ctx.db)).toEqual([conv]);
  });

  it("runs on its own when started, and stops with the app", async () => {
    const { app, db } = await buildTestApp({ startAiChatPurge: true, aiChatPurgeFirstDelayMs: 20, aiChatPurgeIntervalMs: 50 });
    const alice = await seedUser(db);
    await setRetention(db, 1);
    await seedConversation(db, alice.id, daysAgo(2));
    await until("the background purge", async () => (await conversationIds(db)).length === 0);
    await seedConversation(db, alice.id, daysAgo(2));
    await until("the next round", async () => (await conversationIds(db)).length === 0);
    await app.close();
    await seedConversation(db, alice.id, daysAgo(2));
    await new Promise(r => setTimeout(r, 200));
    expect(await conversationIds(db)).toHaveLength(1);
  });
});
