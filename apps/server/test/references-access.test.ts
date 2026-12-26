import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { agentLabelOf } from "../src/auth/agent-label.js";
import type { Db } from "../src/db/index.js";
import { noteReferenceEvents, noteReferences, notes, spaceItems } from "../src/db/schema.js";
import { canDeleteSpaceItem, canReadReferencedSpaceItem, canReadSpaceItem, isLibraryMember } from "../src/references/access.js";
import {
  InvalidCursorError,
  listItemReferrers,
  listNoteReferences,
  listReferenceCandidates,
  listReferenceEvents,
  listReferencesForNotes,
  listSpaceItems,
  readNoteReferences,
} from "../src/references/queries.js";
import { seedTokenForUser } from "./editing-helpers.js";
import { seedGroup, seedNote, seedRole, seedShare, seedUser, setMemberRole } from "./group-helpers.js";
import { freshDb } from "./helpers.js";
import { markTrashed } from "./trash-helpers.js";

type Space = { kind: "user" | "group"; id: string };

async function seedItem(
  db: Db,
  space: Space,
  over: { kind?: "file" | "link"; createdBy?: string | null; fileName?: string | null; mime?: string; size?: number; url?: string; title?: string | null; createdAt?: Date | ReturnType<typeof sql> } = {},
): Promise<string> {
  const owner = space.kind === "user" ? { ownerId: space.id } : { groupId: space.id };
  const common = { ...owner, createdBy: over.createdBy ?? null, ...(over.createdAt !== undefined ? { createdAt: over.createdAt as Date } : {}) };
  const values = over.kind === "link"
    ? { ...common, kind: "link", url: over.url ?? `https://example.com/${randomUUID()}`, title: over.title ?? null }
    : { ...common, kind: "file", fileName: over.fileName === undefined ? "a.png" : over.fileName, mime: over.mime ?? "image/png", size: over.size ?? 10 };
  const [r] = await db.insert(spaceItems).values(values).returning({ id: spaceItems.id });
  return r!.id;
}

async function seedRef(db: Db, noteId: string, target: { noteId: string } | { itemId: string }, addedAt?: Date): Promise<string> {
  const [r] = await db.insert(noteReferences).values({
    noteId,
    ...("noteId" in target ? { targetNoteId: target.noteId } : { targetItemId: target.itemId }),
    ...(addedAt !== undefined ? { addedAt } : {}),
  }).returning({ id: noteReferences.id });
  return r!.id;
}

async function moveNoteToGroup(db: Db, noteId: string, groupId: string): Promise<void> {
  await db.update(notes).set({ ownerId: null, groupId }).where(eq(notes.id, noteId));
}

async function seedEvent(
  db: Db,
  noteId: string,
  userId: string,
  target: { kind: "note" | "file" | "link"; id: string },
  over: { action?: "add" | "remove" | "upload" | "add_link"; source?: "web" | "mcp" | "transfer"; createdAt?: Date; tokenId?: string; agentLabel?: string } = {},
): Promise<string> {
  const [r] = await db.insert(noteReferenceEvents).values({
    noteId,
    userId,
    action: over.action ?? "add",
    source: over.source ?? "web",
    targetKind: target.kind,
    targetId: target.id,
    ...(over.createdAt !== undefined ? { createdAt: over.createdAt } : {}),
    ...(over.tokenId !== undefined ? { tokenId: over.tokenId } : {}),
    ...(over.agentLabel !== undefined ? { agentLabel: over.agentLabel } : {}),
  }).returning({ id: noteReferenceEvents.id });
  return r!.id;
}

const userSpace = (id: string): Space => ({ kind: "user", id });
const groupSpace = (id: string): Space => ({ kind: "group", id });
const PAGE = { limit: 50 };

describe("space library access", () => {
  it("library membership follows the role's own flags, not site admin", async () => {
    const { db } = await freshDb();
    const [owner, editor, manager, manageNoRead, reader, outsider, siteAdmin] = await Promise.all([
      seedUser(db), seedUser(db), seedUser(db), seedUser(db), seedUser(db), seedUser(db), seedUser(db, { isAdmin: true }),
    ]);
    const g = await seedGroup(db, "g", [owner!, editor!, manager!, manageNoRead!, reader!].map(u => ({ userId: u.id, role: "member" as const })));
    await setMemberRole(db, g.id, editor!.id, await seedRole(db, g.id, "ed", { canRead: true, canEdit: true }));
    await setMemberRole(db, g.id, manager!.id, await seedRole(db, g.id, "mg", { canRead: true, canManageGroup: true }));
    await setMemberRole(db, g.id, manageNoRead!.id, await seedRole(db, g.id, "mn", { canRead: false, canManageGroup: true }));
    await setMemberRole(db, g.id, reader!.id, await seedRole(db, g.id, "ro", { canRead: true }));
    const space = groupSpace(g.id);
    expect(await isLibraryMember(db, editor!.id, space)).toBe(true);
    expect(await isLibraryMember(db, manager!.id, space)).toBe(true);
    expect(await isLibraryMember(db, manageNoRead!.id, space)).toBe(false);
    expect(await isLibraryMember(db, reader!.id, space)).toBe(false);
    expect(await isLibraryMember(db, outsider!.id, space)).toBe(false);
    expect(await isLibraryMember(db, siteAdmin!.id, space)).toBe(false);
    expect(await isLibraryMember(db, owner!.id, userSpace(owner!.id))).toBe(true);
    expect(await isLibraryMember(db, outsider!.id, userSpace(owner!.id))).toBe(false);
    expect(await isLibraryMember(db, siteAdmin!.id, userSpace(owner!.id))).toBe(false);
  });

  it("delete right: manager with read, or creator with edit and delete", async () => {
    const { db } = await freshDb();
    const [manager, manageNoRead, deleteOnly, editOnly, editDelete, otherEditDelete, outsider] = await Promise.all([
      seedUser(db), seedUser(db), seedUser(db), seedUser(db), seedUser(db), seedUser(db), seedUser(db),
    ]);
    const g = await seedGroup(db, "g", [manager!, manageNoRead!, deleteOnly!, editOnly!, editDelete!, otherEditDelete!].map(u => ({ userId: u.id, role: "member" as const })));
    await setMemberRole(db, g.id, manager!.id, await seedRole(db, g.id, "mg", { canRead: true, canManageGroup: true }));
    await setMemberRole(db, g.id, manageNoRead!.id, await seedRole(db, g.id, "mn", { canRead: false, canManageGroup: true }));
    await setMemberRole(db, g.id, deleteOnly!.id, await seedRole(db, g.id, "do", { canRead: true, canDelete: true }));
    await setMemberRole(db, g.id, editOnly!.id, await seedRole(db, g.id, "eo", { canRead: true, canEdit: true }));
    const edRole = await seedRole(db, g.id, "ed", { canRead: true, canEdit: true, canDelete: true });
    await setMemberRole(db, g.id, editDelete!.id, edRole);
    await setMemberRole(db, g.id, otherEditDelete!.id, edRole);
    const row = (createdBy: string) => ({ ownerId: null, groupId: g.id, createdBy });
    expect(await canDeleteSpaceItem(db, manager!.id, row(editDelete!.id))).toBe(true);
    expect(await canDeleteSpaceItem(db, manageNoRead!.id, row(manageNoRead!.id))).toBe(false);
    expect(await canDeleteSpaceItem(db, deleteOnly!.id, row(deleteOnly!.id))).toBe(false);
    expect(await canDeleteSpaceItem(db, editOnly!.id, row(editOnly!.id))).toBe(false);
    expect(await canDeleteSpaceItem(db, editDelete!.id, row(editDelete!.id))).toBe(true);
    expect(await canDeleteSpaceItem(db, otherEditDelete!.id, row(editDelete!.id))).toBe(false);
    expect(await canDeleteSpaceItem(db, outsider!.id, row(outsider!.id))).toBe(false);
    expect(await canDeleteSpaceItem(db, manager!.id, { ownerId: null, groupId: g.id, createdBy: null })).toBe(true);
    expect(await canDeleteSpaceItem(db, editDelete!.id, { ownerId: null, groupId: g.id, createdBy: null })).toBe(false);
    expect(await canDeleteSpaceItem(db, outsider!.id, { ownerId: outsider!.id, groupId: null, createdBy: null })).toBe(true);
    expect(await canDeleteSpaceItem(db, manager!.id, { ownerId: outsider!.id, groupId: null, createdBy: null })).toBe(false);
  });

  it("canReadSpaceItem: member, or via a same-space note that references it", async () => {
    const { db } = await freshDb();
    const alice = await seedUser(db);
    const bob = await seedUser(db);
    const item = await seedItem(db, userSpace(alice.id));
    const referencing = await seedNote(db, { ownerId: alice.id });
    const plain = await seedNote(db, { ownerId: alice.id });
    await seedShare(db, referencing.id, bob.id, "viewer");
    await seedShare(db, plain.id, bob.id, "viewer");
    await seedRef(db, referencing.id, { itemId: item });
    expect(await canReadSpaceItem(db, alice.id, item, null)).toBe("ok");
    expect(await canReadSpaceItem(db, bob.id, item, null)).toBe("forbidden");
    expect(await canReadSpaceItem(db, bob.id, item, { noteId: referencing.id })).toBe("ok");
    expect(await canReadSpaceItem(db, bob.id, item, { noteId: plain.id })).toBe("forbidden");
    expect(await canReadSpaceItem(db, bob.id, item, { noteId: "not-a-uuid" })).toBe("forbidden");
    expect(await canReadSpaceItem(db, bob.id, item, { noteId: randomUUID() })).toBe("forbidden");

    const unshared = await seedNote(db, { ownerId: alice.id });
    await seedRef(db, unshared.id, { itemId: item });
    expect(await canReadSpaceItem(db, bob.id, item, { noteId: unshared.id })).toBe("forbidden");

    const g = await seedGroup(db, "g", [{ userId: bob.id, role: "member" }, { userId: alice.id, role: "member" }]);
    await moveNoteToGroup(db, referencing.id, g.id);
    expect(await canReadSpaceItem(db, bob.id, item, { noteId: referencing.id })).toBe("forbidden");

    await db.delete(spaceItems).where(eq(spaceItems.id, item));
    expect(await canReadSpaceItem(db, alice.id, item, null)).toBe("not_found");
    expect(await canReadSpaceItem(db, bob.id, item, { noteId: referencing.id })).toBe("not_found");
    expect(await canReadSpaceItem(db, bob.id, "not-a-uuid", null)).toBe("not_found");
  });

  it("a trashed referencing note grants read only to someone with the trash right", async () => {
    const { db, pool } = await freshDb();
    const alice = await seedUser(db);
    const bob = await seedUser(db);
    const item = await seedItem(db, userSpace(alice.id));
    const note = await seedNote(db, { ownerId: alice.id });
    await seedShare(db, note.id, bob.id, "editor");
    await seedRef(db, note.id, { itemId: item });
    await markTrashed(pool, note.id, alice.id);
    expect(await canReadReferencedSpaceItem(db, alice.id, item, note.id)).toBe("ok");
    expect(await canReadReferencedSpaceItem(db, bob.id, item, note.id)).toBe("forbidden");
    expect(await canReadSpaceItem(db, bob.id, item, { noteId: note.id })).toBe("forbidden");
  });

  it("canReadReferencedSpaceItem needs the reference even for a library member, and lets a member read it from a note in another space", async () => {
    const { db } = await freshDb();
    const alice = await seedUser(db);
    const bob = await seedUser(db);
    const item = await seedItem(db, userSpace(alice.id));
    const note = await seedNote(db, { ownerId: alice.id });
    expect(await canReadSpaceItem(db, alice.id, item, { noteId: note.id })).toBe("ok");
    expect(await canReadReferencedSpaceItem(db, alice.id, item, note.id)).toBe("forbidden");

    const refId = await seedRef(db, note.id, { itemId: item });
    expect(await canReadReferencedSpaceItem(db, alice.id, item, note.id)).toBe("ok");
    await db.delete(noteReferences).where(eq(noteReferences.id, refId));
    expect(await canReadReferencedSpaceItem(db, alice.id, item, note.id)).toBe("forbidden");

    await seedRef(db, note.id, { itemId: item });
    const g = await seedGroup(db, "g", [{ userId: alice.id, role: "admin" }, { userId: bob.id, role: "member" }]);
    await moveNoteToGroup(db, note.id, g.id);
    // alice is still the library member of her personal space; bob reads the note but isn't, as on the web.
    expect(await canReadReferencedSpaceItem(db, alice.id, item, note.id)).toBe("ok");
    expect(await canReadSpaceItem(db, alice.id, item, { noteId: note.id })).toBe("ok");
    expect(await canReadReferencedSpaceItem(db, bob.id, item, note.id)).toBe("forbidden");
    expect(await canReadSpaceItem(db, bob.id, item, { noteId: note.id })).toBe("forbidden");

    // A member who can no longer read the note isn't let through by membership alone.
    await setMemberRole(db, g.id, alice.id, await seedRole(db, g.id, "no-read", {}));
    expect(await canReadReferencedSpaceItem(db, alice.id, item, note.id)).toBe("forbidden");

    await db.delete(spaceItems).where(eq(spaceItems.id, item));
    expect(await canReadReferencedSpaceItem(db, alice.id, item, note.id)).toBe("not_found");
  });
});

describe("reference lists", () => {
  it("after a move to another space, a non-member sees only kind and accessible:false", async () => {
    const { db } = await freshDb();
    const alice = await seedUser(db);
    const bob = await seedUser(db);
    const g = await seedGroup(db, "g", [{ userId: alice.id, role: "member" }, { userId: bob.id, role: "member" }]);
    const file = await seedItem(db, userSpace(alice.id), { fileName: "secret-plan.pdf", mime: "application/pdf" });
    const link = await seedItem(db, userSpace(alice.id), { kind: "link", url: "https://private.example/path", title: "Private title" });
    const note = await seedNote(db, { ownerId: alice.id });
    const fileRef = await seedRef(db, note.id, { itemId: file });
    const linkRef = await seedRef(db, note.id, { itemId: link });

    const before = await readNoteReferences(db, alice.id, note.id, true);
    expect(before.space).toEqual({ kind: "user", id: alice.id });
    expect(before.isLibraryMember).toBe(true);
    expect(before.references.map(r => r.accessible)).toEqual([true, true]);

    await moveNoteToGroup(db, note.id, g.id);
    const afterBob = await readNoteReferences(db, bob.id, note.id, true);
    expect(afterBob.space).toEqual({ kind: "group", id: g.id });
    expect(afterBob.isLibraryMember).toBe(true);
    expect(afterBob.references).toHaveLength(2);
    for (const r of afterBob.references) expect(Object.keys(r).sort()).toEqual(["accessible", "id", "kind"]);
    expect(afterBob.references.map(r => [r.id, r.kind, r.accessible])).toEqual([[fileRef, "file", false], [linkRef, "link", false]]);
    const json = JSON.stringify(afterBob);
    for (const secret of [file, link, "secret-plan", "private.example", "Private title"]) expect(json).not.toContain(secret);

    const afterAlice = await listNoteReferences(db, alice.id, note.id);
    expect(afterAlice).toEqual([
      { id: fileRef, kind: "file", accessible: true, itemId: file, fileName: "secret-plan.pdf", mime: "application/pdf", size: 10 },
      { id: linkRef, kind: "link", accessible: true, itemId: link, url: "https://private.example/path", title: "Private title" },
    ]);
  });

  it("an item in the note's own space is visible to a viewer who is not a library member", async () => {
    const { db } = await freshDb();
    const alice = await seedUser(db);
    const bob = await seedUser(db);
    const file = await seedItem(db, userSpace(alice.id), { fileName: "shared.pdf", mime: "application/pdf" });
    const note = await seedNote(db, { ownerId: alice.id });
    await seedShare(db, note.id, bob.id, "viewer");
    await seedRef(db, note.id, { itemId: file });
    const bobView = await readNoteReferences(db, bob.id, note.id, false);
    expect(bobView.isLibraryMember).toBe(false);
    expect(bobView.canEdit).toBe(false);
    expect(bobView.references).toMatchObject([{ kind: "file", accessible: true, itemId: file, fileName: "shared.pdf" }]);
  });

  it("trashed or unreadable referenced notes show as inaccessible", async () => {
    const { db, pool } = await freshDb();
    const alice = await seedUser(db);
    const bob = await seedUser(db);
    const note = await seedNote(db, { ownerId: alice.id });
    const open = await seedNote(db, { ownerId: alice.id }, { title: "Open note" });
    const hidden = await seedNote(db, { ownerId: alice.id }, { title: "Hidden note" });
    const trashed = await seedNote(db, { ownerId: alice.id }, { title: "Trashed note" });
    for (const n of [note, open, trashed]) await seedShare(db, n.id, bob.id, "viewer");
    const t0 = Date.now();
    const openRef = await seedRef(db, note.id, { noteId: open.id }, new Date(t0));
    const hiddenRef = await seedRef(db, note.id, { noteId: hidden.id }, new Date(t0 + 1000));
    const trashedRef = await seedRef(db, note.id, { noteId: trashed.id }, new Date(t0 + 2000));
    await markTrashed(pool, trashed.id, alice.id);

    const bobList = await listNoteReferences(db, bob.id, note.id);
    expect(bobList.map(r => r.id)).toEqual([openRef, hiddenRef, trashedRef]);
    expect(bobList[0]).toMatchObject({ kind: "note", accessible: true, noteId: open.id, title: "Open note", path: expect.stringMatching(/^\/n\//) });
    for (const r of bobList.slice(1)) expect(Object.keys(r).sort()).toEqual(["accessible", "id", "kind"]);
    const json = JSON.stringify(bobList.slice(1));
    for (const secret of [hidden.id, trashed.id, "Hidden note", "Trashed note"]) expect(json).not.toContain(secret);

    const aliceList = await listNoteReferences(db, alice.id, note.id);
    expect(aliceList.map(r => r.accessible)).toEqual([true, true, false]);
  });

  it("orders notes, files and links as three groups by time added, for several notes at once", async () => {
    const { db } = await freshDb();
    const alice = await seedUser(db);
    const n1 = await seedNote(db, { ownerId: alice.id });
    const n2 = await seedNote(db, { ownerId: alice.id });
    const target = await seedNote(db, { ownerId: alice.id }, { title: "T" });
    const target2 = await seedNote(db, { ownerId: alice.id }, { title: "T2" });
    const space = userSpace(alice.id);
    const link1 = await seedItem(db, space, { kind: "link", url: "https://a.example/1" });
    const file1 = await seedItem(db, space, { fileName: "one.png" });
    const file2 = await seedItem(db, space, { fileName: "two.png" });
    const t0 = Date.now();
    const rLink = await seedRef(db, n1.id, { itemId: link1 }, new Date(t0));
    const rFile2 = await seedRef(db, n1.id, { itemId: file2 }, new Date(t0 + 1000));
    const rNote2 = await seedRef(db, n1.id, { noteId: target2.id }, new Date(t0 + 2000));
    const rFile1 = await seedRef(db, n1.id, { itemId: file1 }, new Date(t0 + 500));
    const rNote1 = await seedRef(db, n1.id, { noteId: target.id }, new Date(t0 + 3000));
    const m = await listReferencesForNotes(db, alice.id, [n1.id, n2.id, randomUUID(), "bad"]);
    expect(m.get(n1.id)!.map(r => r.id)).toEqual([rNote2, rNote1, rFile1, rFile2, rLink]);
    expect(m.get(n2.id)).toEqual([]);
  });

  it("candidates: same space, readable, live, not self", async () => {
    const { db, pool } = await freshDb();
    const alice = await seedUser(db);
    const bob = await seedUser(db);
    const g = await seedGroup(db, "g", [{ userId: alice.id, role: "admin" }]);
    const self = await seedNote(db, { ownerId: alice.id }, { title: "Alpha self" });
    const t0 = Date.now();
    const older = await seedNote(db, { ownerId: alice.id }, { title: "alpha older" });
    const newer = await seedNote(db, { ownerId: alice.id }, { title: "ALPHA newer" });
    const pct = await seedNote(db, { ownerId: alice.id }, { title: "100% alpha" });
    const other = await seedNote(db, { ownerId: alice.id }, { title: "beta" });
    const inGroup = await seedNote(db, { groupId: g.id }, { title: "alpha in group" });
    const trashed = await seedNote(db, { ownerId: alice.id }, { title: "alpha trashed" });
    const sharedIn = await seedNote(db, { ownerId: bob.id }, { title: "alpha from bob" });
    await seedShare(db, sharedIn.id, alice.id, "editor");
    await db.update(notes).set({ updatedAt: new Date(t0) }).where(eq(notes.id, older.id));
    await db.update(notes).set({ updatedAt: new Date(t0 + 5000) }).where(eq(notes.id, newer.id));
    await db.update(notes).set({ updatedAt: new Date(t0 - 5000) }).where(eq(notes.id, pct.id));
    await markTrashed(pool, trashed.id, alice.id);
    await seedRef(db, self.id, { noteId: older.id });

    const got = await listReferenceCandidates(db, alice.id, self.id, "alpha", 20);
    expect(got.map(c => c.id)).toEqual([newer.id, older.id, pct.id]);
    expect(got.map(c => c.referenced)).toEqual([false, true, false]);
    expect(got[0]).toMatchObject({ title: "ALPHA newer", path: expect.stringMatching(/^\/n\//) });
    expect(got.map(c => c.id)).not.toContain(other.id);
    expect(got.map(c => c.id)).not.toContain(inGroup.id);
    expect((await listReferenceCandidates(db, alice.id, self.id, "alpha", 2)).map(c => c.id)).toEqual([newer.id, older.id]);
    expect((await listReferenceCandidates(db, alice.id, self.id, "%", 20)).map(c => c.id)).toEqual([pct.id]);
    expect((await listReferenceCandidates(db, alice.id, self.id, "_", 20)).map(c => c.id)).toEqual([]);

    const groupSelf = await seedNote(db, { groupId: g.id }, { title: "group self" });
    expect((await listReferenceCandidates(db, alice.id, groupSelf.id, "alpha", 20)).map(c => [c.id, c.path])).toEqual([[inGroup.id, `/g/${g.id}/${(await pool.query("select slug from notes where id = $1", [inGroup.id])).rows[0].slug}`]]);

    await seedShare(db, self.id, bob.id, "editor");
    await seedShare(db, newer.id, bob.id, "viewer");
    expect((await listReferenceCandidates(db, bob.id, self.id, "alpha", 20)).map(c => c.id)).toEqual([newer.id]);
  });

  it("referrers: hidden count for unreadable, trashed only with trash right", async () => {
    const { db, pool } = await freshDb();
    const alice = await seedUser(db);
    const bob = await seedUser(db);
    const item = await seedItem(db, userSpace(alice.id));
    const live = await seedNote(db, { ownerId: alice.id }, { title: "Live shared" });
    const hidden = await seedNote(db, { ownerId: alice.id }, { title: "Live hidden" });
    const trashedOwn = await seedNote(db, { ownerId: alice.id }, { title: "Trashed shared" });
    await seedShare(db, live.id, bob.id, "viewer");
    await seedShare(db, trashedOwn.id, bob.id, "editor");
    const t0 = Date.now();
    await seedRef(db, live.id, { itemId: item }, new Date(t0));
    await seedRef(db, hidden.id, { itemId: item }, new Date(t0 + 1));
    await seedRef(db, trashedOwn.id, { itemId: item }, new Date(t0 + 2));
    await markTrashed(pool, trashedOwn.id, alice.id);

    const bobView = await listItemReferrers(db, bob.id, item, PAGE);
    expect(bobView.notes).toEqual([{ id: live.id, title: "Live shared", path: expect.stringMatching(/^\/n\//), trashed: false }]);
    expect(bobView.hiddenCount).toBe(2);
    expect(JSON.stringify(bobView)).not.toContain("Trashed shared");

    const aliceView = await listItemReferrers(db, alice.id, item, PAGE);
    expect(aliceView.notes.map(n => [n.title, n.trashed])).toEqual([["Live shared", false], ["Live hidden", false], ["Trashed shared", true]]);
    expect(aliceView.notes[2]!.path).toBe(trashedOwn.id);
    expect(aliceView.hiddenCount).toBe(0);
  });

  it("referrers in a group: the trash right needs edit and delete", async () => {
    const { db, pool } = await freshDb();
    const [full, editOnly, reader] = await Promise.all([seedUser(db), seedUser(db), seedUser(db)]);
    const g = await seedGroup(db, "g", [full!, editOnly!, reader!].map(u => ({ userId: u.id, role: "member" as const })));
    await setMemberRole(db, g.id, full!.id, await seedRole(db, g.id, "ed", { canRead: true, canEdit: true, canDelete: true }));
    await setMemberRole(db, g.id, editOnly!.id, await seedRole(db, g.id, "eo", { canRead: true, canEdit: true }));
    await setMemberRole(db, g.id, reader!.id, await seedRole(db, g.id, "ro", { canRead: true }));
    const item = await seedItem(db, groupSpace(g.id));
    const live = await seedNote(db, { groupId: g.id }, { title: "Group live" });
    const trashed = await seedNote(db, { groupId: g.id }, { title: "Group trashed" });
    await seedRef(db, live.id, { itemId: item });
    await seedRef(db, trashed.id, { itemId: item });
    await markTrashed(pool, trashed.id, full!.id);
    expect((await listItemReferrers(db, full!.id, item, PAGE)).notes.map(n => [n.title, n.trashed])).toEqual([["Group live", false], ["Group trashed", true]]);
    for (const v of [editOnly!, reader!]) {
      const view = await listItemReferrers(db, v.id, item, PAGE);
      expect(view.notes.map(n => n.title)).toEqual(["Group live"]);
      expect(view.hiddenCount).toBe(1);
    }
  });
});

describe("space library listing", () => {
  it("listSpaceItems filters by type, searches, sorts and pages without duplicates", async () => {
    const { db } = await freshDb();
    const alice = await seedUser(db);
    const bob = await seedUser(db);
    const space = userSpace(alice.id);
    const mk = (fileName: string, mime: string, size: number) => seedItem(db, space, { fileName, mime, size, createdBy: alice.id });
    const img = await mk("photo.png", "image/png", 300);
    const imgUpper = await mk("pic.jpg", "IMAGE/JPEG; q=1", 100);
    const pdf = await mk("report.pdf", "application/pdf", 200);
    const txt = await mk("notes_100%.txt", "text/plain", 50);
    const aud = await mk("song.mp3", "audio/mpeg", 400);
    const vid = await mk("clip.mp4", "video/mp4", 500);
    const zip = await mk("data.zip", "application/zip", 600);
    const typeIds = async (type: "document" | "image" | "media" | "other") =>
      (await listSpaceItems(db, alice.id, space, { kind: "file", type, sort: "size", limit: 50 })).items.map(i => i.id).sort();
    expect(await typeIds("image")).toEqual([img, imgUpper].sort());
    expect(await typeIds("document")).toEqual([pdf, txt].sort());
    expect(await typeIds("media")).toEqual([aud, vid].sort());
    expect(await typeIds("other")).toEqual([zip]);

    const bySize = await listSpaceItems(db, alice.id, space, { kind: "file", sort: "size", limit: 50 });
    expect(bySize.items.map(i => i.id)).toEqual([zip, vid, aud, img, pdf, imgUpper, txt]);
    expect(bySize.nextCursor).toBeNull();
    expect(bySize.items[0]).toMatchObject({ kind: "file", fileName: "data.zip", mime: "application/zip", size: 600, createdByHandle: expect.any(String), canDelete: true });
    expect((await listSpaceItems(db, bob.id, space, { kind: "file", sort: "size", limit: 50 })).items.every(i => !i.canDelete)).toBe(true);

    const q = async (text: string) => (await listSpaceItems(db, alice.id, space, { kind: "file", q: text, sort: "created", limit: 50 })).items.map(i => i.id);
    expect(await q("PHOTO")).toEqual([img]);
    expect(await q("%")).toEqual([txt]);
    expect(await q("_")).toEqual([txt]);
    expect(await q("")).toHaveLength(7);

    const paged: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 4; page++) {
      const r = await listSpaceItems(db, alice.id, space, { kind: "file", sort: "size", limit: 3, ...(cursor !== undefined ? { cursor } : {}) });
      paged.push(...r.items.map(i => i.id));
      if (r.nextCursor === null) break;
      cursor = r.nextCursor;
    }
    expect(paged).toEqual(bySize.items.map(i => i.id));

    await expect(listSpaceItems(db, alice.id, space, { kind: "file", sort: "size", limit: 3, cursor: "garbage" })).rejects.toBeInstanceOf(InvalidCursorError);
    const badTime = Buffer.from(`not a time|${randomUUID()}`).toString("base64url");
    await expect(listSpaceItems(db, alice.id, space, { kind: "file", sort: "created", limit: 3, cursor: badTime })).rejects.toBeInstanceOf(InvalidCursorError);
  });

  it("created keyset paging survives ties and sub-millisecond differences", async () => {
    const { db } = await freshDb();
    const alice = await seedUser(db);
    const space = userSpace(alice.id);
    const stamps = [
      "2026-03-01 10:00:00.123456+00", "2026-03-01 10:00:00.123456+00", "2026-03-01 10:00:00.123789+00", "2026-03-01 10:00:00.123001+00",
      "2026-03-01 10:00:00.124000+00", "2026-03-01 10:00:00.124000+00", "2026-02-01 10:00:00+00",
    ];
    const ids: string[] = [];
    for (const s of stamps) ids.push(await seedItem(db, space, { createdAt: sql`${s}::timestamptz` }));
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const r = await listSpaceItems(db, alice.id, space, { kind: "file", sort: "created", limit: 3, ...(cursor !== undefined ? { cursor } : {}) });
      seen.push(...r.items.map(i => i.id));
      if (r.nextCursor === null) break;
      cursor = r.nextCursor;
    }
    expect(seen).toHaveLength(7);
    expect(new Set(seen)).toEqual(new Set(ids));
    const order = await db.execute<{ id: string }>(sql`select id from space_items order by created_at desc, id desc`);
    expect(seen).toEqual(order.rows.map(r => r.id));
  });

  it("links sort by title with the url standing in for a missing title, and search covers both", async () => {
    const { db } = await freshDb();
    const alice = await seedUser(db);
    const space = userSpace(alice.id);
    const zeta = await seedItem(db, space, { kind: "link", url: "https://z.example/", title: "Zeta" });
    const byUrl = await seedItem(db, space, { kind: "link", url: "https://b.example/page", title: null });
    const alpha = await seedItem(db, space, { kind: "link", url: "https://q.example/", title: "Alpha" });
    const list = (extra: { q?: string; cursor?: string; limit?: number } = {}) => listSpaceItems(db, alice.id, space, { kind: "link", sort: "title", limit: 50, ...extra });
    const all = await list();
    expect(all.items.map(i => i.id)).toEqual([alpha, byUrl, zeta]);
    expect(all.items[1]).toMatchObject({ kind: "link", url: "https://b.example/page", title: null });
    const p1 = await list({ limit: 2 });
    expect(p1.items.map(i => i.id)).toEqual([alpha, byUrl]);
    expect((await list({ cursor: p1.nextCursor! })).items.map(i => i.id)).toEqual([zeta]);
    expect((await list({ q: "b.example" })).items.map(i => i.id)).toEqual([byUrl]);
    expect((await list({ q: "zet" })).items.map(i => i.id)).toEqual([zeta]);
  });

  it("group listing: delete rights are per viewer, and referencedBy keeps only what that note references", async () => {
    const { db } = await freshDb();
    const [manager, creator, other] = await Promise.all([seedUser(db), seedUser(db), seedUser(db)]);
    const g = await seedGroup(db, "g", [manager!, creator!, other!].map(u => ({ userId: u.id, role: "member" as const })));
    await setMemberRole(db, g.id, manager!.id, await seedRole(db, g.id, "mg", { canRead: true, canManageGroup: true }));
    const edRole = await seedRole(db, g.id, "ed", { canRead: true, canEdit: true, canDelete: true });
    await setMemberRole(db, g.id, creator!.id, edRole);
    await setMemberRole(db, g.id, other!.id, edRole);
    const space = groupSpace(g.id);
    const mine = await seedItem(db, space, { createdBy: creator!.id, size: 2 });
    const theirs = await seedItem(db, space, { createdBy: other!.id, size: 1 });
    const note = await seedNote(db, { groupId: g.id });
    await seedRef(db, note.id, { itemId: theirs });
    const listFor = async (viewer: string) => Object.fromEntries((await listSpaceItems(db, viewer, space, { kind: "file", sort: "size", limit: 50 })).items.map(i => [i.id, i.canDelete]));
    expect(await listFor(manager!.id)).toEqual({ [mine]: true, [theirs]: true });
    expect(await listFor(creator!.id)).toEqual({ [mine]: true, [theirs]: false });
    const only = await listSpaceItems(db, manager!.id, space, { kind: "file", sort: "size", limit: 50, referencedBy: note.id });
    expect(only.items.map(i => i.id)).toEqual([theirs]);
  });
});

describe("reference events", () => {
  it("events show deleted, inaccessible or visible per viewer and never return hidden ids", async () => {
    const { db } = await freshDb();
    const alice = await seedUser(db);
    const bob = await seedUser(db);
    const note = await seedNote(db, { ownerId: alice.id });
    await seedShare(db, note.id, bob.id, "viewer");
    const space = userSpace(alice.id);
    const removedFile = await seedItem(db, space, { fileName: "removed-secret.pdf", mime: "application/pdf" });
    const currentFile = await seedItem(db, space, { fileName: "current.png" });
    const noNameFile = await seedItem(db, space, { fileName: null, mime: "image/webp" });
    const titledLink = await seedItem(db, space, { kind: "link", url: "https://t.example/", title: "Titled link" });
    const plainLink = await seedItem(db, space, { kind: "link", url: "https://plain.example/x" });
    const unreadable = await seedNote(db, { ownerId: alice.id }, { title: "Unreadable one" });
    const readable = await seedNote(db, { ownerId: alice.id }, { title: "Readable one" });
    await seedShare(db, readable.id, bob.id, "viewer");
    const goneItem = randomUUID();
    const goneNote = randomUUID();
    await seedRef(db, note.id, { itemId: currentFile });
    const t0 = Date.now();
    let n = 0;
    const ev = (target: { kind: "note" | "file" | "link"; id: string }, action: "add" | "remove" = "add") =>
      seedEvent(db, note.id, alice.id, target, { action, createdAt: new Date(t0 + 1000 * n++) });
    await ev({ kind: "note", id: goneNote });
    await ev({ kind: "file", id: goneItem });
    await ev({ kind: "file", id: removedFile }, "remove");
    await ev({ kind: "file", id: currentFile });
    await ev({ kind: "file", id: noNameFile });
    await ev({ kind: "link", id: titledLink });
    await ev({ kind: "link", id: plainLink });
    await ev({ kind: "note", id: unreadable.id });
    await ev({ kind: "note", id: readable.id });

    const view = async (viewer: string) => (await listReferenceEvents(db, viewer, note.id, { limit: 50 })).events.map(e => e.target);
    expect(await view(bob.id)).toEqual([
      { kind: "note", state: "visible", id: readable.id, label: "Readable one" },
      { kind: "note", state: "inaccessible" },
      { kind: "link", state: "inaccessible" },
      { kind: "link", state: "inaccessible" },
      { kind: "file", state: "inaccessible" },
      { kind: "file", state: "visible", id: currentFile, label: "current.png" },
      { kind: "file", state: "inaccessible" },
      { kind: "file", state: "deleted" },
      { kind: "note", state: "deleted" },
    ]);
    const bobJson = JSON.stringify(await listReferenceEvents(db, bob.id, note.id, { limit: 50 }));
    for (const hidden of [removedFile, noNameFile, titledLink, plainLink, unreadable.id, goneItem, goneNote, "removed-secret", "Titled link", "t.example", "Unreadable one"]) expect(bobJson).not.toContain(hidden);

    const aliceView = await view(alice.id);
    expect(aliceView).toEqual([
      { kind: "note", state: "visible", id: readable.id, label: "Readable one" },
      { kind: "note", state: "visible", id: unreadable.id, label: "Unreadable one" },
      { kind: "link", state: "visible", id: plainLink, label: "https://plain.example/x" },
      { kind: "link", state: "visible", id: titledLink, label: "Titled link" },
      { kind: "file", state: "visible", id: noNameFile, label: "image/webp" },
      { kind: "file", state: "visible", id: currentFile, label: "current.png" },
      { kind: "file", state: "visible", id: removedFile, label: "removed-secret.pdf" },
      { kind: "file", state: "deleted" },
      { kind: "note", state: "deleted" },
    ]);
  });

  it("a trashed target note shows as inaccessible, and a moved note hides its own-space file from a non-member", async () => {
    const { db, pool } = await freshDb();
    const alice = await seedUser(db);
    const bob = await seedUser(db);
    const g = await seedGroup(db, "g", [{ userId: alice.id, role: "member" }, { userId: bob.id, role: "member" }]);
    const note = await seedNote(db, { ownerId: alice.id });
    const target = await seedNote(db, { ownerId: alice.id }, { title: "Target" });
    const file = await seedItem(db, userSpace(alice.id), { fileName: "f.png" });
    await seedShare(db, note.id, bob.id, "viewer");
    await seedShare(db, target.id, bob.id, "viewer");
    await seedRef(db, note.id, { itemId: file });
    await seedEvent(db, note.id, alice.id, { kind: "note", id: target.id });
    await seedEvent(db, note.id, alice.id, { kind: "file", id: file }, { createdAt: new Date(Date.now() + 1000) });
    const targets = async () => (await listReferenceEvents(db, bob.id, note.id, { limit: 10 })).events.map(e => e.target.state);
    expect(await targets()).toEqual(["visible", "visible"]);
    await markTrashed(pool, target.id, alice.id);
    expect(await targets()).toEqual(["visible", "inaccessible"]);
    await moveNoteToGroup(db, note.id, g.id);
    expect(await targets()).toEqual(["inaccessible", "inaccessible"]);
  });

  it("pages newest first across ties, filters by source, and labels agents", async () => {
    const { db } = await freshDb();
    const alice = await seedUser(db);
    const note = await seedNote(db, { ownerId: alice.id });
    const { tokenId } = await seedTokenForUser(db, alice.id, "notes:read notes:write", "My Claude Agent");
    const stamp = new Date(Date.UTC(2026, 3, 1, 12, 0, 0));
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push(await seedEvent(db, note.id, alice.id, { kind: "note", id: randomUUID() }, { createdAt: i < 3 ? stamp : new Date(stamp.getTime() + 1000 * i), source: i % 2 === 0 ? "mcp" : "web", ...(i === 0 ? { tokenId, agentLabel: "old snapshot" } : i === 2 ? { agentLabel: "snapshot only" } : {}) }));
    }
    const all = await db.execute<{ id: string }>(sql`select id from note_reference_events order by created_at desc, id desc`);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 4; page++) {
      const r = await listReferenceEvents(db, alice.id, note.id, { limit: 2, ...(cursor !== undefined ? { cursor } : {}) });
      seen.push(...r.events.map(e => e.id));
      if (r.nextCursor === null) break;
      cursor = r.nextCursor;
    }
    expect(seen).toEqual(all.rows.map(r => r.id));
    const full = (await listReferenceEvents(db, alice.id, note.id, { limit: 10 })).events;
    const byId = new Map(full.map(e => [e.id, e]));
    expect(byId.get(ids[0]!)).toMatchObject({ agentLabel: agentLabelOf({ agentLabel: null, name: "My Claude Agent" }), byHandle: alice.handle, avatar: null, revertOf: null, revertedAt: null });
    expect(byId.get(ids[2]!)!.agentLabel).toBe("snapshot only");
    expect(byId.get(ids[1]!)!.agentLabel).toBeNull();
    const mcpOnly = (await listReferenceEvents(db, alice.id, note.id, { limit: 10, sources: ["mcp"] })).events;
    expect(mcpOnly.map(e => e.id).sort()).toEqual([ids[0]!, ids[2]!, ids[4]!].sort());
    expect((await listReferenceEvents(db, alice.id, note.id, { limit: 10, sources: ["transfer"] })).events).toEqual([]);
    await expect(listReferenceEvents(db, alice.id, note.id, { limit: 2, cursor: "x" })).rejects.toBeInstanceOf(InvalidCursorError);
  });
});
