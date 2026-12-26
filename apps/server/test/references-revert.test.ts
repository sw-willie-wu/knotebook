import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { MAX_NOTE_REFERENCES, normalizeLinkUrl, type NoteEditDto } from "@knotebook/shared";
import type { Db } from "../src/db/index.js";
import { noteAiEdits, noteReferenceEvents, noteReferences, notes, spaceItems } from "../src/db/schema.js";
import { addLinkReference, addReferences, removeReference, type ReferenceServiceDeps } from "../src/references/service.js";
import type { ReferenceActor } from "../src/references/tx/write.js";
import { bearer, seedTokenForUser } from "./editing-helpers.js";
import { cookieOf, seedGroup, seedNote, seedShare, seedUser, waitForBlockedOrSettled } from "./group-helpers.js";
import { buildCollabTestApp, freshDb, type CollabTestCtx } from "./helpers.js";
import { fileBody, issueDirect, MULTIPART, PNG_BYTES } from "./transfer-helpers.js";

const NO_RIGHT = {
  code: "cannot_restore",
  message: "You can't add the target this change removed back: a note has to be one you can read and not in the trash, and a file or link needs membership in the space's library.",
};
const UNAVAILABLE = { code: "cannot_restore", message: "The target this change removed no longer exists or isn't in this note's space anymore, so it can't be added back." };
const REFERENCE_GONE = { code: "reference_gone", message: "The reference this change added has already been removed, so there is nothing to revert." };

const depsOf = (db: Db): ReferenceServiceDeps => ({ db, storageLockTimeoutMs: 5000 });
const webActor = (userId: string): ReferenceActor => ({ userId, tokenId: null, agentLabel: null, source: "web" });

async function agentOf(db: Db, userId: string): Promise<{ actor: ReferenceActor; token: string }> {
  const { token, tokenId } = await seedTokenForUser(db, userId, "notes:read notes:write", "helper");
  return { actor: { userId, tokenId, agentLabel: "helper", source: "mcp" }, token };
}

async function seedFile(db: Db, space: { ownerId: string } | { groupId: string }, fileName = "secret-plan.pdf"): Promise<string> {
  const [r] = await db.insert(spaceItems).values({ ...space, kind: "file", fileName, mime: "application/pdf", size: 10 }).returning({ id: spaceItems.id });
  return r!.id;
}

function url(raw: string): string {
  const r = normalizeLinkUrl(raw);
  if (!r.ok) throw new Error(`bad test url ${raw}`);
  return r.url;
}

const refsOf = (db: Db, noteId: string) => db.select().from(noteReferences).where(eq(noteReferences.noteId, noteId));
const eventsOf = (db: Db, noteId: string) => db.select().from(noteReferenceEvents).where(eq(noteReferenceEvents.noteId, noteId));

async function lastEvent(db: Db, noteId: string, action: string): Promise<typeof noteReferenceEvents.$inferSelect> {
  const rows = (await eventsOf(db, noteId)).filter(e => e.action === action);
  rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return rows[0]!;
}

type Who = { userId: string } | { token: string };

async function auth(who: Who) {
  return "token" in who ? { headers: bearer(who.token) } : { cookies: await cookieOf(who.userId) };
}

async function revert(ctx: CollabTestCtx, who: Who, noteId: string, editId: string) {
  return ctx.app.inject({ method: "POST", url: `/api/notes/${noteId}/edits/${editId}/revert`, ...(await auth(who)) });
}

async function listEdits(ctx: CollabTestCtx, who: Who, noteId: string): Promise<{ status: number; edits: NoteEditDto[]; raw: string }> {
  const res = await ctx.app.inject({ method: "GET", url: `/api/notes/${noteId}/edits`, ...(await auth(who)) });
  return { status: res.statusCode, edits: res.statusCode === 200 ? (res.json() as { edits: NoteEditDto[] }).edits : [], raw: res.body };
}

describe("reverting agent reference changes", () => {
  it("agent add then revert removes exactly that row; a human re-add later is untouched", async () => {
    const ctx = await buildCollabTestApp();
    const alice = await seedUser(ctx.db);
    const host = await seedNote(ctx.db, { ownerId: alice.id });
    const [target, kept] = await Promise.all([seedNote(ctx.db, { ownerId: alice.id }), seedNote(ctx.db, { ownerId: alice.id })]);
    const { actor } = await agentOf(ctx.db, alice.id);

    const added = await addReferences(depsOf(ctx.db), { noteId: host.id, actor, targets: [{ kind: "note", noteId: target.id }] });
    expect(added.ok).toBe(true);
    await addReferences(depsOf(ctx.db), { noteId: host.id, actor: webActor(alice.id), targets: [{ kind: "note", noteId: kept.id }] });
    const original = (await eventsOf(ctx.db, host.id)).find(e => e.source === "mcp")!;

    const res = await revert(ctx, { userId: alice.id }, host.id, original.id);
    expect(res.statusCode).toBe(201);
    const { editId } = res.json() as { editId: string };
    expect(Object.keys(res.json())).toEqual(["editId"]);
    expect((await refsOf(ctx.db, host.id)).map(r => r.targetNoteId)).toEqual([kept.id]);

    const events = await eventsOf(ctx.db, host.id);
    expect(events.find(e => e.id === original.id)!.revertedAt).not.toBeNull();
    expect(events.find(e => e.id === editId)).toMatchObject({ action: "revert", revertOf: original.id, source: "web", tokenId: null, agentLabel: null, referenceId: null, targetKind: "note", targetId: target.id });

    await addReferences(depsOf(ctx.db), { noteId: host.id, actor: webActor(alice.id), targets: [{ kind: "note", noteId: target.id }] });
    const again = await revert(ctx, { userId: alice.id }, host.id, original.id);
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe("already_reverted");
    expect((await refsOf(ctx.db, host.id)).map(r => r.targetNoteId).sort()).toEqual([kept.id, target.id].sort());
  });

  it("revert after the row was removed is reference_gone", async () => {
    const ctx = await buildCollabTestApp();
    const alice = await seedUser(ctx.db);
    const host = await seedNote(ctx.db, { ownerId: alice.id });
    const { actor } = await agentOf(ctx.db, alice.id);

    const link = await addLinkReference(depsOf(ctx.db), { noteId: host.id, url: url("https://docs.example/a"), title: null, actor });
    expect(link.ok).toBe(true);
    if (!link.ok) return;
    const event = await lastEvent(ctx.db, host.id, "add_link");
    expect((await removeReference(depsOf(ctx.db), { noteId: host.id, referenceId: link.value.referenceId, actor: webActor(alice.id) })).ok).toBe(true);

    const listed = (await listEdits(ctx, { userId: alice.id }, host.id)).edits.find(e => e.id === event.id)!;
    expect(listed).toMatchObject({ op: "add_link_reference", revertable: false });
    const res = await revert(ctx, { userId: alice.id }, host.id, event.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual(REFERENCE_GONE);
    expect((await eventsOf(ctx.db, host.id)).find(e => e.id === event.id)!.revertedAt).toBeNull();
    // The link stays in the library.
    expect(await ctx.db.select({ id: spaceItems.id }).from(spaceItems).where(eq(spaceItems.id, link.value.itemId))).toHaveLength(1);

    // An upload through a transfer token reverts by dropping only the reference; the file stays.
    const file = await seedFile(ctx.db, { ownerId: alice.id });
    const [ref] = await ctx.db.insert(noteReferences).values({ noteId: host.id, targetItemId: file, addedBy: alice.id }).returning({ id: noteReferences.id });
    const [upload] = await ctx.db
      .insert(noteReferenceEvents)
      .values({ noteId: host.id, userId: alice.id, tokenId: actor.tokenId, agentLabel: "helper", action: "upload", source: "transfer", referenceId: ref!.id, targetKind: "file", targetId: file })
      .returning({ id: noteReferenceEvents.id });
    const listedUpload = (await listEdits(ctx, { userId: alice.id }, host.id)).edits.find(e => e.id === upload!.id)!;
    expect(listedUpload).toMatchObject({ op: "space_file_upload", revertable: true, heading: "", sectionId: null, target: { kind: "file", state: "visible", id: file, label: "secret-plan.pdf" } });
    expect((await revert(ctx, { userId: alice.id }, host.id, upload!.id)).statusCode).toBe(201);
    expect(await refsOf(ctx.db, host.id)).toEqual([]);
    expect(await ctx.db.select({ id: spaceItems.id }).from(spaceItems).where(eq(spaceItems.id, file))).toHaveLength(1);
  });

  it("revert remove re-adds; afterwards a human removes again and the original stays reverted", async () => {
    const ctx = await buildCollabTestApp();
    const alice = await seedUser(ctx.db);
    const host = await seedNote(ctx.db, { ownerId: alice.id });
    const file = await seedFile(ctx.db, { ownerId: alice.id });
    const { actor } = await agentOf(ctx.db, alice.id);
    const added = await addReferences(depsOf(ctx.db), { noteId: host.id, actor: webActor(alice.id), targets: [{ kind: "item", itemId: file }] });
    if (!added.ok) throw new Error("seed failed");
    expect((await removeReference(depsOf(ctx.db), { noteId: host.id, referenceId: added.value.added[0]!.referenceId, actor })).ok).toBe(true);
    const removal = await lastEvent(ctx.db, host.id, "remove");

    const listed = (await listEdits(ctx, { userId: alice.id }, host.id)).edits;
    expect(listed.map(e => e.id)).toEqual([removal.id]);
    expect(listed[0]).toMatchObject({ op: "remove_note_reference", revertable: true, target: { kind: "file", state: "visible", id: file } });

    const res = await revert(ctx, { userId: alice.id }, host.id, removal.id);
    expect(res.statusCode).toBe(201);
    const refs = await refsOf(ctx.db, host.id);
    expect(refs.map(r => r.targetItemId)).toEqual([file]);
    expect(refs[0]!.addedBy).toBe(alice.id);

    expect((await removeReference(depsOf(ctx.db), { noteId: host.id, referenceId: refs[0]!.id, actor: webActor(alice.id) })).ok).toBe(true);
    const again = await revert(ctx, { userId: alice.id }, host.id, removal.id);
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe("already_reverted");
    expect(await refsOf(ctx.db, host.id)).toEqual([]);
    const after = (await listEdits(ctx, { userId: alice.id }, host.id)).edits.find(e => e.id === removal.id)!;
    expect(after.revertedAt).not.toBeNull();
    expect(after.revertable).toBe(false);
  });

  it("revert remove of a file: library member can, share editor can't (revertable false for them)", async () => {
    const ctx = await buildCollabTestApp();
    const [alice, bob] = await Promise.all([seedUser(ctx.db), seedUser(ctx.db)]);
    const host = await seedNote(ctx.db, { ownerId: alice.id });
    await seedShare(ctx.db, host.id, bob.id, "editor");
    const file = await seedFile(ctx.db, { ownerId: alice.id });
    const { actor } = await agentOf(ctx.db, alice.id);
    const added = await addReferences(depsOf(ctx.db), { noteId: host.id, actor: webActor(alice.id), targets: [{ kind: "item", itemId: file }] });
    if (!added.ok) throw new Error("seed failed");
    await removeReference(depsOf(ctx.db), { noteId: host.id, referenceId: added.value.added[0]!.referenceId, actor });
    const removal = await lastEvent(ctx.db, host.id, "remove");

    const forBob = await listEdits(ctx, { userId: bob.id }, host.id);
    expect(forBob.edits.find(e => e.id === removal.id)).toMatchObject({ revertable: false, target: { kind: "file", state: "inaccessible" } });
    expect(forBob.raw).not.toContain(file);
    expect(forBob.raw).not.toContain("secret-plan.pdf");
    const refused = await revert(ctx, { userId: bob.id }, host.id, removal.id);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe("cannot_restore");
    expect(refused.body).not.toContain("secret-plan.pdf");
    expect(await refsOf(ctx.db, host.id)).toEqual([]);

    expect((await listEdits(ctx, { userId: alice.id }, host.id)).edits.find(e => e.id === removal.id)!.revertable).toBe(true);
    expect((await revert(ctx, { userId: alice.id }, host.id, removal.id)).statusCode).toBe(201);
    expect((await refsOf(ctx.db, host.id)).map(r => r.targetItemId)).toEqual([file]);
  });

  it("revert remove is cannot_restore when the note already references the target again or is full", async () => {
    const ctx = await buildCollabTestApp();
    const alice = await seedUser(ctx.db);
    const host = await seedNote(ctx.db, { ownerId: alice.id });
    const target = await seedNote(ctx.db, { ownerId: alice.id });
    const { actor } = await agentOf(ctx.db, alice.id);
    const added = await addReferences(depsOf(ctx.db), { noteId: host.id, actor: webActor(alice.id), targets: [{ kind: "note", noteId: target.id }] });
    if (!added.ok) throw new Error("seed failed");
    await removeReference(depsOf(ctx.db), { noteId: host.id, referenceId: added.value.added[0]!.referenceId, actor });
    const removal = await lastEvent(ctx.db, host.id, "remove");

    await addReferences(depsOf(ctx.db), { noteId: host.id, actor: webActor(alice.id), targets: [{ kind: "note", noteId: target.id }] });
    expect((await listEdits(ctx, { userId: alice.id }, host.id)).edits.find(e => e.id === removal.id)!.revertable).toBe(false);
    const already = await revert(ctx, { userId: alice.id }, host.id, removal.id);
    expect(already.statusCode).toBe(409);
    expect(already.json().error).toEqual({ code: "cannot_restore", message: "This note already references the target this change removed, so there is nothing to add back." });

    await ctx.db.delete(noteReferences).where(eq(noteReferences.noteId, host.id));
    const links = await ctx.db
      .insert(spaceItems)
      .values(Array.from({ length: MAX_NOTE_REFERENCES }, (_, i) => ({ ownerId: alice.id, kind: "link", url: `https://filler.example/${randomUUID()}/${i}` })))
      .returning({ id: spaceItems.id });
    await ctx.db.insert(noteReferences).values(links.map(l => ({ noteId: host.id, targetItemId: l.id, addedBy: alice.id })));
    expect((await listEdits(ctx, { userId: alice.id }, host.id)).edits.find(e => e.id === removal.id)!.revertable).toBe(false);
    const full = await revert(ctx, { userId: alice.id }, host.id, removal.id);
    expect(full.statusCode).toBe(409);
    expect(full.json().error).toEqual({ code: "cannot_restore", message: "This note already has 200 references, so the target this change removed can't be added back. Remove one first." });

    await ctx.db.delete(noteReferences).where(eq(noteReferences.noteId, host.id));
    await ctx.db.update(notes).set({ deletedAt: new Date() }).where(eq(notes.id, target.id));
    expect((await listEdits(ctx, { userId: alice.id }, host.id)).edits.find(e => e.id === removal.id)!.revertable).toBe(false);
    const trashed = await revert(ctx, { userId: alice.id }, host.id, removal.id);
    expect(trashed.statusCode).toBe(409);
    expect(trashed.json().error).toEqual(NO_RIGHT);

    await ctx.db.delete(notes).where(eq(notes.id, target.id));
    expect((await listEdits(ctx, { userId: alice.id }, host.id)).edits.find(e => e.id === removal.id)!.revertable).toBe(false);
    const gone = await revert(ctx, { userId: alice.id }, host.id, removal.id);
    expect(gone.statusCode).toBe(409);
    expect(gone.json().error).toEqual(UNAVAILABLE);
    expect((await eventsOf(ctx.db, host.id)).find(e => e.id === removal.id)!.revertedAt).toBeNull();
  });

  it("someone who can't read the removed note is told only that, not that it is in the trash", async () => {
    const ctx = await buildCollabTestApp();
    const [alice, bob] = await Promise.all([seedUser(ctx.db), seedUser(ctx.db)]);
    const host = await seedNote(ctx.db, { ownerId: alice.id });
    await seedShare(ctx.db, host.id, bob.id, "editor");
    const hidden = await seedNote(ctx.db, { ownerId: alice.id });
    const { actor } = await agentOf(ctx.db, alice.id);
    const added = await addReferences(depsOf(ctx.db), { noteId: host.id, actor: webActor(alice.id), targets: [{ kind: "note", noteId: hidden.id }] });
    if (!added.ok) throw new Error("seed failed");
    await removeReference(depsOf(ctx.db), { noteId: host.id, referenceId: added.value.added[0]!.referenceId, actor });
    const removal = await lastEvent(ctx.db, host.id, "remove");

    await ctx.db.update(notes).set({ deletedAt: new Date() }).where(eq(notes.id, hidden.id));
    expect((await listEdits(ctx, { userId: bob.id }, host.id)).edits.find(e => e.id === removal.id)).toMatchObject({ revertable: false, target: { kind: "note", state: "inaccessible" } });
    const res = await revert(ctx, { userId: bob.id }, host.id, removal.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual(NO_RIGHT);
  });

  it("revert remove is unavailable once the target is in another space, even for someone who could still add it there", async () => {
    const ctx = await buildCollabTestApp();
    const alice = await seedUser(ctx.db);
    const host = await seedNote(ctx.db, { ownerId: alice.id });
    const target = await seedNote(ctx.db, { ownerId: alice.id }, { title: "Moved away" });
    const file = await seedFile(ctx.db, { ownerId: alice.id });
    const group = await seedGroup(ctx.db, `g-${randomUUID().slice(0, 8)}`, [{ userId: alice.id, role: "admin" }]);
    const { actor } = await agentOf(ctx.db, alice.id);
    const added = await addReferences(depsOf(ctx.db), {
      noteId: host.id, actor: webActor(alice.id), targets: [{ kind: "note", noteId: target.id }, { kind: "item", itemId: file }],
    });
    if (!added.ok) throw new Error("seed failed");
    for (const r of added.value.added) expect((await removeReference(depsOf(ctx.db), { noteId: host.id, referenceId: r.referenceId, actor })).ok).toBe(true);
    const removals = (await eventsOf(ctx.db, host.id)).filter(e => e.action === "remove");
    const noteRemoval = removals.find(e => e.targetId === target.id)!;
    const fileRemoval = removals.find(e => e.targetId === file)!;
    const move = async (noteId: string) =>
      expect((await ctx.app.inject({ method: "POST", url: `/api/notes/${noteId}/move`, cookies: await cookieOf(alice.id), payload: { groupId: group.id } })).statusCode).toBe(200);
    const listed = async (eventId: string) => (await listEdits(ctx, { userId: alice.id }, host.id)).edits.find(e => e.id === eventId)!;

    // alice can still read the note in the group, so only the space keeps it from coming back.
    await move(target.id);
    expect(await listed(noteRemoval.id)).toMatchObject({ revertable: false, target: { kind: "note", state: "visible", id: target.id, label: "Moved away" } });
    const noteRes = await revert(ctx, { userId: alice.id }, host.id, noteRemoval.id);
    expect(noteRes.statusCode).toBe(409);
    expect(noteRes.json().error).toEqual(UNAVAILABLE);
    expect((await listed(fileRemoval.id)).revertable).toBe(true);

    // Moving the host instead leaves the file in alice's own library, which she is a member of, but in another space than the note.
    await move(host.id);
    expect(await listed(fileRemoval.id)).toMatchObject({ revertable: false, target: { kind: "file", state: "visible", id: file } });
    const fileRes = await revert(ctx, { userId: alice.id }, host.id, fileRemoval.id);
    expect(fileRes.statusCode).toBe(409);
    expect(fileRes.json().error).toEqual(UNAVAILABLE);
    expect(await refsOf(ctx.db, host.id)).toEqual([]);

    // Same space again: the note removal comes back.
    expect((await listed(noteRemoval.id)).revertable).toBe(true);
    expect((await revert(ctx, { userId: alice.id }, host.id, noteRemoval.id)).statusCode).toBe(201);
    expect((await refsOf(ctx.db, host.id)).map(r => r.targetNoteId)).toEqual([target.id]);
  });

  it("a file uploaded over HTTP with a space_file_upload token is listed and reverted from REST; the file stays in the library", async () => {
    const ctx = await buildCollabTestApp();
    const alice = await seedUser(ctx.db);
    const host = await seedNote(ctx.db, { ownerId: alice.id });
    const { actor } = await agentOf(ctx.db, alice.id);
    const t = await issueDirect(ctx.db, actor.tokenId!, host.id, "space_file_upload");
    const up = await ctx.app.inject({
      method: "POST",
      url: `/api/notes/${host.id}/references/files`,
      payload: fileBody(PNG_BYTES, { filename: "scan.png" }),
      headers: { "content-type": MULTIPART, authorization: `Bearer ${t.token}` },
    });
    expect(up.statusCode, up.body).toBe(201);
    const { item, reference } = up.json() as { item: { id: string }; reference: { id: string } };
    const event = await lastEvent(ctx.db, host.id, "upload");
    expect(event).toMatchObject({ source: "transfer", tokenId: actor.tokenId, referenceId: reference.id, targetId: item.id });

    const listed = (await listEdits(ctx, { userId: alice.id }, host.id)).edits;
    expect(listed.map(e => e.id)).toEqual([event.id]);
    expect(listed[0]).toMatchObject({ op: "space_file_upload", revertable: true, agentLabel: "helper", target: { kind: "file", state: "visible", id: item.id, label: "scan.png" } });

    const res = await revert(ctx, { userId: alice.id }, host.id, event.id);
    expect(res.statusCode, res.body).toBe(201);
    expect(await refsOf(ctx.db, host.id)).toEqual([]);
    expect(await ctx.db.select({ id: spaceItems.id }).from(spaceItems).where(eq(spaceItems.id, item.id))).toHaveLength(1);
    expect(readdirSync(ctx.uploadsDir)).toContain(item.id);
    expect((await listEdits(ctx, { userId: alice.id }, host.id)).edits.find(e => e.id === event.id)).toMatchObject({ revertable: false, revertedAt: expect.any(String) });
  });

  it("a library item deleted while its add is being reverted: reference_gone, nothing marked reverted", async () => {
    const { db, pool } = await freshDb();
    const ctx = await buildCollabTestApp({ db });
    const alice = await seedUser(db);
    const host = await seedNote(db, { ownerId: alice.id });
    const file = await seedFile(db, { ownerId: alice.id });
    const { actor } = await agentOf(db, alice.id);
    const added = await addReferences(depsOf(db), { noteId: host.id, actor, targets: [{ kind: "item", itemId: file }] });
    if (!added.ok) throw new Error("seed failed");
    const event = await lastEvent(db, host.id, "add");

    // The library delete holds the reference row (and then the event row) uncommitted, so the revert reads the event with its
    // reference_id still set and waits on the reference row.
    const c1 = await pool.connect();
    try {
      await c1.query("begin");
      await c1.query("delete from space_items where id = $1", [file]);
      const pending = revert(ctx, { userId: alice.id }, host.id, event.id);
      expect(await waitForBlockedOrSettled(pool, pending)).toBe("blocked");
      await c1.query("commit");
      const res = await pending;
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toEqual(REFERENCE_GONE);
    } finally {
      c1.release();
    }
    const events = await eventsOf(db, host.id);
    expect(events.find(e => e.id === event.id)).toMatchObject({ revertedAt: null, referenceId: null });
    expect(events.filter(e => e.action === "revert")).toEqual([]);
  });

  it("two concurrent reverts: one 201, one already_reverted", async () => {
    const ctx = await buildCollabTestApp();
    const alice = await seedUser(ctx.db);
    const host = await seedNote(ctx.db, { ownerId: alice.id });
    const target = await seedNote(ctx.db, { ownerId: alice.id });
    const { actor, token } = await agentOf(ctx.db, alice.id);
    const added = await addReferences(depsOf(ctx.db), { noteId: host.id, actor: webActor(alice.id), targets: [{ kind: "note", noteId: target.id }] });
    if (!added.ok) throw new Error("seed failed");
    await removeReference(depsOf(ctx.db), { noteId: host.id, referenceId: added.value.added[0]!.referenceId, actor });
    const removal = await lastEvent(ctx.db, host.id, "remove");

    const results = await Promise.all([revert(ctx, { userId: alice.id }, host.id, removal.id), revert(ctx, { token }, host.id, removal.id)]);
    expect(results.map(r => r.statusCode).sort()).toEqual([201, 409]);
    expect(results.find(r => r.statusCode === 409)!.json().error.code).toBe("already_reverted");
    expect(await refsOf(ctx.db, host.id)).toHaveLength(1);
    expect((await eventsOf(ctx.db, host.id)).filter(e => e.action === "revert")).toHaveLength(1);
  });

  it("GET /edits merges by time, hides web-source events, gives no hidden target ids", async () => {
    const ctx = await buildCollabTestApp();
    const [alice, bob] = await Promise.all([seedUser(ctx.db), seedUser(ctx.db)]);
    const host = await seedNote(ctx.db, { ownerId: alice.id });
    const privateNote = await seedNote(ctx.db, { ownerId: alice.id }, { title: "Private plans" });
    const shown = await seedNote(ctx.db, { ownerId: alice.id }, { title: "Shown" });
    const file = await seedFile(ctx.db, { ownerId: alice.id });
    const { actor } = await agentOf(ctx.db, alice.id);
    await addReferences(depsOf(ctx.db), { noteId: host.id, actor, targets: [{ kind: "note", noteId: privateNote.id }] });
    await addReferences(depsOf(ctx.db), { noteId: host.id, actor, targets: [{ kind: "item", itemId: file }] });
    await addReferences(depsOf(ctx.db), { noteId: host.id, actor: webActor(alice.id), targets: [{ kind: "note", noteId: shown.id }] });
    const events = await eventsOf(ctx.db, host.id);
    const noteEvent = events.find(e => e.targetId === privateNote.id)!;
    const fileEvent = events.find(e => e.targetId === file)!;
    const webEvent = events.find(e => e.source === "web")!;

    const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s));
    const contentRow = (createdAt: Date) => ({ noteId: host.id, userId: alice.id, tokenId: actor.tokenId, agentLabel: "helper", op: "append", sectionId: null, beforeBlocks: [], afterBlockIds: [], afterFingerprint: null, anchor: null, createdAt });
    const [c1, c3] = await ctx.db.insert(noteAiEdits).values([contentRow(at(1)), contentRow(at(3))]).returning({ id: noteAiEdits.id });
    await ctx.db.update(noteReferenceEvents).set({ createdAt: at(2) }).where(eq(noteReferenceEvents.id, noteEvent.id));
    await ctx.db.update(noteReferenceEvents).set({ createdAt: at(4) }).where(eq(noteReferenceEvents.id, fileEvent.id));
    await ctx.db.update(noteReferenceEvents).set({ createdAt: at(5) }).where(eq(noteReferenceEvents.id, webEvent.id));

    const forAlice = await listEdits(ctx, { userId: alice.id }, host.id);
    expect(forAlice.edits.map(e => e.id)).toEqual([fileEvent.id, c3!.id, noteEvent.id, c1!.id]);
    expect(forAlice.edits[0]).toMatchObject({ op: "add_note_reference", heading: "", sectionId: null, agentLabel: "helper", revertedAt: null, revertOf: null, target: { kind: "file", state: "visible", id: file, label: "secret-plan.pdf" } });
    expect(forAlice.edits[2]!.target).toEqual({ kind: "note", state: "visible", id: privateNote.id, label: "Private plans" });
    expect(forAlice.edits[1]!.target).toBeUndefined();

    // Moving the note into a group where bob is a plain member: bob can read the note but not alice's notes or library.
    const group = await seedGroup(ctx.db, "team", [{ userId: alice.id, role: "admin" }, { userId: bob.id, role: "member" }]);
    await ctx.db.update(notes).set({ ownerId: null, groupId: group.id }).where(eq(notes.id, host.id));
    const forBob = await listEdits(ctx, { userId: bob.id }, host.id);
    expect(forBob.status).toBe(200);
    expect(forBob.edits.map(e => e.id)).toEqual([fileEvent.id, c3!.id, noteEvent.id, c1!.id]);
    expect(forBob.edits[0]!.target).toEqual({ kind: "file", state: "inaccessible" });
    expect(forBob.edits[2]!.target).toEqual({ kind: "note", state: "inaccessible" });
    for (const hidden of [file, privateNote.id, "secret-plan.pdf", "Private plans"]) expect(forBob.raw).not.toContain(hidden);
    expect(forBob.raw).not.toContain(webEvent.id);
    // Taking a reference off needs only edit access to the note, so an add stays revertable for bob even though he can't see its target.
    expect(forBob.edits.map(e => e.revertable)).toEqual([true, false, true, false]);
  });

  it("revert record itself can't be reverted, including one made from the web", async () => {
    const ctx = await buildCollabTestApp();
    const alice = await seedUser(ctx.db);
    const host = await seedNote(ctx.db, { ownerId: alice.id });
    const other = await seedNote(ctx.db, { ownerId: alice.id });
    const [a, b, c] = await Promise.all([seedNote(ctx.db, { ownerId: alice.id }), seedNote(ctx.db, { ownerId: alice.id }), seedNote(ctx.db, { ownerId: alice.id })]);
    const { actor, token } = await agentOf(ctx.db, alice.id);

    await addReferences(depsOf(ctx.db), { noteId: host.id, actor, targets: [{ kind: "note", noteId: a.id }] });
    const addA = await lastEvent(ctx.db, host.id, "add");
    const webRevert = await revert(ctx, { userId: alice.id }, host.id, addA.id);
    expect(webRevert.statusCode).toBe(201);
    const webRecord = webRevert.json().editId as string;
    expect((await eventsOf(ctx.db, host.id)).find(e => e.id === webRecord)!.source).toBe("web");
    const r1 = await revert(ctx, { userId: alice.id }, host.id, webRecord);
    expect(r1.statusCode).toBe(409);
    expect(r1.json().error).toEqual({ code: "already_reverted", message: "This edit has already been reverted." });

    await addReferences(depsOf(ctx.db), { noteId: host.id, actor, targets: [{ kind: "note", noteId: b.id }] });
    const addB = (await eventsOf(ctx.db, host.id)).find(e => e.targetId === b.id)!;
    const tokenRevert = await revert(ctx, { token }, host.id, addB.id);
    expect(tokenRevert.statusCode).toBe(201);
    const tokenRecord = tokenRevert.json().editId as string;
    expect((await eventsOf(ctx.db, host.id)).find(e => e.id === tokenRecord)).toMatchObject({ source: "mcp", tokenId: actor.tokenId, agentLabel: "helper" });
    const listed = (await listEdits(ctx, { userId: alice.id }, host.id)).edits;
    expect(listed.find(e => e.id === tokenRecord)).toMatchObject({ op: "revert", revertOf: addB.id, revertable: false });
    expect(listed.find(e => e.id === webRecord)).toBeUndefined();
    const r2 = await revert(ctx, { token }, host.id, tokenRecord);
    expect(r2.statusCode).toBe(409);
    expect(r2.json().error.code).toBe("already_reverted");

    await addReferences(depsOf(ctx.db), { noteId: host.id, actor: webActor(alice.id), targets: [{ kind: "note", noteId: c.id }] });
    const humanAdd = (await eventsOf(ctx.db, host.id)).find(e => e.targetId === c.id)!;
    const r3 = await revert(ctx, { userId: alice.id }, host.id, humanAdd.id);
    expect(r3.statusCode).toBe(404);
    expect(r3.json().error).toEqual({ code: "not_found", message: "No edit with that id." });
    expect(await ctx.db.select().from(noteReferences).where(and(eq(noteReferences.noteId, host.id), eq(noteReferences.targetNoteId, c.id)))).toHaveLength(1);

    // An agent event of another note is not this note's edit.
    await addReferences(depsOf(ctx.db), { noteId: other.id, actor, targets: [{ kind: "note", noteId: c.id }] });
    const elsewhere = await lastEvent(ctx.db, other.id, "add");
    expect((await revert(ctx, { userId: alice.id }, host.id, elsewhere.id)).statusCode).toBe(404);
    expect(await refsOf(ctx.db, other.id)).toHaveLength(1);
  });
});

describe("an agent reference change whose author's account was deleted", () => {
  it("is listed with an empty handle and no avatar and can be reverted; the revert row stays listed when its author is gone as well", async () => {
    const ctx = await buildCollabTestApp();
    const alice = await seedUser(ctx.db);
    const host = await seedNote(ctx.db, { ownerId: alice.id });
    const target = await seedNote(ctx.db, { ownerId: alice.id });
    const { actor } = await agentOf(ctx.db, alice.id);
    expect((await addReferences(depsOf(ctx.db), { noteId: host.id, actor, targets: [{ kind: "note", noteId: target.id }] })).ok).toBe(true);
    const original = (await eventsOf(ctx.db, host.id)).find(e => e.source === "mcp")!;
    // The deletion flow empties `user_id` (ON DELETE SET NULL); set directly so this doesn't depend on that flow.
    await ctx.db.update(noteReferenceEvents).set({ userId: null }).where(eq(noteReferenceEvents.id, original.id));

    const listed = await listEdits(ctx, { userId: alice.id }, host.id);
    expect(listed.status).toBe(200);
    expect(listed.edits).toHaveLength(1);
    expect(listed.edits[0]).toMatchObject({ id: original.id, op: "add_note_reference", byHandle: "", avatar: null, agentLabel: "helper", revertable: true });

    const res = await revert(ctx, { userId: alice.id }, host.id, original.id);
    expect(res.statusCode, res.body).toBe(201);
    const { editId } = res.json() as { editId: string };
    expect(await refsOf(ctx.db, host.id)).toEqual([]);

    await ctx.db.update(noteReferenceEvents).set({ userId: null }).where(eq(noteReferenceEvents.id, editId));
    const events = await eventsOf(ctx.db, host.id);
    expect(events.map(e => [e.id, e.userId, e.revertOf]).sort()).toEqual([[original.id, null, null], [editId, null, original.id]].sort());
    expect(events.find(e => e.id === original.id)!.revertedAt).not.toBeNull();
    const log = (await ctx.app.inject({ method: "GET", url: `/api/notes/${host.id}/references/events`, cookies: await cookieOf(alice.id) })).json() as { events: Array<{ id: string; action: string; byHandle: string; avatar: unknown }> };
    expect(log.events.map(e => [e.id, e.action, e.byHandle, e.avatar])).toEqual([[editId, "revert", "", null], [original.id, "add", "", null]]);
  });
});
