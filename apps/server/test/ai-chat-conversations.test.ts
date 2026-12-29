import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { and, asc, count, eq } from "drizzle-orm";
import type { ChatConversationDto, NoteReferenceDto } from "@knotebook/shared";
import { aiConversationReferences, aiConversations, aiMessages, noteShares, notes, siteSettings, spaceItems } from "../src/db/schema.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import { chatApp, until } from "./ai-chat-helpers.js";
import { seedTokenForUser } from "./editing-helpers.js";
import { insertLibraryFile } from "./extraction-helpers.js";
import { cookieOf, seedGroup, seedNote, seedShare, seedUser, type SeededUser } from "./group-helpers.js";
import { multipartFile, pngOf, QUOTA_BOUNDARY } from "./storage-helpers.js";
import { c as chunk, textReply, writeSse } from "./unit/chat-upstream-fake.js";

type Scene = Awaited<ReturnType<typeof chatApp>>;

async function snapshot(s: Scene) {
  const n = async (t: typeof aiConversations | typeof aiMessages | typeof aiConversationReferences) => (await s.ctx.db.select({ n: count() }).from(t))[0]!.n;
  return { conversations: await n(aiConversations), messages: await n(aiMessages), references: await n(aiConversationReferences) };
}

const refsOf = async (s: Scene, u: SeededUser, conv: string) =>
  ((await s.call(u, "GET", `/api/ai/chat/conversations/${conv}/references`)).json() as { references: NoteReferenceDto[] }).references;
const addRefs = (s: Scene, u: SeededUser, conv: string, noteIds: string[]) =>
  s.call(u, "POST", `/api/ai/chat/conversations/${conv}/references`, { targets: noteIds.map(noteId => ({ kind: "note", noteId })) });
const conversationOf = async (s: Scene, u: SeededUser, conv: string) => (await s.call(u, "GET", `/api/ai/chat/conversations/${conv}`)).json() as ChatConversationDto;

async function insertMessages(s: Scene, conv: string, rows: Array<{ role: "user" | "assistant"; text: string; sourceNoteIds?: string[] }>) {
  const [{ n }] = (await s.ctx.db.select({ n: count() }).from(aiMessages).where(eq(aiMessages.conversationId, conv))) as [{ n: number }];
  await s.ctx.db
    .insert(aiMessages)
    .values(rows.map((r, i) => ({ conversationId: conv, seq: n + i + 1, role: r.role, text: r.text, status: "complete", sourceNoteIds: r.sourceNoteIds ?? [] })));
}

describe("a conversation belongs to its owner only", () => {
  it("another user's ids answer exactly like missing ones on every route, and change nothing", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const bob = await seedUser(s.ctx.db);
    const note = await seedNote(s.ctx.db, { ownerId: alice.id }, { title: "Alice's note" });
    const bobsNote = await seedNote(s.ctx.db, { ownerId: bob.id }, { title: "Bob's note" });
    const conv = await s.create(alice);
    expect((await s.ask(alice, conv, "first question")).events.at(-1)!.data).toMatchObject({ status: "complete" });
    expect((await addRefs(s, alice, conv, [note.id])).statusCode).toBe(200);
    const [ref] = await refsOf(s, alice, conv);
    const before = await snapshot(s);
    const rowBefore = (await s.ctx.db.select().from(aiConversations).where(eq(aiConversations.id, conv)))[0];

    const missing = randomUUID();
    const pairs: Array<[string, "GET" | "POST" | "PATCH" | "DELETE", (id: string) => string, unknown?]> = [
      ["read", "GET", id => `/api/ai/chat/conversations/${id}`],
      ["rename", "PATCH", id => `/api/ai/chat/conversations/${id}`, { title: "Taken over" }],
      ["delete", "DELETE", id => `/api/ai/chat/conversations/${id}`],
      ["references", "GET", id => `/api/ai/chat/conversations/${id}/references`],
      ["add reference", "POST", id => `/api/ai/chat/conversations/${id}/references`, { targets: [{ kind: "note", noteId: bobsNote.id }] }],
      ["remove reference", "DELETE", id => `/api/ai/chat/conversations/${id}/references/${ref!.id}`],
      ["question", "POST", () => "/api/ai/chat/questions", undefined],
    ];
    for (const [label, method, url, payload] of pairs) {
      const body = (id: string) => (label === "question" ? { conversation_id: id, question: "hi" } : payload);
      const theirs = await s.call(bob, method, url(conv), body(conv));
      const none = await s.call(bob, method, url(missing), body(missing));
      expect(theirs.statusCode, label).toBe(404);
      expect(theirs.body, label).toBe(none.body);
    }
    const notUuid = await s.call(bob, "GET", "/api/ai/chat/conversations/not-a-uuid");
    expect(notUuid.statusCode).toBe(404);

    expect(await snapshot(s)).toEqual(before);
    expect((await s.ctx.db.select().from(aiConversations).where(eq(aiConversations.id, conv)))[0]).toEqual(rowBefore);
    // The batch route answers 200 with a per-id result: another person's id is reported exactly like an unknown one.
    const batch = await s.call(bob, "POST", "/api/ai/chat/conversations/delete", { ids: [conv, missing] });
    expect(batch.statusCode).toBe(200);
    expect(batch.json()).toEqual({ deleted: [], skipped: [{ id: conv, reason: "not_found" }, { id: missing, reason: "not_found" }] });
    expect((await s.ctx.db.select().from(aiConversations).where(eq(aiConversations.id, conv)))[0]).toEqual(rowBefore);
    expect(await snapshot(s)).toEqual(before);
    expect(await refsOf(s, alice, conv)).toHaveLength(1);
    const bobsList = (await s.call(bob, "GET", "/api/ai/chat/conversations")).json() as { conversations: unknown[] };
    expect(bobsList.conversations).toEqual([]);
    const alicesList = (await s.call(alice, "GET", "/api/ai/chat/conversations")).json() as { conversations: Array<{ id: string }> };
    expect(alicesList.conversations.map(c => c.id)).toEqual([conv]);
  });

  it("an API token is not a session: every conversation route answers 401", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const conv = await s.create(alice);
    const { token } = await seedTokenForUser(s.ctx.db, alice.id, "notes:read");
    const headers = { authorization: `Bearer ${token}` };
    for (const [method, url, payload] of [
      ["GET", "/api/ai/chat/conversations", undefined],
      ["POST", "/api/ai/chat/conversations", {}],
      ["GET", `/api/ai/chat/conversations/${conv}`, undefined],
      ["PATCH", `/api/ai/chat/conversations/${conv}`, { title: "Renamed by token" }],
      ["DELETE", `/api/ai/chat/conversations/${conv}`, undefined],
      ["POST", "/api/ai/chat/conversations/delete", { ids: [conv] }],
      ["GET", `/api/ai/chat/conversations/${conv}/references`, undefined],
      ["POST", "/api/ai/chat/questions", { conversation_id: conv, question: "hi" }],
    ] as const) {
      const res = await s.ctx.app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }
    expect((await snapshot(s)).conversations).toBe(1);
    expect((await conversationOf(s, alice, conv)).title).toBeNull();
  });
  it("an id that isn't a UUID answers like a missing one on every route", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const conv = await s.create(alice);
    const missing = randomUUID();
    const cases: Array<["GET" | "PATCH" | "DELETE", string, string]> = [
      ["GET", "/api/ai/chat/conversations/not-a-uuid", `/api/ai/chat/conversations/${missing}`],
      ["PATCH", "/api/ai/chat/conversations/not-a-uuid", `/api/ai/chat/conversations/${missing}`],
      ["DELETE", "/api/ai/chat/conversations/not-a-uuid", `/api/ai/chat/conversations/${missing}`],
      ["GET", "/api/ai/chat/conversations/not-a-uuid/references", `/api/ai/chat/conversations/${missing}/references`],
      ["DELETE", `/api/ai/chat/conversations/${conv}/references/not-a-uuid`, `/api/ai/chat/conversations/${conv}/references/${missing}`],
      ["DELETE", `/api/ai/chat/conversations/not-a-uuid/references/${missing}`, `/api/ai/chat/conversations/${missing}/references/${missing}`],
    ];
    for (const [method, bad, none] of cases) {
      const payload = method === "PATCH" ? { title: "Renamed" } : undefined;
      const a = await s.call(alice, method, bad, payload);
      const b = await s.call(alice, method, none, payload);
      expect(a.statusCode, bad).toBe(404);
      expect(a.body, bad).toBe(b.body);
    }
    const add = (id: string) => s.call(alice, "POST", `/api/ai/chat/conversations/${id}/references`, { targets: [{ kind: "note", noteId: missing }] });
    const badAdd = await add("not-a-uuid");
    expect(badAdd.statusCode).toBe(404);
    expect(badAdd.body).toBe((await add(missing)).body);
    expect((await s.call(alice, "GET", `/api/ai/chat/conversations/${conv.toUpperCase()}`)).statusCode).toBe(200);
  });
});

describe("creating and listing", () => {
  it("the list returns all 2 000 at the highest limit", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    await s.ctx.siteLimits.update(s.admin.id, { aiChatConversationsPerUser: 2_000 });
    await s.ctx.db.$client.query("insert into ai_conversations (user_id) select $1::uuid from generate_series(1, 2000)", [alice.id]);
    const res = await s.call(alice, "GET", "/api/ai/chat/conversations");
    expect(res.statusCode).toBe(200);
    expect(res.json().conversations).toHaveLength(2_000);
  });

  it("stops at aiChatConversationsPerUser, counts only the creator's own, and keeps rows above a lowered limit", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const bob = await seedUser(s.ctx.db);
    await s.ctx.siteLimits.update(s.admin.id, { aiChatConversationsPerUser: 20 });
    for (let i = 0; i < 12; i += 1) await s.create(bob);
    await s.ctx.siteLimits.update(s.admin.id, { aiChatConversationsPerUser: 10 });
    const over = await s.call(bob, "POST", "/api/ai/chat/conversations", {});
    expect(over.statusCode).toBe(409);
    expect(over.json().error.code).toBe("conversation_limit");
    expect((await s.ctx.db.select({ n: count() }).from(aiConversations).where(eq(aiConversations.userId, bob.id)))[0]!.n).toBe(12);
    expect(((await s.call(bob, "GET", "/api/ai/chat/conversations")).json() as { conversations: unknown[] }).conversations).toHaveLength(10);

    const ids: string[] = [];
    for (let i = 0; i < 10; i += 1) ids.push(await s.create(alice));
    const full = await s.call(alice, "POST", "/api/ai/chat/conversations", {});
    expect(full.statusCode).toBe(409);
    expect(full.json().error.code).toBe("conversation_limit");
    expect((await s.call(alice, "POST", "/api/ai/chat/conversations", { x: 1 })).statusCode).toBe(400);
  });

  it("fifteen creates at once give exactly the limit", async () => {
    // A long lock timeout so that a slow machine queues the creates instead of answering server_busy.
    const s = await chatApp({ storageLockTimeoutMs: 60_000 });
    const carol = await seedUser(s.ctx.db);
    await s.ctx.siteLimits.update(s.admin.id, { aiChatConversationsPerUser: 10 });
    const results = await Promise.all(Array.from({ length: 15 }, () => s.call(carol, "POST", "/api/ai/chat/conversations", {})));
    expect(results.filter(r => r.statusCode === 201)).toHaveLength(10);
    expect(results.filter(r => r.statusCode === 409).map(r => r.json().error.code)).toEqual(Array(5).fill("conversation_limit"));
    expect((await s.ctx.db.select({ n: count() }).from(aiConversations).where(eq(aiConversations.userId, carol.id)))[0]!.n).toBe(10);
  });

  it("the list is newest first by last message", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const a = await s.create(alice);
    const b = await s.create(alice);
    const c = await s.create(alice);
    await s.setUpdatedAt(a, new Date("2026-01-03T00:00:00Z"));
    await s.setUpdatedAt(b, new Date("2026-01-01T00:00:00Z"));
    await s.setUpdatedAt(c, new Date("2026-01-02T00:00:00Z"));
    const list = (await s.call(alice, "GET", "/api/ai/chat/conversations")).json() as { conversations: Array<{ id: string; title: string | null; updatedAt: string; unread: boolean }> };
    expect(list.conversations).toEqual([
      { id: a, title: null, updatedAt: "2026-01-03T00:00:00.000Z", unread: false },
      { id: c, title: null, updatedAt: "2026-01-02T00:00:00.000Z", unread: false },
      { id: b, title: null, updatedAt: "2026-01-01T00:00:00.000Z", unread: false },
    ]);
  });

  it("the edit limit applies to create, rename, delete and both reference changes", async () => {
    const s = await chatApp({ limiters: { edit: new FixedWindowLimiter({ limit: 1, windowMs: 60_000 }) } });
    const alice = await seedUser(s.ctx.db);
    const note = await seedNote(s.ctx.db, { ownerId: alice.id });
    const conv = await s.create(alice);
    const before = await snapshot(s);
    for (const res of [
      await s.call(alice, "POST", "/api/ai/chat/conversations", {}),
      await s.call(alice, "PATCH", `/api/ai/chat/conversations/${conv}`, { title: "Renamed" }),
      await s.call(alice, "DELETE", `/api/ai/chat/conversations/${conv}`),
      await addRefs(s, alice, conv, [note.id]),
      await s.call(alice, "DELETE", `/api/ai/chat/conversations/${conv}/references/${randomUUID()}`),
    ]) {
      expect(res.statusCode).toBe(429);
      expect(res.json().error.code).toBe("too_many_requests");
    }
    expect(await snapshot(s)).toEqual(before);
    expect((await conversationOf(s, alice, conv)).title).toBeNull();
  });
  it("answers 409 server_busy when the per-user lock isn't free in time", async () => {
    const s = await chatApp({ storageLockTimeoutMs: 300 });
    const alice = await seedUser(s.ctx.db);
    const holder = await s.ctx.db.$client.connect();
    try {
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock(hashtextextended('ai-conversations:' || $1::text, 0))", [alice.id]);
      const res = await s.call(alice, "POST", "/api/ai/chat/conversations", {});
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toEqual({ code: "server_busy", message: "The server is busy. Try again in a moment." });
    } finally {
      try {
        await holder.query("rollback");
      } finally {
        holder.release();
      }
    }
    expect((await snapshot(s)).conversations).toBe(0);
    await s.create(alice);
  });
});

describe("reading a conversation", () => {
  it("messages in order, sources re-checked on every read, the answer text unchanged", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const bob = await seedUser(s.ctx.db);
    const group = await seedGroup(s.ctx.db, `g-${randomUUID().slice(0, 8)}`, [{ userId: alice.id, role: "member" }]);
    const mine = await seedNote(s.ctx.db, { ownerId: alice.id }, { title: "Mine" });
    const sharedNote = await seedNote(s.ctx.db, { ownerId: bob.id }, { title: "Shared" });
    await seedShare(s.ctx.db, sharedNote.id, alice.id, "viewer");
    const groupNote = await seedNote(s.ctx.db, { groupId: group.id }, { title: "Group" });
    const conv = await s.create(alice);
    const ANSWER = "See [Mine](/notes/x) and **Shared**.";
    await insertMessages(s, conv, [
      { role: "user", text: "what do I have?" },
      { role: "assistant", text: ANSWER, sourceNoteIds: [sharedNote.id, mine.id, groupNote.id, randomUUID()] },
    ]);

    let got = await conversationOf(s, alice, conv);
    expect(got.messages.map(m => [m.role, m.text, m.status])).toEqual([
      ["user", "what do I have?", "complete"],
      ["assistant", ANSWER, "complete"],
    ]);
    expect(got.messages[0]).not.toHaveProperty("code");
    expect(got.messages[1]!.sources).toEqual([
      { noteId: sharedNote.id, title: "Shared" },
      { noteId: mine.id, title: "Mine" },
      { noteId: groupNote.id, title: "Group" },
    ]);
    expect(got.messages[1]!.unavailableSources).toBe(1);

    await s.ctx.db.delete(noteShares).where(and(eq(noteShares.noteId, sharedNote.id), eq(noteShares.userId, alice.id)));
    await s.ctx.db.update(notes).set({ deletedAt: new Date(), deletedBy: alice.id }).where(eq(notes.id, mine.id));
    got = await conversationOf(s, alice, conv);
    expect(got.messages[1]!.sources).toEqual([{ noteId: groupNote.id, title: "Group" }]);
    expect(got.messages[1]!.unavailableSources).toBe(3);
    expect(JSON.stringify(got)).not.toContain("Shared\"");
    expect(got.messages[1]!.text).toBe(ANSWER);

    await s.ctx.db.update(notes).set({ deletedAt: null, deletedBy: null }).where(eq(notes.id, mine.id));
    await s.ctx.db.delete(notes).where(eq(notes.id, groupNote.id));
    got = await conversationOf(s, alice, conv);
    expect(got.messages[1]!.sources).toEqual([{ noteId: mine.id, title: "Mine" }]);
    expect(got.messages[1]!.unavailableSources).toBe(3);
    expect(got.messages[1]!.text).toBe(ANSWER);
  });
});

describe("deleting a conversation", () => {
  it("cascades to messages and references, keeps notes, and waits while that conversation is answered; the person's other conversations can be deleted", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const note = await seedNote(s.ctx.db, { ownerId: alice.id });
    const busy = await s.create(alice);
    const busy2 = await s.create(alice);
    const other = await s.create(alice);
    await addRefs(s, alice, busy, [note.id]);
    await addRefs(s, alice, other, [note.id]);
    await insertMessages(s, other, [{ role: "user", text: "q" }, { role: "assistant", text: "a", sourceNoteIds: [note.id] }]);

    const hold = s.holdEach();
    const question = s.ask(alice, busy, "keep going");
    await until("the first held question", () => hold.started() === 1);
    const question2 = s.ask(alice, busy2, "and this one");
    await until("the second held question", () => hold.started() === 2);
    for (const id of [busy, busy2]) {
      const refused = await s.call(alice, "DELETE", `/api/ai/chat/conversations/${id}`);
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toEqual({ code: "chat_busy", message: "This conversation is still being answered or condensed. Wait for it to finish; an answer can also be stopped." });
    }
    const bob = await seedUser(s.ctx.db);
    const theirs = await s.call(bob, "DELETE", `/api/ai/chat/conversations/${busy}`);
    expect(theirs.statusCode).toBe(404);
    expect(theirs.body).toBe((await s.call(bob, "DELETE", `/api/ai/chat/conversations/${randomUUID()}`)).body);

    expect((await s.call(alice, "DELETE", `/api/ai/chat/conversations/${other}`)).statusCode).toBe(204);
    expect(await s.ctx.db.select().from(aiMessages).where(eq(aiMessages.conversationId, other))).toEqual([]);
    expect(await s.ctx.db.select().from(aiConversationReferences).where(eq(aiConversationReferences.conversationId, other))).toEqual([]);
    expect(await s.ctx.db.select({ id: notes.id }).from(notes).where(eq(notes.id, note.id))).toHaveLength(1);
    expect((await s.call(alice, "DELETE", `/api/ai/chat/conversations/${other}`)).statusCode).toBe(404);

    hold.finish(0);
    expect((await question).events.at(-1)!.data).toMatchObject({ status: "complete" });
    expect((await s.call(alice, "DELETE", `/api/ai/chat/conversations/${busy}`)).statusCode).toBe(204);
    expect(await s.ctx.db.select().from(aiMessages).where(eq(aiMessages.conversationId, busy))).toEqual([]);
    expect(await s.ctx.db.select({ id: notes.id }).from(notes).where(eq(notes.id, note.id))).toHaveLength(1);
    expect((await s.call(alice, "DELETE", `/api/ai/chat/conversations/${busy2}`)).statusCode).toBe(409);
    hold.finish(1);
    expect((await question2).events.at(-1)!.data).toMatchObject({ status: "complete" });
    expect((await s.call(alice, "DELETE", `/api/ai/chat/conversations/${busy2}`)).statusCode).toBe(204);
  });
});

describe("renaming a conversation", () => {
  const rename = (s: Scene, u: SeededUser, id: string, payload: unknown) => s.call(u, "PATCH", `/api/ai/chat/conversations/${id}`, payload);
  const rowOf = async (s: Scene, id: string) => (await s.ctx.db.select().from(aiConversations).where(eq(aiConversations.id, id)))[0]!;

  it("stores the trimmed title, answers {id, title, referencesOnly, writeMode}, and leaves updatedAt alone", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const conv = await s.create(alice);
    const stamp = new Date("2026-01-02T03:04:05.000Z");
    await s.setUpdatedAt(conv, stamp);
    const res = await rename(s, alice, conv.toUpperCase(), { title: "  Trip plan  " });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: conv, title: "Trip plan", referencesOnly: false, writeMode: "ask" });
    const row = await rowOf(s, conv);
    expect(row.title).toBe("Trip plan");
    expect(row.updatedAt).toEqual(stamp);
    expect((await conversationOf(s, alice, conv)).title).toBe("Trip plan");
    const list = (await s.call(alice, "GET", "/api/ai/chat/conversations")).json() as { conversations: Array<{ title: string | null; updatedAt: string }> };
    expect(list.conversations).toEqual([expect.objectContaining({ title: "Trip plan", updatedAt: stamp.toISOString() })]);
  });

  it("changes only the caller's own conversation: another person's id and an unknown id answer alike", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const bob = await seedUser(s.ctx.db);
    const mine = await s.create(alice);
    const bobs = await s.create(bob);
    expect((await rename(s, alice, mine, { title: "Alice's" })).statusCode).toBe(200);
    expect((await rename(s, bob, bobs, { title: "Bob's" })).statusCode).toBe(200);

    const theirs = await rename(s, bob, mine, { title: "Hijacked" });
    const none = await rename(s, bob, randomUUID(), { title: "Hijacked" });
    expect(theirs.statusCode).toBe(404);
    expect(theirs.body).toBe(none.body);
    expect((await rowOf(s, mine)).title).toBe("Alice's");
    expect((await rowOf(s, bobs)).title).toBe("Bob's");
  });

  it("refuses a bad body with 400, changes nothing, and doesn't charge the write budget", async () => {
    const s = await chatApp({ limiters: { edit: new FixedWindowLimiter({ limit: 3, windowMs: 60_000 }) } });
    const alice = await seedUser(s.ctx.db);
    const conv = await s.create(alice);
    expect((await rename(s, alice, conv, { title: "Kept" })).statusCode).toBe(200);
    const bad: unknown[] = [
      {},
      { title: 5 },
      { title: null },
      { title: "ok", extra: 1 },
      { title: "" },
      { title: "   " },
      { title: "a".repeat(201) },
      { title: "a\u0000b" },
      { title: "a\ud83db" },
      { title: "line one\nline two" },
      { title: "line one\u2028line two" },
    ];
    for (const payload of bad) {
      const res = await rename(s, alice, conv, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json().error.code).toBe("invalid_body");
    }
    expect((await s.call(alice, "PATCH", `/api/ai/chat/conversations/${conv}`)).statusCode).toBe(400);
    expect((await rename(s, alice, "not-a-uuid", { title: "" })).statusCode).toBe(404);
    expect((await rowOf(s, conv)).title).toBe("Kept");
    expect((await rename(s, alice, "not-a-uuid", { title: "Not counted" })).statusCode).toBe(404);
    expect((await rename(s, alice, conv, { title: "Third write" })).statusCode).toBe(200);
    expect((await rename(s, alice, conv, { title: "Over" })).statusCode).toBe(429);
  });

  it("accepts exactly 200 code units", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const conv = await s.create(alice);
    const title = `${"a".repeat(198)}\u{1F600}`;
    expect((await rename(s, alice, conv, { title })).statusCode).toBe(200);
    expect((await rowOf(s, conv)).title).toBe(title);
  });

  it("answers 404 with the no-route body while chat is off, changes nothing, and doesn't charge the write budget", async () => {
    const s = await chatApp({ limiters: { edit: new FixedWindowLimiter({ limit: 3, windowMs: 60_000 }) } });
    const alice = await seedUser(s.ctx.db);
    const conv = await s.create(alice);
    expect((await rename(s, alice, conv, { title: "Before" })).statusCode).toBe(200);
    await s.ctx.db.update(siteSettings).set({ aiChatEnabled: false });
    const res = await rename(s, alice, conv, { title: "After" });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toEqual({ code: "not_found", message: "No endpoint matches this method and path." });
    expect((await rowOf(s, conv)).title).toBe("Before");
    await s.ctx.db.update(siteSettings).set({ aiChatEnabled: true });
    expect((await rename(s, alice, conv, { title: "Third write" })).statusCode).toBe(200);
  });

  it("charges the write budget once per rename and answers 429 after it", async () => {
    const s = await chatApp({ limiters: { edit: new FixedWindowLimiter({ limit: 3, windowMs: 60_000 }) } });
    const alice = await seedUser(s.ctx.db);
    const conv = await s.create(alice);
    expect((await rename(s, alice, conv, { title: "One" })).statusCode).toBe(200);
    expect((await rename(s, alice, conv, { title: "Two" })).statusCode).toBe(200);
    const over = await rename(s, alice, conv, { title: "Three" });
    expect(over.statusCode).toBe(429);
    expect(over.json().error.code).toBe("too_many_requests");
    expect((await rowOf(s, conv)).title).toBe("Two");
  });

  it("works while that conversation is being answered, and the question keeps the new title", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const conv = await s.create(alice);
    const hold = s.holdNext();
    const question = s.ask(alice, conv, "what is in my notes?");
    await until("the held question", hold.started);
    const res = await rename(s, alice, conv, { title: "Mine" });
    expect(res.statusCode).toBe(200);
    hold.finish();
    expect((await question).events.at(-1)!.data).toMatchObject({ status: "complete" });
    expect((await rowOf(s, conv)).title).toBe("Mine");
  });

  it("a renamed conversation keeps its title through the first question", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const conv = await s.create(alice);
    expect((await rename(s, alice, conv, { title: "Chosen" })).statusCode).toBe(200);
    expect((await s.ask(alice, conv, "an unrelated first question")).events.at(-1)!.data).toMatchObject({ status: "complete" });
    expect((await rowOf(s, conv)).title).toBe("Chosen");
    const other = await s.create(alice);
    expect((await s.ask(alice, other, "an unrelated first question")).events.at(-1)!.data).toMatchObject({ status: "complete" });
    expect((await rowOf(s, other)).title).toBe("an unrelated first question");
  });
});

describe("deleting several conversations", () => {
  const BATCH = "/api/ai/chat/conversations/delete";
  const del = (s: Scene, u: SeededUser, ids: unknown) => s.call(u, "POST", BATCH, { ids });
  const exists = async (s: Scene, id: string) => (await s.ctx.db.select({ id: aiConversations.id }).from(aiConversations).where(eq(aiConversations.id, id))).length === 1;

  it("deletes only the caller's own, reports in send order in lowercase, handles a repeat once, and cascades like the single delete", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const bob = await seedUser(s.ctx.db);
    const note = await seedNote(s.ctx.db, { ownerId: alice.id });
    const [a, b, c] = [await s.create(alice), await s.create(alice), await s.create(alice)] as [string, string, string];
    const bobs = await s.create(bob);
    for (const id of [a, b]) {
      await addRefs(s, alice, id, [note.id]);
      await insertMessages(s, id, [{ role: "user", text: "q" }, { role: "assistant", text: "a", sourceNoteIds: [note.id] }]);
    }
    const missing = randomUUID();
    const res = await del(s, alice, [b.toUpperCase(), bobs, a, b, missing.toUpperCase()]);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      deleted: [b, a],
      skipped: [{ id: bobs, reason: "not_found" }, { id: missing, reason: "not_found" }],
    });
    expect(await exists(s, a)).toBe(false);
    expect(await exists(s, b)).toBe(false);
    expect(await exists(s, c)).toBe(true);
    expect(await exists(s, bobs)).toBe(true);
    for (const id of [a, b]) {
      expect(await s.ctx.db.select().from(aiMessages).where(eq(aiMessages.conversationId, id))).toEqual([]);
      expect(await s.ctx.db.select().from(aiConversationReferences).where(eq(aiConversationReferences.conversationId, id))).toEqual([]);
    }
    expect(await s.ctx.db.select({ id: notes.id }).from(notes).where(eq(notes.id, note.id))).toHaveLength(1);
    expect(await del(s, alice, [a])).toMatchObject({ statusCode: 200 });
    expect((await del(s, alice, [a])).json()).toEqual({ deleted: [], skipped: [{ id: a, reason: "not_found" }] });
  });

  it("skips only the conversations being answered with chat_busy and deletes the others; the answers are still stored", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const [busy, busy2, other, other2] = [await s.create(alice), await s.create(alice), await s.create(alice), await s.create(alice)] as [string, string, string, string];
    const hold = s.holdEach();
    const question = s.ask(alice, busy, "keep going");
    await until("the first held question", () => hold.started() === 1);
    const question2 = s.ask(alice, busy2, "and this one");
    await until("the second held question", () => hold.started() === 2);
    const res = await del(s, alice, [other, busy, busy2, other2]);
    expect(res.json()).toEqual({ deleted: [other, other2], skipped: [{ id: busy, reason: "chat_busy" }, { id: busy2, reason: "chat_busy" }] });
    expect(await exists(s, busy)).toBe(true);
    expect(await exists(s, busy2)).toBe(true);
    expect(await exists(s, other)).toBe(false);
    expect(await exists(s, other2)).toBe(false);
    expect((await del(s, alice, [busy])).json()).toEqual({ deleted: [], skipped: [{ id: busy, reason: "chat_busy" }] });
    expect(await exists(s, busy)).toBe(true);
    hold.finish(0);
    expect((await question).events.at(-1)!.data).toMatchObject({ status: "complete" });
    expect((await s.ctx.db.select({ n: count() }).from(aiMessages).where(eq(aiMessages.conversationId, busy)))[0]!.n).toBe(2);
    expect((await del(s, alice, [busy, busy2])).json()).toEqual({ deleted: [busy], skipped: [{ id: busy2, reason: "chat_busy" }] });
    hold.finish(1);
    expect((await question2).events.at(-1)!.data).toMatchObject({ status: "complete" });
    expect((await del(s, alice, [busy2])).json()).toEqual({ deleted: [busy2], skipped: [] });
  });

  it("is a static route: it never reads 'delete' as an id, and the single routes still resolve", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const [a, b] = [await s.create(alice), await s.create(alice)] as [string, string];
    expect((await del(s, alice, [a])).statusCode).toBe(200);
    expect((await s.call(alice, "DELETE", `/api/ai/chat/conversations/${b}`)).statusCode).toBe(204);
    expect((await s.call(alice, "DELETE", "/api/ai/chat/conversations/delete")).statusCode).toBe(404);
    expect((await s.call(alice, "GET", "/api/ai/chat/conversations/delete")).statusCode).toBe(404);
    expect((await s.call(alice, "PATCH", "/api/ai/chat/conversations/delete", { title: "x" })).statusCode).toBe(404);
  });

  it("refuses a bad body with 400, deletes nothing, and doesn't charge the write budget; 2 000 ids pass and 2 001 don't", async () => {
    const s = await chatApp({ limiters: { edit: new FixedWindowLimiter({ limit: 5, windowMs: 60_000 }) } });
    const alice = await seedUser(s.ctx.db);
    const [a, b, c] = [await s.create(alice), await s.create(alice), await s.create(alice)] as [string, string, string];
    const ids = (n: number) => Array.from({ length: n }, () => randomUUID());
    const bad: unknown[] = [undefined, {}, { ids: [] }, { ids: a }, { ids: [a, 5] }, { ids: ["not-a-uuid"] }, { ids: [a], extra: 1 }, { ids: ids(2_001) }, [a], { ids: null }];
    for (const payload of bad) {
      const res = await s.call(alice, "POST", BATCH, payload);
      expect(res.statusCode, JSON.stringify(payload)?.slice(0, 40)).toBe(400);
      expect(res.json().error.code).toBe("invalid_body");
    }
    expect((await snapshot(s)).conversations).toBe(3);
    // Two ids are one charge (3 creates + 1), then 2 000 unknown ids are one more (5).
    expect((await del(s, alice, [a, b])).json().deleted).toEqual([a, b]);
    const five = await del(s, alice, ids(2_000));
    expect(five.statusCode).toBe(200);
    expect(five.json().skipped).toHaveLength(2_000);
    const over = await del(s, alice, [c]);
    expect(over.statusCode).toBe(429);
    expect(over.json().error.code).toBe("too_many_requests");
    expect(await exists(s, c)).toBe(true);
  });

  // Holds the row, starts `remove` (which then waits on the lock), and asks in the same conversation.
  const askWhileDeleteWaits = async (s: Scene, alice: SeededUser, conv: string, remove: () => Promise<{ statusCode: number; json: () => unknown }>) => {
    const holder = await s.ctx.db.$client.connect();
    let pending: ReturnType<typeof remove> | undefined;
    try {
      await holder.query("begin");
      await holder.query("select id from ai_conversations where id = $1 for update", [conv]);
      const holderPid = (await holder.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
      pending = remove();
      // Other files run in parallel on one cluster: wait for a lock request this holder blocks. pg_stat_activity doesn't list the app's backends here.
      await until("the delete waiting on the row lock", async () => (await holder.query("select 1 from pg_locks where not granted and $1 = any(pg_blocking_pids(pid))", [holderPid])).rowCount! > 0);
      // Without the guard the question waits on the same row lock: fail here, not at the test timeout.
      const asked = await Promise.race([
        s.ask(alice, conv, "too late"),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the question waited on the row lock")), 5_000)),
      ]);
      expect(asked.res.statusCode).toBe(404);
      expect(asked.res.json().error.code).toBe("not_found");
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    return pending!;
  };

  /** At one conversation answering at a time, another conversation still takes a question. */
  const expectNothingHeld = async (s: Scene, alice: SeededUser) => {
    await s.ctx.siteLimits.update(s.admin.id, { aiChatAnsweringPerUser: 1 });
    expect((await s.ask(alice, await s.create(alice), "another")).events.at(-1)!.data).toMatchObject({ status: "complete" });
  };

  it("a question can't start in a conversation while the batch delete is waiting on its row", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const conv = await s.create(alice);
    const batch = await askWhileDeleteWaits(s, alice, conv, () => del(s, alice, [conv]));
    expect(batch.json()).toEqual({ deleted: [conv], skipped: [] });
    expect((await snapshot(s)).messages).toBe(0);
    await expectNothingHeld(s, alice);
  });

  it("the same holds for the single delete", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const conv = await s.create(alice);
    const single = await askWhileDeleteWaits(s, alice, conv, () => s.call(alice, "DELETE", `/api/ai/chat/conversations/${conv}`));
    expect(single.statusCode).toBe(204);
    expect((await snapshot(s)).messages).toBe(0);
    await expectNothingHeld(s, alice);
  });

  it("keeps working while chat is off, like the single delete", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const conv = await s.create(alice);
    await s.ctx.db.update(siteSettings).set({ aiChatEnabled: false });
    expect((await del(s, alice, [conv])).json()).toEqual({ deleted: [conv], skipped: [] });
    expect(await exists(s, conv)).toBe(false);
  });
});

describe("a conversation's references", () => {
  it("adds only notes the asker can read, without repeats, up to the limit, and filters on every read", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const bob = await seedUser(s.ctx.db);
    const group = await seedGroup(s.ctx.db, `g-${randomUUID().slice(0, 8)}`, [{ userId: alice.id, role: "member" }]);
    const mine = await seedNote(s.ctx.db, { ownerId: alice.id }, { title: "Mine" });
    const SECRET_TITLE = `Bob private ${randomUUID()}`;
    const bobsPrivate = await seedNote(s.ctx.db, { ownerId: bob.id }, { title: SECRET_TITLE });
    const sharedNote = await seedNote(s.ctx.db, { ownerId: bob.id }, { title: "Shared with Alice" });
    await seedShare(s.ctx.db, sharedNote.id, alice.id, "viewer");
    const groupNote = await seedNote(s.ctx.db, { groupId: group.id }, { title: "Group" });
    const trashed = await seedNote(s.ctx.db, { ownerId: alice.id }, { title: "Trashed" });
    await s.ctx.db.update(notes).set({ deletedAt: new Date(), deletedBy: alice.id }).where(eq(notes.id, trashed.id));
    const conv = await s.create(alice);
    const [{ updatedAt: before }] = (await s.ctx.db.select({ updatedAt: aiConversations.updatedAt }).from(aiConversations).where(eq(aiConversations.id, conv))) as [{ updatedAt: Date }];

    const hidden = await addRefs(s, alice, conv, [mine.id, bobsPrivate.id]);
    const gone = await addRefs(s, alice, conv, [randomUUID()]);
    const inTrash = await addRefs(s, alice, conv, [trashed.id]);
    expect(hidden.statusCode).toBe(404);
    expect(hidden.json().error.code).toBe("not_found");
    expect(gone.body).toBe(hidden.body);
    expect(inTrash.body).toBe(hidden.body);
    expect(await refsOf(s, alice, conv)).toEqual([]);

    // One request shares one added_at and orders by id, so add one at a time to pin the order.
    const first = await addRefs(s, alice, conv, [mine.id, mine.id]);
    expect(first.statusCode).toBe(200);
    expect((first.json() as { references: NoteReferenceDto[] }).references).toHaveLength(1);
    expect((await addRefs(s, alice, conv, [sharedNote.id])).statusCode).toBe(200);
    const added = await addRefs(s, alice, conv, [groupNote.id]);
    expect(added.statusCode).toBe(200);
    const listed = (added.json() as { references: NoteReferenceDto[] }).references;
    expect(listed.map(r => (r.accessible && r.kind === "note" ? r.noteId : null))).toEqual([mine.id, sharedNote.id, groupNote.id]);
    expect(listed[1]).toMatchObject({ kind: "note", accessible: true, title: "Shared with Alice" });
    expect(await refsOf(s, alice, conv)).toEqual(listed);
    expect((await addRefs(s, alice, conv, [mine.id])).statusCode).toBe(200);
    expect(await refsOf(s, alice, conv)).toHaveLength(3);

    const [{ updatedAt: after }] = (await s.ctx.db.select({ updatedAt: aiConversations.updatedAt }).from(aiConversations).where(eq(aiConversations.id, conv))) as [{ updatedAt: Date }];
    expect(after.getTime()).toBe(before.getTime());

    await s.ctx.db.delete(noteShares).where(and(eq(noteShares.noteId, sharedNote.id), eq(noteShares.userId, alice.id)));
    const afterUnshare = await refsOf(s, alice, conv);
    expect(afterUnshare).toHaveLength(3);
    expect(afterUnshare[1]).toEqual({ id: listed[1]!.id, kind: "note", accessible: false });
    expect(JSON.stringify(afterUnshare)).not.toContain("Shared with Alice");
    expect(JSON.stringify(afterUnshare)).not.toContain(SECRET_TITLE);

    await s.ctx.db.delete(notes).where(eq(notes.id, groupNote.id));
    expect((await refsOf(s, alice, conv)).map(r => r.id)).toEqual([listed[0]!.id, listed[1]!.id]);

    const other = await s.create(alice);
    await addRefs(s, alice, other, [mine.id]);
    const [otherRef] = await refsOf(s, alice, other);
    const wrong = await s.call(alice, "DELETE", `/api/ai/chat/conversations/${conv}/references/${otherRef!.id}`);
    expect(wrong.statusCode).toBe(404);
    expect(await refsOf(s, alice, other)).toHaveLength(1);
    expect((await s.call(alice, "DELETE", `/api/ai/chat/conversations/${conv}/references/${listed[0]!.id}`)).statusCode).toBe(204);
    expect((await refsOf(s, alice, conv)).map(r => r.id)).toEqual([listed[1]!.id]);
  });

  it("stops at aiChatReferencesPerConversation, counts a repeated id once, and keeps rows above a lowered limit", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const ids: string[] = [];
    for (let i = 0; i < 12; i += 1) ids.push((await seedNote(s.ctx.db, { ownerId: alice.id }, { title: `n${i}` })).id);
    await s.ctx.siteLimits.update(s.admin.id, { aiChatReferencesPerConversation: 10 });
    const conv = await s.create(alice);
    expect((await addRefs(s, alice, conv, ids.slice(0, 9))).statusCode).toBe(200);
    expect((await addRefs(s, alice, conv, [ids[9]!, ids[9]!, ids[0]!])).statusCode).toBe(200);
    expect(await refsOf(s, alice, conv)).toHaveLength(10);
    const over = await addRefs(s, alice, conv, [ids[10]!]);
    expect(over.statusCode).toBe(409);
    expect(over.json().error.code).toBe("chat_reference_limit");
    expect(over.json().error.message).not.toMatch(/\d/);
    expect(await refsOf(s, alice, conv)).toHaveLength(10);

    await s.ctx.siteLimits.update(s.admin.id, { aiChatReferencesPerConversation: null });
    expect((await addRefs(s, alice, conv, ids.slice(10, 12))).statusCode).toBe(200);
    await s.ctx.siteLimits.update(s.admin.id, { aiChatReferencesPerConversation: 10 });
    expect(await refsOf(s, alice, conv)).toHaveLength(12);
    expect((await addRefs(s, alice, conv, [ids[0]!])).statusCode).toBe(409);
  });

  it("a lowered message limit keeps the stored messages and refuses the next question", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const conv = await s.create(alice);
    await insertMessages(s, conv, Array.from({ length: 20 }, (_, i) => ({ role: i % 2 === 0 ? ("user" as const) : ("assistant" as const), text: `m${i}` })));
    await s.ctx.siteLimits.update(s.admin.id, { aiChatMessagesPerConversation: 20 });
    expect((await conversationOf(s, alice, conv)).messages).toHaveLength(20);
    const r = await s.ask(alice, conv, "one more");
    expect(r.res.statusCode).toBe(409);
    expect(r.res.json().error.code).toBe("conversation_full");
    const stored = await s.ctx.db.select({ seq: aiMessages.seq }).from(aiMessages).where(eq(aiMessages.conversationId, conv)).orderBy(asc(aiMessages.seq));
    expect(stored).toHaveLength(20);
  });
  it("with chat off, history can still be read and deleted, but nothing new is added", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const note = await seedNote(s.ctx.db, { ownerId: alice.id });
    const conv = await s.create(alice);
    expect((await addRefs(s, alice, conv, [note.id])).statusCode).toBe(200);
    expect((await s.call(s.admin, "PATCH", "/api/admin/ai/chat/settings", { enabled: false })).statusCode).toBe(200);
    const before = await snapshot(s);
    const created = await s.call(alice, "POST", "/api/ai/chat/conversations", {});
    expect(created.statusCode).toBe(404);
    const added = await addRefs(s, alice, conv, [note.id]);
    expect(added.statusCode).toBe(404);
    expect(added.body).toBe(created.body);
    expect(await snapshot(s)).toEqual(before);
    expect((await s.call(alice, "GET", `/api/ai/chat/conversations/${conv}`)).statusCode).toBe(200);
    expect(await refsOf(s, alice, conv)).toHaveLength(1);
    expect((await s.call(alice, "DELETE", `/api/ai/chat/conversations/${conv}`)).statusCode).toBe(204);
  });
  it("adding references waits for the conversation row lock", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const note = await seedNote(s.ctx.db, { ownerId: alice.id });
    const conv = await s.create(alice);
    const holder = await s.ctx.db.$client.connect();
    let pending: ReturnType<typeof addRefs> | undefined;
    try {
      await holder.query("begin");
      // The insert's foreign-key check takes a key-share lock, which no key update allows; only the add's own for update has to wait.
      await holder.query("select id from ai_conversations where id = $1 for no key update", [conv]);
      pending = addRefs(s, alice, conv, [note.id]);
      const early = await Promise.race([pending.then(() => "settled" as const), new Promise<"waiting">(r => setTimeout(() => r("waiting"), 300))]);
      expect(early).toBe("waiting");
      await holder.query("commit");
    } finally {
      try {
        await holder.query("rollback");
      } finally {
        holder.release();
      }
    }
    expect((await pending!).statusCode).toBe(200);
    expect((await refsOf(s, alice, conv)).map(r => (r.accessible && r.kind === "note" ? r.noteId : null))).toEqual([note.id]);
  });
});

describe("files and links", () => {
  const NOTE_NOT_FOUND = { error: { code: "not_found", message: "No note with that id." } };
  const ITEM_NOT_FOUND = { error: { code: "not_found", message: "No item with that id." } };
  const item = (itemId: string) => ({ kind: "item", itemId });
  const note = (noteId: string) => ({ kind: "note", noteId });
  const addTargets = (s: Scene, u: SeededUser, conv: string, targets: unknown[]) => s.call(u, "POST", `/api/ai/chat/conversations/${conv}/references`, { targets });
  const uploadFile = async (s: Scene, u: SeededUser): Promise<string> => {
    const res = await s.ctx.app.inject({
      method: "POST",
      url: "/api/spaces/me/items/files",
      payload: multipartFile(pngOf(20)),
      headers: { "content-type": `multipart/form-data; boundary=${QUOTA_BOUNDARY}` },
      cookies: await cookieOf(u.id),
    });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { item: { id: string } }).item.id;
  };
  const addLink = async (s: Scene, u: SeededUser, url: string, title: string): Promise<{ id: string; url: string }> => {
    const res = await s.call(u, "POST", "/api/spaces/me/items/links", { url, title });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { item: { id: string; url: string } }).item;
  };
  const blockedBy = (s: Scene, pid: number, statement: string) => async () =>
    (await s.ctx.db.$client.query("select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid)) and query ilike $2", [pid, `%${statement}%`])).rowCount! > 0;

  it("lists notes, then files, then links, each in the order added, without repeats", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const mine = await seedNote(s.ctx.db, { ownerId: alice.id }, { title: "Mine" });
    const p = await uploadFile(s, alice);
    const l = await addLink(s, alice, "https://example.com/page", "Example page");
    const conv = await s.create(alice);
    // The file is added first and the note last, so the order below comes from the kinds, not from when they were added.
    expect((await addTargets(s, alice, conv, [item(p)])).statusCode).toBe(200);
    expect((await addTargets(s, alice, conv, [item(l.id)])).statusCode).toBe(200);
    const res = await addTargets(s, alice, conv, [note(mine.id)]);
    expect(res.statusCode).toBe(200);
    const listed = (res.json() as { references: NoteReferenceDto[] }).references;
    expect(listed).toEqual([
      { id: expect.any(String), kind: "note", accessible: true, noteId: mine.id, title: "Mine", path: expect.any(String) },
      { id: expect.any(String), kind: "file", accessible: true, itemId: p, fileName: "a.png", mime: "image/png", size: 20 },
      { id: expect.any(String), kind: "link", accessible: true, itemId: l.id, url: l.url, title: "Example page" },
    ]);
    expect(await refsOf(s, alice, conv)).toEqual(listed);

    const again = await addTargets(s, alice, conv, [item(l.id), item(p.toUpperCase()), note(mine.id)]);
    expect(again.statusCode).toBe(200);
    expect((again.json() as { references: NoteReferenceDto[] }).references).toEqual(listed);

    const other = await s.create(alice);
    expect((await addTargets(s, alice, other, [item(p), item(p.toUpperCase())])).statusCode).toBe(200);
    expect((await refsOf(s, alice, other)).map(r => r.kind)).toEqual(["file"]);
  });

  it("an item outside the asker's personal library answers like a missing one, a note is checked first, and nothing of the request is added", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const bob = await seedUser(s.ctx.db);
    const group = await seedGroup(s.ctx.db, `g-${randomUUID().slice(0, 8)}`, [{ userId: alice.id, role: "member" }]);
    const mine = await seedNote(s.ctx.db, { ownerId: alice.id });
    const bobsPrivate = await seedNote(s.ctx.db, { ownerId: bob.id });
    const p = await insertLibraryFile(s.ctx.db, { ownerId: alice.id });
    const groupFile = await insertLibraryFile(s.ctx.db, { groupId: group.id }, { fileName: "group-plan.pdf" });
    const bobsFile = await insertLibraryFile(s.ctx.db, { ownerId: bob.id }, { fileName: "bob-plan.pdf" });
    const [bobsLink] = await s.ctx.db.insert(spaceItems).values({ ownerId: bob.id, kind: "link", url: "https://bob.example/", title: "Bob's link" }).returning({ id: spaceItems.id });
    const removed = await insertLibraryFile(s.ctx.db, { ownerId: alice.id });
    await s.ctx.db.delete(spaceItems).where(eq(spaceItems.id, removed));
    const conv = await s.create(alice);

    for (const id of [groupFile, bobsFile, bobsLink!.id, removed, randomUUID()]) {
      const res = await addTargets(s, alice, conv, [note(mine.id), item(p), item(id)]);
      expect(res.statusCode, id).toBe(404);
      expect(res.json(), id).toEqual(ITEM_NOT_FOUND);
    }
    const both = await addTargets(s, alice, conv, [item(bobsFile), note(bobsPrivate.id)]);
    expect(both.statusCode).toBe(404);
    expect(both.json()).toEqual(NOTE_NOT_FOUND);
    expect(await refsOf(s, alice, conv)).toEqual([]);
    expect((await snapshot(s)).references).toBe(0);
  });

  it("stops at aiChatReferencesPerConversation counting notes and items together; items already listed don't count", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const noteIds: string[] = [];
    for (let i = 0; i < 9; i += 1) noteIds.push((await seedNote(s.ctx.db, { ownerId: alice.id }, { title: `n${i}` })).id);
    const a = await insertLibraryFile(s.ctx.db, { ownerId: alice.id });
    const b = await insertLibraryFile(s.ctx.db, { ownerId: alice.id });
    const c = await insertLibraryFile(s.ctx.db, { ownerId: alice.id });
    await s.ctx.siteLimits.update(s.admin.id, { aiChatReferencesPerConversation: 10 });
    const conv = await s.create(alice);
    const over = await addTargets(s, alice, conv, [...noteIds.map(note), item(a), item(b)]);
    expect(over.statusCode).toBe(409);
    expect(over.json().error.code).toBe("chat_reference_limit");
    expect(await refsOf(s, alice, conv)).toEqual([]);
    expect((await addTargets(s, alice, conv, [...noteIds.map(note), item(a)])).statusCode).toBe(200);
    expect((await addTargets(s, alice, conv, [item(a), note(noteIds[0]!)])).statusCode).toBe(200);
    expect(await refsOf(s, alice, conv)).toHaveLength(10);
    expect((await addTargets(s, alice, conv, [item(c)])).statusCode).toBe(409);
  });

  it("an item target with no id, an extra key, an id that isn't a UUID, or an unknown kind is a 400 and adds nothing", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const p = await insertLibraryFile(s.ctx.db, { ownerId: alice.id });
    const conv = await s.create(alice);
    for (const target of [{ kind: "item" }, { kind: "item", itemId: p, x: 1 }, { kind: "item", itemId: "not-a-uuid" }, { kind: "file", itemId: p }, { kind: "item", noteId: p }]) {
      const res = await addTargets(s, alice, conv, [target]);
      expect(res.statusCode, JSON.stringify(target)).toBe(400);
      expect(res.json().error.code).toBe("invalid_body");
    }
    expect((await snapshot(s)).references).toBe(0);
  });

  it("an item deleted from the library leaves the conversation's list; removing a reference keeps the item", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const p = await uploadFile(s, alice);
    const l = await addLink(s, alice, "https://example.com/kept", "Kept");
    const conv = await s.create(alice);
    expect((await addTargets(s, alice, conv, [item(p), item(l.id)])).statusCode).toBe(200);
    expect((await s.call(alice, "DELETE", `/api/space-items/${p}`)).statusCode).toBe(204);
    const left = await refsOf(s, alice, conv);
    expect(left.map(r => (r.accessible && r.kind !== "note" ? r.itemId : null))).toEqual([l.id]);
    expect((await s.call(alice, "DELETE", `/api/ai/chat/conversations/${conv}/references/${left[0]!.id}`)).statusCode).toBe(204);
    expect(await refsOf(s, alice, conv)).toEqual([]);
    expect(await s.ctx.db.select({ id: spaceItems.id }).from(spaceItems).where(eq(spaceItems.id, l.id))).toHaveLength(1);
  });

  it("with chat off, adding an item answers like a missing route, and the list still shows files and links", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const p = await insertLibraryFile(s.ctx.db, { ownerId: alice.id });
    const [link] = await s.ctx.db.insert(spaceItems).values({ ownerId: alice.id, kind: "link", url: "https://example.com/", title: null }).returning({ id: spaceItems.id });
    const later = await insertLibraryFile(s.ctx.db, { ownerId: alice.id });
    const conv = await s.create(alice);
    expect((await addTargets(s, alice, conv, [item(p), item(link!.id)])).statusCode).toBe(200);
    expect((await s.call(s.admin, "PATCH", "/api/admin/ai/chat/settings", { enabled: false })).statusCode).toBe(200);
    const added = await addTargets(s, alice, conv, [item(later)]);
    expect(added.statusCode).toBe(404);
    expect(added.body).toBe((await s.call(alice, "POST", "/api/ai/chat/conversations", {})).body);
    expect((await refsOf(s, alice, conv)).map(r => r.kind)).toEqual(["file", "link"]);
  });

  it("a note deleted for good between the readable check and the insert answers the same 404 and adds nothing", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const mine = await seedNote(s.ctx.db, { ownerId: alice.id });
    const p = await insertLibraryFile(s.ctx.db, { ownerId: alice.id });
    const conv = await s.create(alice);
    const holder = await s.ctx.db.$client.connect();
    let pending: ReturnType<typeof addTargets> | undefined;
    try {
      await holder.query("begin");
      const { rows } = await holder.query<{ pid: number }>("select pg_backend_pid() as pid");
      // Uncommitted, so the readable check still sees the note; the insert's foreign-key check then waits on this row.
      await holder.query("delete from notes where id = $1", [mine.id]);
      pending = addTargets(s, alice, conv, [note(mine.id), item(p)]);
      await until("the insert waiting on the deleted note", blockedBy(s, rows[0]!.pid, 'insert into "ai_conversation_references"'));
      await holder.query("commit");
    } finally {
      try {
        await holder.query("rollback");
      } finally {
        holder.release();
      }
    }
    const res = await pending!;
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual(NOTE_NOT_FOUND);
    expect((await snapshot(s)).references).toBe(0);
  });

  it("an item deleted while the add is checking it answers the same 404 and adds nothing", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const mine = await seedNote(s.ctx.db, { ownerId: alice.id });
    const p = await insertLibraryFile(s.ctx.db, { ownerId: alice.id });
    const conv = await s.create(alice);
    const holder = await s.ctx.db.$client.connect();
    let pending: ReturnType<typeof addTargets> | undefined;
    try {
      await holder.query("begin");
      const { rows } = await holder.query<{ pid: number }>("select pg_backend_pid() as pid");
      await holder.query("delete from space_items where id = $1", [p]);
      pending = addTargets(s, alice, conv, [note(mine.id), item(p)]);
      await until("the add waiting on the deleted item", blockedBy(s, rows[0]!.pid, "for key share"));
      await holder.query("commit");
    } finally {
      try {
        await holder.query("rollback");
      } finally {
        holder.release();
      }
    }
    const res = await pending!;
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual(ITEM_NOT_FOUND);
    expect((await snapshot(s)).references).toBe(0);
  });
});

describe("admin chat settings", () => {
  it("admins only; retention 1 to 3650 or null; the switch is what status reports", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const url = "/api/admin/ai/chat/settings";
    expect((await s.call(alice, "GET", url)).statusCode).toBe(403);
    expect((await s.call(alice, "PATCH", url, { enabled: false })).statusCode).toBe(403);
    expect((await s.call(s.admin, "GET", url)).json()).toEqual({ enabled: true, retentionDays: 90, autoGroupWrites: true });

    for (const bad of [{ retentionDays: 0 }, { retentionDays: 3651 }, { retentionDays: 1.5 }, {}, { enabled: "yes" }, { enabled: true, extra: 1 }]) {
      const res = await s.call(s.admin, "PATCH", url, bad);
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
      expect(res.json().error.code).toBe("invalid_body");
    }
    expect((await s.call(s.admin, "PATCH", url, { retentionDays: null })).json()).toEqual({ enabled: true, retentionDays: null, autoGroupWrites: true });
    expect((await s.call(s.admin, "PATCH", url, { retentionDays: 3650 })).json()).toEqual({ enabled: true, retentionDays: 3650, autoGroupWrites: true });

    const status = async () => (await s.ctx.app.inject({ method: "GET", url: "/api/ai/chat/status", cookies: await cookieOf(alice.id) })).json() as { enabled: boolean };
    expect((await status()).enabled).toBe(true);
    expect((await s.call(s.admin, "PATCH", url, { enabled: false })).json()).toEqual({ enabled: false, retentionDays: 3650, autoGroupWrites: true });
    expect((await status()).enabled).toBe(false);
    expect((await s.call(s.admin, "PATCH", url, { enabled: true, retentionDays: 1 })).json()).toEqual({ enabled: true, retentionDays: 1, autoGroupWrites: true });
    expect((await status()).enabled).toBe(true);
    expect((await s.call(s.admin, "GET", url)).json()).toEqual({ enabled: true, retentionDays: 1, autoGroupWrites: true });
  });
});

describe("unread answers", () => {
  type Listed = { conversations: Array<{ id: string; unread: boolean }> };
  const unreadIn = async (s: Scene, u: SeededUser, query = "") =>
    Object.fromEntries(((await s.call(u, "GET", `/api/ai/chat/conversations${query}`)).json() as Listed).conversations.map(r => [r.id, r.unread]));
  const markRead = (s: Scene, u: SeededUser, conv: string, messageId: unknown) => s.call(u, "POST", `/api/ai/chat/conversations/${conv}/read`, { message_id: messageId });
  const messageIds = async (s: Scene, conv: string) =>
    (await s.ctx.db.select({ id: aiMessages.id }).from(aiMessages).where(eq(aiMessages.conversationId, conv)).orderBy(asc(aiMessages.seq))).map(r => r.id);
  const rowOf = async (s: Scene, conv: string) =>
    (await s.ctx.db.select({ unread: aiConversations.unread, updatedAt: aiConversations.updatedAt }).from(aiConversations).where(eq(aiConversations.id, conv)))[0]!;
  const createFor = async (s: Scene, u: SeededUser, noteId: string): Promise<string> => {
    const res = await s.call(u, "POST", "/api/ai/chat/conversations", { note_id: noteId });
    expect(res.statusCode).toBe(201);
    return (res.json() as { id: string }).id;
  };
  const endOf = async (p: ReturnType<Scene["ask"]>) => (await p).events.at(-1)!.data;

  it("a new conversation is read; every stored answer makes it unread: complete, stopped and error", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const note = await seedNote(s.ctx.db, { ownerId: alice.id });
    s.setModel((b, res) => {
      const q = JSON.stringify(b.messages.at(-1));
      if (q.includes("cut short")) writeSse(res, [chunk({ content: "half an " }), chunk({}, "length")]);
      else if (q.includes("fail")) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end("{}");
      } else writeSse(res, textReply("fine"));
    });
    const [complete, stopped, failed, untouched] = [await createFor(s, alice, note.id), await createFor(s, alice, note.id), await createFor(s, alice, note.id), await createFor(s, alice, note.id)];
    const none = { [complete]: false, [stopped]: false, [failed]: false, [untouched]: false };
    expect(await unreadIn(s, alice)).toEqual(none);
    expect(await unreadIn(s, alice, `?note=${note.id}`)).toEqual(none);

    expect(await endOf(s.ask(alice, complete, "all of it"))).toMatchObject({ status: "complete" });
    expect(await endOf(s.ask(alice, stopped, "cut short please"))).toMatchObject({ status: "stopped", code: "upstream_length" });
    expect(await endOf(s.ask(alice, failed, "fail now"))).toMatchObject({ status: "error", code: "upstream_error" });

    const after = { [complete]: true, [stopped]: true, [failed]: true, [untouched]: false };
    expect(await unreadIn(s, alice)).toEqual(after);
    expect(await unreadIn(s, alice, `?note=${note.id}`)).toEqual(after);
  });

  it("asking a question in a conversation marks it read", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const conv = await s.create(alice);
    expect(await endOf(s.ask(alice, conv, "first"))).toMatchObject({ status: "complete" });
    expect((await unreadIn(s, alice))[conv]).toBe(true);

    const hold = s.holdNext();
    const question = s.ask(alice, conv, "second");
    await until("the held question", hold.started);
    expect((await unreadIn(s, alice))[conv]).toBe(false);
    hold.finish();
    expect(await endOf(question)).toMatchObject({ status: "complete" });
    expect((await unreadIn(s, alice))[conv]).toBe(true);
  });

  it("read through the newest message clears it; through an older message, with an answer after it, doesn't; a message of another conversation doesn't", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const conv = await s.create(alice);
    const other = await s.create(alice);
    for (const q of ["one", "two"]) expect(await endOf(s.ask(alice, conv, q))).toMatchObject({ status: "complete" });
    // More messages than `conv`, so its newest message has a higher seq than any answer there.
    for (const q of ["one", "two", "three"]) expect(await endOf(s.ask(alice, other, q))).toMatchObject({ status: "complete" });
    const [q1, a1, q2, a2] = await messageIds(s, conv);
    const otherNewest = (await messageIds(s, other)).at(-1)!;

    for (const older of [q1, a1, q2, otherNewest, randomUUID()]) {
      const res = await markRead(s, alice, conv, older);
      expect(res.statusCode).toBe(204);
      expect(res.body).toBe("");
      expect((await rowOf(s, conv)).unread).toBe(true);
    }
    expect((await markRead(s, alice, conv, a2)).statusCode).toBe(204);
    expect(await unreadIn(s, alice)).toEqual({ [conv]: false, [other]: true });
    expect((await markRead(s, alice, other, otherNewest.toUpperCase())).statusCode).toBe(204);
    expect((await rowOf(s, other)).unread).toBe(false);
  });

  it("the read request is 404 for another person's conversation, a missing one and a malformed id, 400 for a bad body, and 204 when nothing changes", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const bob = await seedUser(s.ctx.db);
    const conv = await s.create(alice);
    expect(await endOf(s.ask(alice, conv, "hello"))).toMatchObject({ status: "complete" });
    const newest = (await messageIds(s, conv)).at(-1)!;

    const theirs = await markRead(s, bob, conv, newest);
    const missing = await markRead(s, alice, randomUUID(), newest);
    const malformed = await markRead(s, alice, "not-a-uuid", newest);
    for (const res of [theirs, missing, malformed]) {
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toEqual({ code: "not_found", message: "No conversation with that id." });
    }
    expect(theirs.body).toBe(missing.body);
    expect(malformed.body).toBe(missing.body);
    expect((await rowOf(s, conv)).unread).toBe(true);

    for (const bad of [{}, { message_id: "nope" }, { message_id: newest, extra: 1 }, { messageId: newest }, { message_id: null }]) {
      const res = await s.call(alice, "POST", `/api/ai/chat/conversations/${conv}/read`, bad);
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
      expect(res.json().error.code).toBe("invalid_body");
    }
    expect((await rowOf(s, conv)).unread).toBe(true);

    const { token } = await seedTokenForUser(s.ctx.db, alice.id, "notes:read notes:write");
    const byToken = await s.ctx.app.inject({ method: "POST", url: `/api/ai/chat/conversations/${conv}/read`, headers: { authorization: `Bearer ${token}` }, payload: { message_id: newest } });
    expect(byToken.statusCode).toBe(401);
    expect((await rowOf(s, conv)).unread).toBe(true);

    expect((await markRead(s, alice, conv.toUpperCase(), newest)).statusCode).toBe(204);
    expect((await rowOf(s, conv)).unread).toBe(false);
    expect((await markRead(s, alice, conv, newest)).statusCode).toBe(204);
    const empty = await s.create(alice);
    expect((await markRead(s, alice, empty, randomUUID())).statusCode).toBe(204);
    expect((await rowOf(s, empty)).unread).toBe(false);
  });

  it("marking read changes neither updated_at nor the list order, and isn't charged to the write budget", async () => {
    const s = await chatApp({ limiters: { edit: new FixedWindowLimiter({ limit: 3, windowMs: 60_000 }) } });
    const alice = await seedUser(s.ctx.db);
    const a = await s.create(alice);
    const b = await s.create(alice);
    for (const conv of [a, b]) expect(await endOf(s.ask(alice, conv, "hello"))).toMatchObject({ status: "complete" });
    await s.setUpdatedAt(a, new Date("2026-01-02T00:00:00Z"));
    await s.setUpdatedAt(b, new Date("2026-01-01T00:00:00Z"));
    expect((await s.call(alice, "PATCH", `/api/ai/chat/conversations/${a}`, { title: "Uses the last write" })).statusCode).toBe(200);
    expect((await s.call(alice, "PATCH", `/api/ai/chat/conversations/${a}`, { title: "Over the budget" })).statusCode).toBe(429);

    for (const conv of [b, a]) {
      const res = await markRead(s, alice, conv, (await messageIds(s, conv)).at(-1)!);
      expect(res.statusCode).toBe(204);
    }
    expect(await rowOf(s, a)).toEqual({ unread: false, updatedAt: new Date("2026-01-02T00:00:00Z") });
    expect(await rowOf(s, b)).toEqual({ unread: false, updatedAt: new Date("2026-01-01T00:00:00Z") });
    const list = (await s.call(alice, "GET", "/api/ai/chat/conversations")).json() as { conversations: Array<{ id: string; updatedAt: string }> };
    expect(list.conversations.map(r => [r.id, r.updatedAt])).toEqual([
      [a, "2026-01-02T00:00:00.000Z"],
      [b, "2026-01-01T00:00:00.000Z"],
    ]);
  });

  it("an answer that can't be saved leaves the conversation read", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const conv = await s.create(alice);
    expect(await endOf(s.ask(alice, conv, "first"))).toMatchObject({ status: "complete" });
    expect((await rowOf(s, conv)).unread).toBe(true);
    await s.ctx.db.$client.query("create function kb_test_fail_answer() returns trigger language plpgsql as $$ begin raise exception 'forced test failure'; end $$");
    await s.ctx.db.$client.query("create trigger kb_test_fail_answer before insert on ai_messages for each row when (new.role = 'assistant') execute function kb_test_fail_answer()");
    expect(await endOf(s.ask(alice, conv, "second"))).toEqual({ messageId: null, status: "error", code: "save_failed" });
    expect(await messageIds(s, conv)).toHaveLength(3);
    expect((await unreadIn(s, alice))[conv]).toBe(false);
  });

  it("opening, renaming and changing the references of a conversation leave unread as it is", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const note = await seedNote(s.ctx.db, { ownerId: alice.id });
    const conv = await s.create(alice);
    expect(await endOf(s.ask(alice, conv, "hello"))).toMatchObject({ status: "complete" });
    const touch = async () => {
      expect((await s.call(alice, "GET", `/api/ai/chat/conversations/${conv}`)).statusCode).toBe(200);
      expect((await s.call(alice, "PATCH", `/api/ai/chat/conversations/${conv}`, { title: `Renamed ${randomUUID()}` })).statusCode).toBe(200);
      expect((await addRefs(s, alice, conv, [note.id])).statusCode).toBe(200);
      const [ref] = await refsOf(s, alice, conv);
      expect((await s.call(alice, "DELETE", `/api/ai/chat/conversations/${conv}/references/${ref!.id}`)).statusCode).toBe(204);
    };
    await touch();
    expect((await rowOf(s, conv)).unread).toBe(true);
    expect((await markRead(s, alice, conv, (await messageIds(s, conv)).at(-1)!)).statusCode).toBe(204);
    await touch();
    expect((await rowOf(s, conv)).unread).toBe(false);
  });

  it("keeps working while chat is off, like reading and deleting", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const conv = await s.create(alice);
    expect(await endOf(s.ask(alice, conv, "hello"))).toMatchObject({ status: "complete" });
    await s.ctx.db.update(siteSettings).set({ aiChatEnabled: false });
    expect((await unreadIn(s, alice))[conv]).toBe(true);
    expect((await markRead(s, alice, conv, (await messageIds(s, conv)).at(-1)!)).statusCode).toBe(204);
    expect((await unreadIn(s, alice))[conv]).toBe(false);
  });

  it("reads through an older message, racing the save of the next answer, never clear that answer", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const conv = await s.create(alice);
    expect(await endOf(s.ask(alice, conv, "first"))).toMatchObject({ status: "complete" });
    const firstAnswer = (await messageIds(s, conv)).at(-1)!;
    const hold = s.holdNext();
    const question = s.ask(alice, conv, "second");
    await until("the held question", hold.started);
    const secondQuestion = (await messageIds(s, conv)).at(-1)!;
    const burst = () => Array.from({ length: 10 }, (_, i) => markRead(s, alice, conv, i % 2 === 0 ? firstAnswer : secondQuestion));
    const during = burst();
    hold.finish();
    const racing = [...during, ...burst()];
    expect(await endOf(question)).toMatchObject({ status: "complete" });
    const after = await Promise.all([...racing, ...burst()]);
    expect(after.map(r => r.statusCode)).toEqual(Array(30).fill(204));
    expect((await rowOf(s, conv)).unread).toBe(true);
  });

  it("a read that arrives while a newer answer is being saved doesn't wait for that save and doesn't clear it", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const conv = await s.create(alice);
    expect(await endOf(s.ask(alice, conv, "first"))).toMatchObject({ status: "complete" });
    const firstAnswer = (await messageIds(s, conv)).at(-1)!;
    expect((await markRead(s, alice, conv, firstAnswer)).statusCode).toBe(204);
    const saving = await s.ctx.db.$client.connect();
    let committed = false;
    try {
      await saving.query("begin");
      // An answer's save, held open before its commit.
      await saving.query("insert into ai_messages (conversation_id, seq, role, text, status) values ($1, 3, 'assistant', 'newer', 'complete')", [conv]);
      await saving.query("update ai_conversations set updated_at = now(), unread = true where id = $1", [conv]);
      let read: { statusCode: number } | undefined;
      void markRead(s, alice, conv, firstAnswer).then(r => (read = r));
      await until("the read to answer while the save is open", () => read !== undefined);
      expect(read!.statusCode).toBe(204);
      await saving.query("commit");
      committed = true;
    } finally {
      if (!committed) await saving.query("rollback");
      saving.release();
    }
    expect((await rowOf(s, conv)).unread).toBe(true);
  });

  it("a read through the newest answer racing the next question leaves the conversation read until that question is answered", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const conv = await s.create(alice);
    expect(await endOf(s.ask(alice, conv, "first"))).toMatchObject({ status: "complete" });
    const firstAnswer = (await messageIds(s, conv)).at(-1)!;
    const hold = s.holdNext();
    const [read, question] = [markRead(s, alice, conv, firstAnswer), s.ask(alice, conv, "second")];
    expect((await read).statusCode).toBe(204);
    await until("the held question", hold.started);
    expect((await rowOf(s, conv)).unread).toBe(false);
    hold.finish();
    expect(await endOf(question)).toMatchObject({ status: "complete" });
    expect((await rowOf(s, conv)).unread).toBe(true);
  });
});
