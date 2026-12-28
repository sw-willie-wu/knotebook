import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { describe, expect, it } from "vitest";
import { MAX_SPACE_LINKS, type ReferenceCopyPreviewDto } from "@knotebook/shared";
import type { Db } from "../src/db/index.js";
import { noteReferences, notes, spaceItems } from "../src/db/schema.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import { bearer, seedTokenForUser } from "./editing-helpers.js";
import { cookieOf, seedGroup, seedNote, seedRole, seedUser, setMemberRole } from "./group-helpers.js";
import { buildTestApp, freshLimiters } from "./helpers.js";
import { giveGroupQuota, seedAttachment, seedSpaceItem } from "./storage-helpers.js";

const URL_PATH = "/api/notes/reference-copy-preview";

type Space = { kind: "user" | "group"; id: string };

async function preview(app: FastifyInstance, userId: string, body: unknown): Promise<LightMyRequestResponse> {
  return app.inject({ method: "POST", url: URL_PATH, cookies: await cookieOf(userId), payload: body as Record<string, unknown> });
}

async function previewOk(app: FastifyInstance, userId: string, body: unknown): Promise<ReferenceCopyPreviewDto> {
  const res = await preview(app, userId, body);
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}

async function ref(db: Db, noteId: string, target: { itemId: string } | { noteId: string }, addedBy: string): Promise<void> {
  await db.insert(noteReferences).values({
    noteId,
    ...("itemId" in target ? { targetItemId: target.itemId } : { targetNoteId: target.noteId }),
    addedBy,
  });
}

const file = (db: Db, space: Space, size: number) => seedSpaceItem(db, space, { size });
const link = (db: Db, space: Space, url: string) => seedSpaceItem(db, space, { url });

async function scene() {
  const ctx = await buildTestApp();
  const { db } = ctx;
  const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
  const target = await seedGroup(db, "Target", [{ userId: alice.id, role: "member" }]);
  const other = await seedGroup(db, "Other", [{ userId: alice.id, role: "member" }]);
  const hidden = await seedGroup(db, "Hidden", [{ userId: bob.id, role: "member" }]);
  const mine: Space = { kind: "user", id: alice.id };
  return {
    ...ctx, alice, bob, target, other, hidden, mine,
    inTarget: { kind: "group", id: target.id } as Space,
    inOther: { kind: "group", id: other.id } as Space,
    inHidden: { kind: "group", id: hidden.id } as Space,
    move: (noteIds: string[]) => ({ noteIds, action: "move", groupId: target.id }),
  };
}

describe("POST /api/notes/reference-copy-preview", () => {
  it("applies the rule of each reference: copy, already in the target, unreadable; answers with exactly the documented keys", async () => {
    const s = await scene();
    const note = await seedNote(s.db, { ownerId: s.alice.id });
    const refs = [
      await file(s.db, s.mine, 100),
      await file(s.db, s.inTarget, 7),
      await file(s.db, s.inOther, 50),
      await file(s.db, s.inHidden, 9),
      await link(s.db, s.mine, "https://mine.example/"),
      await link(s.db, s.inOther, "https://other.example/"),
      await link(s.db, s.inHidden, "https://hidden.example/"),
    ];
    for (const itemId of refs) await ref(s.db, note.id, { itemId }, s.alice.id);

    const body = await previewOk(s.app, s.alice.id, s.move([note.id]));
    expect(body).toEqual({ files: 2, fileBytes: 150, links: 2, unreadable: 2, notes: 0, blocked: null });
    expect(Object.keys(body).sort()).toEqual(["blocked", "fileBytes", "files", "links", "notes", "unreadable"]);
  });

  it("counts a file shared by two notes once and an address once, but a hidden item once per reference", async () => {
    const s = await scene();
    const [n1, n2] = [await seedNote(s.db, { ownerId: s.alice.id }), await seedNote(s.db, { ownerId: s.alice.id })];
    const shared = await file(s.db, s.mine, 40);
    const sameAddressA = await link(s.db, s.mine, "https://same.example/");
    const sameAddressB = await link(s.db, s.inOther, "https://same.example/");
    const hiddenFile = await file(s.db, s.inHidden, 5);
    await ref(s.db, n1.id, { itemId: shared }, s.alice.id);
    await ref(s.db, n2.id, { itemId: shared }, s.alice.id);
    await ref(s.db, n1.id, { itemId: sameAddressA }, s.alice.id);
    await ref(s.db, n2.id, { itemId: sameAddressB }, s.alice.id);
    await ref(s.db, n1.id, { itemId: hiddenFile }, s.alice.id);
    await ref(s.db, n2.id, { itemId: hiddenFile }, s.alice.id);

    expect(await previewOk(s.app, s.alice.id, s.move([n1.id, n2.id]))).toMatchObject({ files: 1, fileBytes: 40, links: 1, unreadable: 2 });
  });

  it("gives the same answer for a note id the person can't read as for leaving it out", async () => {
    const s = await scene();
    const note = await seedNote(s.db, { ownerId: s.alice.id });
    await ref(s.db, note.id, { itemId: await file(s.db, s.mine, 3) }, s.alice.id);
    const bobs = await seedNote(s.db, { ownerId: s.bob.id });
    await ref(s.db, bobs.id, { itemId: await file(s.db, s.inHidden, 11) }, s.bob.id);
    const hiddenGroupNote = await seedNote(s.db, { groupId: s.hidden.id });
    await ref(s.db, hiddenGroupNote.id, { itemId: await file(s.db, s.inHidden, 12) }, s.bob.id);

    for (const action of ["move", "copy"] as const) {
      const base = { action, groupId: s.target.id };
      const alone = await preview(s.app, s.alice.id, { ...base, noteIds: [note.id] });
      const padded = await preview(s.app, s.alice.id, { ...base, noteIds: [note.id, bobs.id, hiddenGroupNote.id, randomUUID(), note.id.toUpperCase()] });
      expect(alone.statusCode).toBe(200);
      expect(padded.body, action).toBe(alone.body);
    }
  });

  it("counts referenced notes: readable ones once, unreadable ones per reference, batch members only for a copy, notes already in the target never", async () => {
    const s = await scene();
    const a = await seedNote(s.db, { ownerId: s.alice.id });
    const b = await seedNote(s.db, { ownerId: s.alice.id });
    const c = await seedNote(s.db, { ownerId: s.alice.id });
    const d = await seedNote(s.db, { ownerId: s.alice.id });
    const inTarget = await seedNote(s.db, { groupId: s.target.id });
    const bobs = await seedNote(s.db, { ownerId: s.bob.id });
    await ref(s.db, a.id, { noteId: b.id }, s.alice.id);
    await ref(s.db, a.id, { noteId: c.id }, s.alice.id);
    await ref(s.db, d.id, { noteId: c.id }, s.alice.id);
    await ref(s.db, a.id, { noteId: inTarget.id }, s.alice.id);
    await ref(s.db, a.id, { noteId: bobs.id }, s.alice.id);
    await ref(s.db, d.id, { noteId: bobs.id }, s.alice.id);

    // b is in the batch and arrives too; c is shared by two notes; bobs counts per reference.
    expect((await previewOk(s.app, s.alice.id, s.move([a.id, b.id, d.id]))).notes).toBe(1 + 2);
    expect((await previewOk(s.app, s.alice.id, { noteIds: [a.id, b.id, d.id], action: "copy", groupId: s.target.id })).notes).toBe(2 + 2);
  });

  it("counts a trashed referenced note exactly as an unreadable one, so it doesn't show up as trashed", async () => {
    const s = await scene();
    const a = await seedNote(s.db, { ownerId: s.alice.id });
    const inTarget = await seedNote(s.db, { groupId: s.target.id });
    await ref(s.db, a.id, { noteId: inTarget.id }, s.alice.id);
    const before = await previewOk(s.app, s.alice.id, s.move([a.id]));
    expect(before.notes).toBe(0);
    await s.db.update(notes).set({ deletedAt: new Date() }).where(eq(notes.id, inTarget.id));
    const bobs = await seedNote(s.db, { ownerId: s.bob.id });
    const b = await seedNote(s.db, { ownerId: s.alice.id });
    await ref(s.db, b.id, { noteId: bobs.id }, s.alice.id);
    const trashed = await previewOk(s.app, s.alice.id, s.move([a.id]));
    const hiddenOne = await previewOk(s.app, s.alice.id, s.move([b.id]));
    expect(trashed).toEqual(hiddenOne);
    expect(trashed.notes).toBe(1);
  });

  it("move counts only the caller's own personal notes; copy counts every note the person can read", async () => {
    const s = await scene();
    const groupNote = await seedNote(s.db, { groupId: s.other.id });
    await ref(s.db, groupNote.id, { itemId: await file(s.db, s.inOther, 8) }, s.alice.id);
    const mine = await seedNote(s.db, { ownerId: s.alice.id });

    expect(await previewOk(s.app, s.alice.id, s.move([groupNote.id, mine.id]))).toMatchObject({ files: 0, fileBytes: 0 });
    // Copy into the person's own library: the group item is in the note's own space, so it is readable and outside the target.
    expect(await previewOk(s.app, s.alice.id, { noteIds: [groupNote.id], action: "copy" })).toMatchObject({ files: 1, fileBytes: 8 });
  });

  it("blocked 'storage': equal to the room fits, one byte more doesn't; a move takes its attachments off the room first", async () => {
    const s = await scene();
    await giveGroupQuota(s.db, s.target.id, 1000);
    await file(s.db, s.inTarget, 100);
    const note = await seedNote(s.db, { ownerId: s.alice.id });
    const big = await file(s.db, s.mine, 900);
    await ref(s.db, note.id, { itemId: big }, s.alice.id);

    expect((await previewOk(s.app, s.alice.id, s.move([note.id]))).blocked).toBeNull();
    await s.db.update(spaceItems).set({ size: 901 }).where(eq(spaceItems.id, big));
    expect((await previewOk(s.app, s.alice.id, s.move([note.id]))).blocked).toBe("storage");
    expect((await previewOk(s.app, s.alice.id, { noteIds: [note.id], action: "copy", groupId: s.target.id })).blocked).toBe("storage");

    await s.db.update(spaceItems).set({ size: 600 }).where(eq(spaceItems.id, big));
    await seedAttachment(s.db, s.uploadsDir, note.id, s.alice.id, 300);
    // Room 900, attachments 300 leave 600: exactly fits for a move; attachments don't count for a copy.
    expect((await previewOk(s.app, s.alice.id, s.move([note.id]))).blocked).toBeNull();
    await s.db.update(spaceItems).set({ size: 601 }).where(eq(spaceItems.id, big));
    expect((await previewOk(s.app, s.alice.id, s.move([note.id]))).blocked).toBe("storage");
    expect((await previewOk(s.app, s.alice.id, { noteIds: [note.id], action: "copy", groupId: s.target.id })).blocked).toBeNull();
  });

  it("blocked stays null when the attachments alone don't fit, and when only links are coming into a full space", async () => {
    const s = await scene();
    await giveGroupQuota(s.db, s.target.id, 1000);
    await file(s.db, s.inTarget, 100);
    const note = await seedNote(s.db, { ownerId: s.alice.id });
    await ref(s.db, note.id, { itemId: await file(s.db, s.mine, 5000) }, s.alice.id);
    await seedAttachment(s.db, s.uploadsDir, note.id, s.alice.id, 901);
    expect((await previewOk(s.app, s.alice.id, s.move([note.id]))).blocked).toBeNull();

    const linkOnly = await seedNote(s.db, { ownerId: s.alice.id });
    await file(s.db, s.inTarget, 900);
    await ref(s.db, linkOnly.id, { itemId: await link(s.db, s.mine, "https://only.example/") }, s.alice.id);
    expect(await previewOk(s.app, s.alice.id, s.move([linkOnly.id]))).toMatchObject({ files: 0, links: 1, blocked: null });
  });

  it("blocked 'links': counts only addresses the target lacks against what it still holds", async () => {
    const s = await scene();
    await s.db.insert(spaceItems).values(
      Array.from({ length: MAX_SPACE_LINKS - 1 }, (_, i) => ({ groupId: s.target.id, kind: "link", url: `https://filler.example/${i}` })),
    );
    const note = await seedNote(s.db, { ownerId: s.alice.id });
    await ref(s.db, note.id, { itemId: await link(s.db, s.mine, "https://filler.example/0") }, s.alice.id);
    await ref(s.db, note.id, { itemId: await link(s.db, s.mine, "https://new.example/1") }, s.alice.id);
    expect(await previewOk(s.app, s.alice.id, s.move([note.id]))).toMatchObject({ links: 2, blocked: null });

    await ref(s.db, note.id, { itemId: await link(s.db, s.mine, "https://new.example/2") }, s.alice.id);
    expect(await previewOk(s.app, s.alice.id, s.move([note.id]))).toMatchObject({ links: 3, blocked: "links" });
  });

  it("copy into the person's own library needs no groupId; a move needs one", async () => {
    const s = await scene();
    const note = await seedNote(s.db, { groupId: s.target.id });
    await ref(s.db, note.id, { itemId: await link(s.db, s.inTarget, "https://t.example/") }, s.alice.id);
    expect(await previewOk(s.app, s.alice.id, { noteIds: [note.id], action: "copy" })).toMatchObject({ links: 1 });
    expect((await preview(s.app, s.alice.id, { noteIds: [note.id], action: "move" })).statusCode).toBe(400);
  });

  it("rejects bad bodies with 400 before looking at the group", async () => {
    const s = await scene();
    const id = randomUUID();
    const stranger = randomUUID();
    const tooMany = Array.from({ length: 5001 }, () => randomUUID());
    const good = Array.from({ length: 5000 }, () => randomUUID());
    for (const bad of [
      {}, { noteIds: [], action: "copy" }, { noteIds: [id], action: "other" }, { noteIds: ["x"], action: "copy" },
      { noteIds: tooMany, action: "copy" }, { noteIds: [id], action: "copy", extra: 1 }, { noteIds: [id], action: "copy", groupId: "x" },
      { noteIds: [id], action: "move" }, { noteIds: [id], action: "move", groupId: stranger, extra: true },
    ]) {
      const res = await preview(s.app, s.alice.id, bad);
      expect(res.statusCode, JSON.stringify(bad).slice(0, 80)).toBe(400);
      expect(res.json().error.code).toBe("invalid_body");
    }
    expect((await preview(s.app, s.alice.id, { noteIds: good, action: "copy" })).statusCode).toBe(200);
  });

  it("answers 404 group_not_found alike for a group the person isn't in and one that doesn't exist, and 403 for a member without a library role", async () => {
    const s = await scene();
    const id = randomUUID();
    const bodies = [];
    for (const groupId of [s.hidden.id, randomUUID()]) {
      const res = await preview(s.app, s.alice.id, { noteIds: [id], action: "copy", groupId });
      expect(res.statusCode).toBe(404);
      bodies.push(res.body);
    }
    expect(bodies[0]).toBe(bodies[1]);
    expect(JSON.parse(bodies[0]!).error.code).toBe("group_not_found");
    const siteAdmin = await seedUser(s.db, { isAdmin: true });
    expect((await preview(s.app, siteAdmin.id, { noteIds: [id], action: "copy", groupId: s.target.id })).statusCode).toBe(404);

    const readOnly = await seedRole(s.db, s.target.id, "read only", { canRead: true });
    await setMemberRole(s.db, s.target.id, s.alice.id, readOnly);
    const res = await preview(s.app, s.alice.id, { noteIds: [id], action: "copy", groupId: s.target.id });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("forbidden");
  });

  it("is for sessions only; 404 and 403 cost nothing against the read limiter", async () => {
    const one = () => new FixedWindowLimiter({ limit: 1, windowMs: 60_000 });
    const { app, db } = await buildTestApp({ limiters: freshLimiters({ contentRead: one() }) });
    const alice = await seedUser(db);
    const g = await seedGroup(db, "G", [{ userId: alice.id, role: "member" }]);
    const note = await seedNote(db, { ownerId: alice.id });
    const body = { noteIds: [note.id], action: "copy", groupId: g.id };

    expect((await app.inject({ method: "POST", url: URL_PATH, payload: body })).statusCode).toBe(401);
    const { token } = await seedTokenForUser(db, alice.id, "notes:read notes:write", "helper");
    expect((await app.inject({ method: "POST", url: URL_PATH, headers: bearer(token), payload: body })).statusCode).toBe(401);

    expect((await preview(app, alice.id, { ...body, groupId: randomUUID() })).statusCode).toBe(404);
    expect((await preview(app, alice.id, { noteIds: [], action: "copy" })).statusCode).toBe(400);
    expect((await preview(app, alice.id, body)).statusCode).toBe(200);
    const limited = await preview(app, alice.id, body);
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe("too_many_requests");
  });
});
