import { describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import type { CommentDto, CommentListDto, CommentUnreadCountDto } from "@knotebook/shared";
import { encodeCursor } from "../src/comments/queries.js";
import type { Db } from "../src/db/index.js";
import { noteComments, notifications } from "../src/db/schema.js";
import { seedNamedUser } from "./comment-helpers.js";
import { seedNote, seedShare } from "./group-helpers.js";
import { buildTestApp, freshDb } from "./helpers.js";
import { inject } from "./trash-helpers.js";

// The deletion flow empties `author_id` (ON DELETE SET NULL); these cases set it directly so they don't depend on that flow.
async function scene() {
  const fresh = await freshDb();
  const { app, db } = await buildTestApp({ db: fresh.db });
  const alice = await seedNamedUser(db, "alice");
  const bob = await seedNamedUser(db, "bob");
  const carol = await seedNamedUser(db, "carol");
  const dave = await seedNamedUser(db, "dave", { displayName: "Dave Doe" });
  const erin = await seedNamedUser(db, "erin", { isAdmin: true });
  const note = await seedNote(db, { ownerId: alice.id });
  await seedShare(db, note.id, bob.id, "editor");
  await seedShare(db, note.id, carol.id, "viewer");
  await seedShare(db, note.id, dave.id, "editor");
  await seedShare(db, note.id, erin.id, "viewer");
  return { app, db, pool: fresh.pool, alice, bob, carol, dave, erin, noteId: note.id };
}

/** One second apart, oldest first; the author of each is `authors[i]`, and `null` empties it afterwards. */
async function seedSpaced(db: Db, pool: Pool, noteId: string, authors: ReadonlyArray<{ id: string } | null>, fallback: { id: string }): Promise<string[]> {
  const ids: string[] = [];
  for (const [i, author] of authors.entries()) {
    const [row] = await db
      .insert(noteComments)
      .values({ noteId, authorId: (author ?? fallback).id, body: `c${i + 1}`, createdAt: new Date(Date.UTC(2030, 0, 1, 0, 0, i + 1)) })
      .returning({ id: noteComments.id });
    if (author === null) await anonymise(pool, row!.id);
    ids.push(row!.id);
  }
  return ids;
}

const anonymise = (pool: Pool, commentId: string) => pool.query(`update note_comments set author_id = null where id = $1`, [commentId]);

const list = async (app: FastifyInstance, user: { id: string }, noteId: string, query = ""): Promise<CommentListDto> => {
  const res = await inject(app, "GET", `/api/notes/${noteId}/comments${query}`, user.id);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as CommentListDto;
};

describe("a comment whose author's account was deleted", () => {
  it("is still listed and readable on its own, with no author: null id, empty handle and name, no avatar, and no trace of the old author", async () => {
    const { app, db, pool, alice, bob, carol, dave, noteId } = await scene();
    const [before, gone, after] = await seedSpaced(db, pool, noteId, [bob, dave, bob], bob);
    await anonymise(pool, gone!);

    for (const viewer of [alice, bob, carol]) {
      const res = await inject(app, "GET", `/api/notes/${noteId}/comments`, viewer.id);
      expect(res.statusCode).toBe(200);
      const { comments } = res.json() as CommentListDto;
      expect(comments.map(c => c.id)).toEqual([before, gone, after]);
      expect(comments[1]).toMatchObject({ authorId: null, authorHandle: "", authorDisplayName: "", authorAvatar: null, agentLabel: null, body: "c2", canEdit: false });
      expect(comments[0]).toMatchObject({ authorId: bob.id, authorHandle: "bob" });
      for (const trace of [dave.id, "dave", "Dave Doe"]) expect(res.body).not.toContain(trace);
    }

    const single = await inject(app, "GET", `/api/comments/${gone}`, carol.id);
    expect(single.statusCode, single.body).toBe(200);
    expect(single.json()).toMatchObject({ id: gone, authorId: null, authorHandle: "", authorDisplayName: "", authorAvatar: null, canEdit: false, canDelete: false });
    const around = await list(app, carol, noteId, `?around=${gone}&limit=1`);
    expect(around.comments.map(c => c.id)).toEqual([gone]);
  });

  it("paging with before and after walks past it without gaps or repeats", async () => {
    const { app, db, pool, alice, bob, noteId } = await scene();
    const ids = await seedSpaced(db, pool, noteId, [bob, null, null, bob, null], bob);

    const newest = await list(app, alice, noteId, "?limit=2");
    expect(newest.comments.map(c => c.body)).toEqual(["c4", "c5"]);
    const seenBackwards = [...newest.comments.map(c => c.id)];
    let cursor = newest.olderCursor;
    for (let pages = 0; cursor !== null && pages < 10; pages++) {
      const page = await list(app, alice, noteId, `?before=${cursor}&limit=2`);
      seenBackwards.unshift(...page.comments.map(c => c.id));
      cursor = page.olderCursor;
    }
    expect(seenBackwards).toEqual(ids);

    const seenForwards: string[] = [];
    cursor = encodeCursor({ ts: "2030-01-01T00:00:00.000000Z", id: "00000000-0000-0000-0000-000000000000" });
    for (let pages = 0; cursor !== null && pages < 10; pages++) {
      const page = await list(app, alice, noteId, `?after=${cursor}&limit=2`);
      seenForwards.push(...page.comments.map(c => c.id));
      cursor = page.newerCursor;
    }
    expect(seenForwards).toEqual(ids);
  });

  it("counts as unread for the people who read the note", async () => {
    const { app, db, pool, bob, carol, noteId } = await scene();
    const unread = async (u: { id: string }): Promise<number> =>
      ((await inject(app, "GET", `/api/notes/${noteId}/comments/unread-count`, u.id)).json() as CommentUnreadCountDto).count;
    // Default `created_at` (now), not the spaced future times: the read marker below must be newer than both.
    const rows = await db.insert(noteComments).values([{ noteId, authorId: bob.id, body: "one" }, { noteId, authorId: bob.id, body: "two" }]).returning({ id: noteComments.id });
    for (const r of rows) await anonymise(pool, r.id);
    expect(await unread(carol)).toBe(2);
    expect(await unread(bob)).toBe(2);
    expect((await inject(app, "POST", `/api/notes/${noteId}/comments/read`, carol.id, {})).statusCode).toBe(204);
    expect(await unread(carol)).toBe(0);
  });

  it("can be answered: the reply names no one, and no notification is written for the missing author", async () => {
    const { app, db, pool, bob, carol, noteId } = await scene();
    const [named, gone] = await seedSpaced(db, pool, noteId, [bob, null], bob);

    const toNamed = await inject(app, "POST", `/api/notes/${noteId}/comments`, carol.id, { body: "to bob", replyToId: named });
    expect(toNamed.statusCode, toNamed.body).toBe(201);
    expect((await db.select().from(notifications)).map(n => ({ userId: n.userId, kind: n.kind }))).toEqual([{ userId: bob.id, kind: "reply" }]);

    const reply = await inject(app, "POST", `/api/notes/${noteId}/comments`, carol.id, { body: "to nobody", replyToId: gone });
    expect(reply.statusCode, reply.body).toBe(201);
    expect((reply.json() as CommentDto).replyTo).toEqual({ id: gone, authorHandle: "", excerpt: "c2" });
    expect(await db.select().from(notifications)).toHaveLength(1);
    const listed = (await list(app, bob, noteId)).comments.find(c => c.body === "to nobody")!;
    expect(listed.replyTo).toEqual({ id: gone, authorHandle: "", excerpt: "c2" });
  });

  it("nobody can edit it; the note's owner and a site admin who can read may delete it, other sharees may not", async () => {
    const { app, db, pool, alice, bob, carol, erin, noteId } = await scene();
    const [first, second] = await seedSpaced(db, pool, noteId, [null, null], bob);

    for (const u of [alice, bob, carol, erin]) {
      const res = await inject(app, "PATCH", `/api/comments/${first}`, u.id, { body: "rewritten" });
      expect(res.statusCode, u.id).toBe(403);
      expect((res.json() as { error: { code: string } }).error.code).toBe("forbidden");
    }
    expect((await db.select({ body: noteComments.body }).from(noteComments)).map(r => r.body).sort()).toEqual(["c1", "c2"]);

    expect((await inject(app, "GET", `/api/comments/${first}`, alice.id)).json()).toMatchObject({ canEdit: false, canDelete: true });
    expect((await inject(app, "GET", `/api/comments/${first}`, erin.id)).json()).toMatchObject({ canEdit: false, canDelete: true });
    for (const u of [bob, carol]) expect((await inject(app, "DELETE", `/api/comments/${first}`, u.id)).statusCode, u.id).toBe(403);
    expect((await inject(app, "DELETE", `/api/comments/${first}`, alice.id)).statusCode).toBe(204);
    expect((await inject(app, "DELETE", `/api/comments/${second}`, erin.id)).statusCode).toBe(204);
    expect(await db.select().from(noteComments)).toEqual([]);
  });
});
