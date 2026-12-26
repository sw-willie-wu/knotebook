import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { count, eq, inArray } from "drizzle-orm";
import type { NoteReferenceDto } from "@knotebook/shared";
import { aiConversationReferences, aiConversations, notes } from "../src/db/schema.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import { chatApp, until } from "./ai-chat-helpers.js";
import { seedGroup, seedNote, seedShare, seedUser, type SeededUser } from "./group-helpers.js";

type Scene = Awaited<ReturnType<typeof chatApp>>;
type Listed = { conversations: Array<{ id: string; title: string | null; updatedAt: string; unread: boolean }> };

const NOTE_NOT_FOUND = { error: { code: "not_found", message: "No note with that id." } };

const listFor = (s: Scene, u: SeededUser, query = "") => s.call(u, "GET", `/api/ai/chat/conversations${query}`);
const idsFor = async (s: Scene, u: SeededUser, query = "") => ((await listFor(s, u, query)).json() as Listed).conversations.map(c => c.id);
const addRefs = (s: Scene, u: SeededUser, conv: string, noteIds: string[]) =>
  s.call(u, "POST", `/api/ai/chat/conversations/${conv}/references`, { targets: noteIds.map(noteId => ({ kind: "note", noteId })) });
const refsOf = async (s: Scene, u: SeededUser, conv: string) =>
  ((await s.call(u, "GET", `/api/ai/chat/conversations/${conv}/references`)).json() as { references: NoteReferenceDto[] }).references;
const createWith = (s: Scene, u: SeededUser, body: unknown) => s.call(u, "POST", "/api/ai/chat/conversations", body);
const conversationsOf = async (s: Scene, u: SeededUser) =>
  (await s.ctx.db.select({ n: count() }).from(aiConversations).where(eq(aiConversations.userId, u.id)))[0]!.n;
const referenceRows = async (s: Scene) => (await s.ctx.db.select({ n: count() }).from(aiConversationReferences))[0]!.n;
const trash = (s: Scene, noteId: string, by: string) => s.ctx.db.update(notes).set({ deletedAt: new Date(), deletedBy: by }).where(eq(notes.id, noteId));
const chatOff = async (s: Scene) => expect((await s.call(s.admin, "PATCH", "/api/admin/ai/chat/settings", { enabled: false })).statusCode).toBe(200);

describe("listing the conversations that reference a note", () => {
  it("lists only the asker's own conversations whose references hold the note, newest first", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const bob = await seedUser(s.ctx.db);
    const n = await seedNote(s.ctx.db, { ownerId: alice.id }, { title: "N" });
    const m = await seedNote(s.ctx.db, { ownerId: alice.id }, { title: "M" });
    await seedShare(s.ctx.db, n.id, bob.id, "viewer");
    const onlyN = await s.create(alice);
    const both = await s.create(alice);
    const neither = await s.create(alice);
    expect((await addRefs(s, alice, onlyN, [n.id])).statusCode).toBe(200);
    expect((await addRefs(s, alice, both, [m.id, n.id])).statusCode).toBe(200);
    expect((await addRefs(s, alice, neither, [m.id])).statusCode).toBe(200);
    const bobs = await s.create(bob);
    expect((await addRefs(s, bob, bobs, [n.id])).statusCode).toBe(200);
    await s.setUpdatedAt(onlyN, new Date("2026-01-01T00:00:00Z"));
    await s.setUpdatedAt(both, new Date("2026-01-03T00:00:00Z"));
    await s.setUpdatedAt(neither, new Date("2026-01-04T00:00:00Z"));
    await s.setUpdatedAt(bobs, new Date("2026-01-05T00:00:00Z"));
    await s.ctx.db.update(aiConversations).set({ unread: true }).where(eq(aiConversations.id, both));

    const res = await listFor(s, alice, `?note=${n.id}`);
    expect(res.statusCode).toBe(200);
    expect((res.json() as Listed).conversations).toEqual([
      { id: both, title: null, updatedAt: "2026-01-03T00:00:00.000Z", unread: true },
      { id: onlyN, title: null, updatedAt: "2026-01-01T00:00:00.000Z", unread: false },
    ]);
    expect(await idsFor(s, alice, `?note=${n.id.toUpperCase()}`)).toEqual([both, onlyN]);
    expect(await idsFor(s, alice, `?note=${m.id}`)).toEqual([neither, both]);
    expect(await idsFor(s, bob, `?note=${n.id}`)).toEqual([bobs]);
    expect(await idsFor(s, alice)).toEqual([neither, both, onlyN]);
  });

  it("a missing, malformed, unreadable or trashed note answers the same 404; once shared, the list answers", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const bob = await seedUser(s.ctx.db);
    const bobsPrivate = await seedNote(s.ctx.db, { ownerId: bob.id }, { title: "Bob private" });
    const trashed = await seedNote(s.ctx.db, { ownerId: alice.id }, { title: "Trashed" });
    const conv = await s.create(alice);
    expect((await addRefs(s, alice, conv, [trashed.id])).statusCode).toBe(200);
    await trash(s, trashed.id, alice.id);

    const answers = [];
    for (const note of [randomUUID(), "not-a-uuid", bobsPrivate.id, trashed.id]) answers.push(await listFor(s, alice, `?note=${note}`));
    for (const res of answers) {
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual(NOTE_NOT_FOUND);
      expect(res.body).toBe(answers[0]!.body);
    }
    expect(answers[2]!.body).not.toContain("Bob private");

    await seedShare(s.ctx.db, bobsPrivate.id, alice.id, "viewer");
    const shared = await listFor(s, alice, `?note=${bobsPrivate.id}`);
    expect(shared.statusCode).toBe(200);
    expect((shared.json() as Listed).conversations).toEqual([]);
  });

  it("a group note answers for a member and is the same 404 for a non-member", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const bob = await seedUser(s.ctx.db);
    const group = await seedGroup(s.ctx.db, `g-${randomUUID().slice(0, 8)}`, [{ userId: alice.id, role: "member" }]);
    const groupNote = await seedNote(s.ctx.db, { groupId: group.id });
    const created = await createWith(s, alice, { note_id: groupNote.id });
    expect(created.statusCode).toBe(201);
    expect(await idsFor(s, alice, `?note=${groupNote.id}`)).toEqual([(created.json() as { id: string }).id]);
    const outsider = await listFor(s, bob, `?note=${groupNote.id}`);
    expect(outsider.statusCode).toBe(404);
    expect(outsider.json()).toEqual(NOTE_NOT_FOUND);
  });

  it("refuses any query parameter but note; without one it lists everything as before", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const n = await seedNote(s.ctx.db, { ownerId: alice.id });
    const a = await s.create(alice);
    const b = await s.create(alice);
    expect((await addRefs(s, alice, a, [n.id])).statusCode).toBe(200);
    for (const query of [`?note=${n.id}&x=1`, "?x=1", `?note=${n.id}&note=${n.id}`]) {
      const res = await listFor(s, alice, query);
      expect(res.statusCode, query).toBe(400);
      expect(res.json(), query).toEqual({ error: { code: "invalid_body", message: "Invalid query parameters." } });
    }
    expect((await idsFor(s, alice)).sort()).toEqual([a, b].sort());
  });

  it("still answers while chat is off", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const n = await seedNote(s.ctx.db, { ownerId: alice.id });
    const conv = await s.create(alice);
    expect((await addRefs(s, alice, conv, [n.id])).statusCode).toBe(200);
    await chatOff(s);
    expect(await idsFor(s, alice, `?note=${n.id}`)).toEqual([conv]);
    expect((await listFor(s, alice, `?note=${randomUUID()}`)).statusCode).toBe(404);
  });

  it("stops at aiChatConversationsPerUser, keeping the newest", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const n = await seedNote(s.ctx.db, { ownerId: alice.id });
    await s.ctx.siteLimits.update(s.admin.id, { aiChatConversationsPerUser: 20 });
    const ids: string[] = [];
    for (let i = 0; i < 11; i += 1) {
      const conv = await s.create(alice);
      expect((await addRefs(s, alice, conv, [n.id])).statusCode).toBe(200);
      await s.setUpdatedAt(conv, new Date(Date.UTC(2026, 0, 1 + i)));
      ids.push(conv);
    }
    await s.create(alice);
    await s.ctx.siteLimits.update(s.admin.id, { aiChatConversationsPerUser: 10 });
    expect(await idsFor(s, alice, `?note=${n.id}`)).toEqual(ids.slice(1).reverse());
  });
});

describe("creating a conversation from a note", () => {
  it("adds the note as the only reference; without note_id there are none", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const bob = await seedUser(s.ctx.db);
    const shared = await seedNote(s.ctx.db, { ownerId: bob.id }, { title: "Shared with Alice" });
    await seedShare(s.ctx.db, shared.id, alice.id, "viewer");
    const res = await createWith(s, alice, { note_id: shared.id.toUpperCase() });
    expect(res.statusCode).toBe(201);
    const { id } = res.json() as { id: string };
    expect(Object.keys(res.json() as object)).toEqual(["id"]);
    const refs = await refsOf(s, alice, id);
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({ kind: "note", accessible: true, noteId: shared.id, title: "Shared with Alice" });
    expect(await idsFor(s, alice, `?note=${shared.id}`)).toEqual([id]);

    const plain = await createWith(s, alice, {});
    expect(plain.statusCode).toBe(201);
    expect(await refsOf(s, alice, (plain.json() as { id: string }).id)).toEqual([]);
    const noBody = await s.call(alice, "POST", "/api/ai/chat/conversations");
    expect(noBody.statusCode).toBe(201);
    expect(await refsOf(s, alice, (noBody.json() as { id: string }).id)).toEqual([]);
  });

  it("a note the asker can't read answers 404 and creates nothing", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const bob = await seedUser(s.ctx.db);
    const bobsPrivate = await seedNote(s.ctx.db, { ownerId: bob.id }, { title: "Bob private" });
    const trashed = await seedNote(s.ctx.db, { ownerId: alice.id });
    await trash(s, trashed.id, alice.id);
    const answers = [];
    for (const noteId of [bobsPrivate.id, trashed.id, randomUUID()]) answers.push(await createWith(s, alice, { note_id: noteId }));
    for (const res of answers) {
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual(NOTE_NOT_FOUND);
      expect(res.body).toBe(answers[0]!.body);
    }
    expect(await conversationsOf(s, alice)).toBe(0);
    expect(await referenceRows(s)).toBe(0);
  });

  it("the 404 for an unreadable note comes after the edit limit and counts against it", async () => {
    const s = await chatApp({ limiters: { edit: new FixedWindowLimiter({ limit: 2, windowMs: 60_000 }) } });
    const alice = await seedUser(s.ctx.db);
    const bob = await seedUser(s.ctx.db);
    const bobsPrivate = await seedNote(s.ctx.db, { ownerId: bob.id });
    const mine = await seedNote(s.ctx.db, { ownerId: alice.id });
    expect((await createWith(s, alice, { note_id: bobsPrivate.id })).statusCode).toBe(404);
    expect((await createWith(s, alice, { note_id: mine.id })).statusCode).toBe(201);
    const third = await createWith(s, alice, { note_id: mine.id });
    expect(third.statusCode).toBe(429);
    expect(third.json().error.code).toBe("too_many_requests");
    const limited = await createWith(s, alice, { note_id: bobsPrivate.id });
    expect(limited.statusCode).toBe(429);
    expect(await conversationsOf(s, alice)).toBe(1);
  });

  it("a malformed note_id or an extra key is a 400 that neither counts against the limit nor creates anything", async () => {
    const s = await chatApp({ limiters: { edit: new FixedWindowLimiter({ limit: 1, windowMs: 60_000 }) } });
    const alice = await seedUser(s.ctx.db);
    const mine = await seedNote(s.ctx.db, { ownerId: alice.id });
    for (const body of [{ note_id: "not-a-uuid" }, { note_id: mine.id, x: 1 }, { note_id: null }, { note_id: 1 }]) {
      const res = await createWith(s, alice, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json().error.code).toBe("invalid_body");
    }
    expect(await conversationsOf(s, alice)).toBe(0);
    expect((await createWith(s, alice, { note_id: mine.id })).statusCode).toBe(201);
  });

  it("an unreadable note answers 404 before the conversation limit's 409; a readable one gets the 409 and adds nothing", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const bob = await seedUser(s.ctx.db);
    const bobsPrivate = await seedNote(s.ctx.db, { ownerId: bob.id });
    const mine = await seedNote(s.ctx.db, { ownerId: alice.id });
    await s.ctx.siteLimits.update(s.admin.id, { aiChatConversationsPerUser: 10 });
    for (let i = 0; i < 10; i += 1) await s.create(alice);
    const before = await referenceRows(s);

    const hidden = await createWith(s, alice, { note_id: bobsPrivate.id });
    expect(hidden.statusCode).toBe(404);
    expect(hidden.json()).toEqual(NOTE_NOT_FOUND);
    const full = await createWith(s, alice, { note_id: mine.id });
    expect(full.statusCode).toBe(409);
    expect(full.json().error.code).toBe("conversation_limit");
    expect(await conversationsOf(s, alice)).toBe(10);
    expect(await referenceRows(s)).toBe(before);
  });

  it("with chat off, a create with note_id is refused like a missing route and doesn't count against the limit", async () => {
    const s = await chatApp({ limiters: { edit: new FixedWindowLimiter({ limit: 1, windowMs: 60_000 }) } });
    const alice = await seedUser(s.ctx.db);
    const mine = await seedNote(s.ctx.db, { ownerId: alice.id });
    await chatOff(s);
    const noRoute = await s.call(alice, "GET", "/api/no-such-endpoint");
    for (const body of [{ note_id: mine.id }, { note_id: randomUUID() }, {}]) {
      const res = await createWith(s, alice, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(404);
      expect(res.body).toBe(noRoute.body);
    }
    expect(await conversationsOf(s, alice)).toBe(0);
    expect(await referenceRows(s)).toBe(0);
    expect((await s.call(s.admin, "PATCH", "/api/admin/ai/chat/settings", { enabled: true })).statusCode).toBe(200);
    expect((await createWith(s, alice, { note_id: mine.id })).statusCode).toBe(201);
  });

  it("a note deleted for good between the readable check and the reference insert answers the same 404 and creates nothing", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const mine = await seedNote(s.ctx.db, { ownerId: alice.id });
    const holder = await s.ctx.db.$client.connect();
    let pending: ReturnType<typeof createWith> | undefined;
    try {
      await holder.query("begin");
      const { rows } = await holder.query<{ pid: number }>("select pg_backend_pid() as pid");
      // Uncommitted, so the readable check still sees the note; the reference insert's foreign-key check then waits on this row.
      await holder.query("delete from notes where id = $1", [mine.id]);
      pending = createWith(s, alice, { note_id: mine.id });
      const blocked = async () =>
        (await s.ctx.db.$client.query("select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))", [rows[0]!.pid])).rowCount! > 0;
      await until("the reference insert waiting on the deleted note", blocked);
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
    expect(await conversationsOf(s, alice)).toBe(0);
    expect(await referenceRows(s)).toBe(0);
  });

  it("fifteen creates with the same note at once give exactly the limit, each with one reference", async () => {
    // A long lock timeout so that a slow machine queues the creates instead of answering server_busy.
    const s = await chatApp({ storageLockTimeoutMs: 60_000 });
    const carol = await seedUser(s.ctx.db);
    const n = await seedNote(s.ctx.db, { ownerId: carol.id });
    await s.ctx.siteLimits.update(s.admin.id, { aiChatConversationsPerUser: 10 });
    const results = await Promise.all(Array.from({ length: 15 }, () => createWith(s, carol, { note_id: n.id })));
    const created = results.filter(r => r.statusCode === 201).map(r => (r.json() as { id: string }).id);
    expect(created).toHaveLength(10);
    expect(results.filter(r => r.statusCode === 409).map(r => r.json().error.code)).toEqual(Array(5).fill("conversation_limit"));
    expect(await conversationsOf(s, carol)).toBe(10);
    const rows = await s.ctx.db
      .select({ conversationId: aiConversationReferences.conversationId, noteId: aiConversationReferences.targetNoteId })
      .from(aiConversationReferences)
      .where(inArray(aiConversationReferences.conversationId, created));
    expect(rows.map(r => r.conversationId).sort()).toEqual([...created].sort());
    expect(rows.every(r => r.noteId === n.id)).toBe(true);
  });
});
