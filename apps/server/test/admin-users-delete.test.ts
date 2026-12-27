import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { Writable } from "node:stream";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { AccountDeletionBody } from "@knotebook/shared";
import type { Db } from "../src/db/index.js";
import {
  aiConversations, apiTokens, folders, groupMembers, groups, handles, noteAiEdits, noteCommentMentions, noteComments, noteFavorites, noteRedirects,
  noteReferenceEvents, noteReferences, noteShares, noteTags, noteVersions, notes, notifications, notificationSeen, personalAiActions, sessions, spaceItems,
  tags, uploads, userAvatars, users,
} from "../src/db/schema.js";
import { deleteUserInTx } from "../src/auth/tx/delete-user.js";
import type { GroupRacePoint } from "../src/groups/test-hook.js";
import { readSpaceUsage } from "../src/storage/usage.js";
import { uploadFilePath } from "../src/uploads/service.js";
import { buildCollabTestApp, buildTestApp } from "./helpers.js";
import { cookieOf, seedGroup, seedNote, seedShare, spyCollabHooks } from "./group-helpers.js";
import { PNG, seedUpload } from "./copy-helpers.js";
import { bearer, seedTokenForUser } from "./editing-helpers.js";
import { mcpPost, rpc } from "./mcp-helpers.js";
import { QUOTA_BOUNDARY, giveUserQuota, multipartFile, pngOf, seedAttachment, upload } from "./storage-helpers.js";
import { inject } from "./trash-helpers.js";

interface Person { id: string; handle: string; email: string; displayName: string }

async function person(db: Db, handle: string, over: { isAdmin?: boolean; disabled?: boolean; displayName?: string } = {}): Promise<Person> {
  const displayName = over.displayName ?? handle[0]!.toUpperCase() + handle.slice(1);
  const [u] = await db
    .insert(users)
    .values({ email: `${handle}@example.com`, handle, displayName, isAdmin: over.isAdmin ?? false, ...(over.disabled ? { disabledAt: new Date() } : {}) })
    .returning();
  return { id: u!.id, handle: u!.handle, email: u!.email, displayName };
}

/** Every id the account owns, each kind split into keep and delete: the ids in `drop` are deleted, the rest kept. */
async function bodyFor(db: Db, userId: string, drop: { notes?: readonly string[]; folders?: readonly string[]; library?: readonly string[] } = {}): Promise<AccountDeletionBody> {
  const split = (all: string[], gone: readonly string[] = []) => ({ keep: all.filter(id => !gone.includes(id)), delete: all.filter(id => gone.includes(id)) });
  const noteIds = (await db.select({ id: notes.id }).from(notes).where(eq(notes.ownerId, userId))).map(r => r.id);
  const folderIds = (await db.select({ id: folders.id }).from(folders).where(and(eq(folders.kind, "personal"), eq(folders.ownerId, userId)))).map(r => r.id);
  const itemIds = (await db.select({ id: spaceItems.id }).from(spaceItems).where(eq(spaceItems.ownerId, userId))).map(r => r.id);
  return { notes: split(noteIds, drop.notes), folders: split(folderIds, drop.folders), library: split(itemIds, drop.library) };
}

async function deleteAll(db: Db, userId: string): Promise<AccountDeletionBody> {
  const b = await bodyFor(db, userId);
  return { notes: { keep: [], delete: b.notes.keep }, folders: { keep: [], delete: b.folders.keep }, library: { keep: [], delete: b.library.keep } };
}

const del = async (app: FastifyInstance, adminId: string, targetId: string, payload: unknown) =>
  app.inject({ method: "DELETE", url: `/api/admin/users/${targetId}`, cookies: await cookieOf(adminId), payload: payload as Record<string, unknown> });

const SNAPSHOT_TABLES = [
  "users", "handles", "notes", "folders", "space_items", "uploads", "tags", "note_tags", "note_shares", "note_favorites", "note_redirects", "note_references",
  "note_comments", "note_ai_edits", "note_reference_events", "note_versions", "groups", "group_members", "notifications", "user_avatars", "api_tokens", "sessions",
] as const;

/** Every row of the tables a deletion writes to, to compare a refused or failed deletion with the state before it. The caller's request itself stamps `last_active_at`, so that column is left out. */
async function snapshot(db: Db): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const t of SNAPSHOT_TABLES) {
    const r = await db.execute<{ rows: unknown }>(sql`select coalesce(jsonb_agg(to_jsonb(x) - 'last_active_at' order by (to_jsonb(x) - 'last_active_at')::text), '[]'::jsonb) as rows from ${sql.identifier(t)} x`);
    out[t] = r.rows[0]!.rows;
  }
  return out;
}

async function writeLibraryFile(db: Db, uploadsDir: string, ownerId: string, size: number, fileName = "f.bin"): Promise<string> {
  const [r] = await db.insert(spaceItems).values({ ownerId, kind: "file", fileName, mime: "application/octet-stream", size }).returning({ id: spaceItems.id });
  await writeFile(uploadFilePath(uploadsDir, r!.id), PNG);
  return r!.id;
}

async function folderOf(db: Db, ownerId: string, name: string, parentId: string | null = null): Promise<string> {
  const [f] = await db.insert(folders).values({ kind: "personal", ownerId, name, parentId }).returning({ id: folders.id });
  return f!.id;
}

async function pathOf(db: Db, folderId: string | null): Promise<string[]> {
  const out: string[] = [];
  for (let id = folderId; id !== null;) {
    const [f] = await db.select({ name: folders.name, parentId: folders.parentId }).from(folders).where(eq(folders.id, id));
    out.unshift(f!.name);
    id = f!.parentId;
  }
  return out;
}

const noteRow = async (db: Db, id: string) => (await db.select().from(notes).where(eq(notes.id, id)))[0];
const byId = <T extends { id: string }>(rows: T[]): T[] => [...rows].sort((x, y) => (x.id < y.id ? -1 : 1));

async function scene(opts: { hooks?: ReturnType<typeof spyCollabHooks>; groupTestHook?: (p: GroupRacePoint) => Promise<void> } = {}) {
  const hooks = opts.hooks ?? spyCollabHooks();
  const built = await buildTestApp({ collabHooks: hooks, ...(opts.groupTestHook ? { groupTestHook: opts.groupTestHook } : {}) });
  const alice = await person(built.db, "alice", { isAdmin: true });
  const bob = await person(built.db, "bob-quill", { disabled: true, displayName: "Bob Quill" });
  const carol = await person(built.db, "carol");
  return { ...built, hooks, alice, bob, carol };
}

describe("#73 account deletion: refused, nothing changes", () => {
  it("anonymous 401, non-admin 403", async () => {
    const { app, db, bob, carol } = await scene();
    await seedNote(db, { ownerId: bob.id });
    const before = await snapshot(db);
    expect((await app.inject({ method: "DELETE", url: `/api/admin/users/${bob.id}`, payload: await bodyFor(db, bob.id) })).statusCode).toBe(401);
    expect((await del(app, carol.id, bob.id, await bodyFor(db, bob.id))).statusCode).toBe(403);
    expect(await snapshot(db)).toEqual(before);
  });

  it("an enabled account is 409 user_not_disabled; a malformed or unknown id is 404", async () => {
    const { app, db, alice, carol } = await scene();
    await seedNote(db, { ownerId: carol.id });
    const before = await snapshot(db);
    const res = await del(app, alice.id, carol.id, await bodyFor(db, carol.id));
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("user_not_disabled");
    expect((await del(app, alice.id, "nope", await bodyFor(db, carol.id))).statusCode).toBe(404);
    expect((await del(app, alice.id, randomUUID(), await bodyFor(db, carol.id))).statusCode).toBe(404);
    expect(await snapshot(db)).toEqual(before);
  });

  it("an admin can't delete their own account", async () => {
    const { app, db, alice } = await scene();
    await seedNote(db, { ownerId: alice.id });
    const before = await snapshot(db);
    const res = await del(app, alice.id, alice.id, await bodyFor(db, alice.id));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("cannot_delete_self");
    expect((await del(app, alice.id, alice.id.toUpperCase(), { nonsense: true })).json().error.code).toBe("cannot_delete_self");
    expect(await snapshot(db)).toEqual(before);
  });

  it("a caller who is no longer an enabled site admin once the rows are locked gets 403 forbidden", async () => {
    const { db, alice, bob, carol } = await scene();
    await seedNote(db, { ownerId: bob.id });
    const body = await bodyFor(db, bob.id);
    const run = (by: string) => db.transaction(tx => deleteUserInTx(tx, { targetId: bob.id, by, ...body, lockTimeoutMs: 5000 }));
    await db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, alice.id));
    const before = await snapshot(db);
    for (const by of [carol.id, alice.id]) await expect(run(by), by).rejects.toMatchObject({ status: 403, errCode: "forbidden" });
    expect(await snapshot(db)).toEqual(before);
  });

  it("the only admin of a group blocks the deletion (409 sole_group_admin); with a second admin it goes through and the group is untouched", async () => {
    const { app, db, alice, bob, carol } = await scene();
    const g = await seedGroup(db, "Team", [{ userId: bob.id, role: "admin" }, { userId: carol.id, role: "member" }]);
    const gn = await seedNote(db, { groupId: g.id }, { title: "Group plan" });
    await seedNote(db, { ownerId: bob.id });
    const before = await snapshot(db);
    const blocked = await del(app, alice.id, bob.id, await bodyFor(db, bob.id));
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe("sole_group_admin");
    expect(await snapshot(db)).toEqual(before);

    await db.update(groupMembers).set({ roleId: g.adminRoleId }).where(and(eq(groupMembers.groupId, g.id), eq(groupMembers.userId, carol.id)));
    expect((await del(app, alice.id, bob.id, await bodyFor(db, bob.id))).statusCode).toBe(204);
    expect(await db.select({ userId: groupMembers.userId }).from(groupMembers).where(eq(groupMembers.groupId, g.id))).toEqual([{ userId: carol.id }]);
    expect(await noteRow(db, gn.id)).toMatchObject({ groupId: g.id, ownerId: null, title: "Group plan" });
  });

  it("a note that reached the account after the preview (a group handed over to it) makes the request stale: 409 deletion_preview_stale", async () => {
    const { app, db, alice, bob, carol } = await scene();
    await seedNote(db, { ownerId: bob.id });
    const g = await seedGroup(db, "Handover", [{ userId: carol.id, role: "admin" }, { userId: bob.id, role: "admin" }]);
    const late = await seedNote(db, { groupId: g.id });
    const body = await bodyFor(db, bob.id);
    const handed = await inject(app, "DELETE", `/api/groups/${g.id}`, carol.id, { mode: "transfer", transferTo: bob.id });
    expect(handed.statusCode, handed.body).toBe(204);
    expect((await noteRow(db, late.id))!.ownerId).toBe(bob.id);

    const before = await snapshot(db);
    const res = await del(app, alice.id, bob.id, body);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("deletion_preview_stale");
    expect(await snapshot(db)).toEqual(before);
  });

  it("a missing or an unknown id in any of the three lists is 409 deletion_preview_stale and writes nothing", async () => {
    const { app, uploadsDir, db, alice, bob } = await scene();
    const n = await seedNote(db, { ownerId: bob.id });
    const f = await folderOf(db, bob.id, "Work");
    const item = await writeLibraryFile(db, uploadsDir, bob.id, 3);
    const full = await bodyFor(db, bob.id, { notes: [n.id] });
    const before = await snapshot(db);
    const variants: AccountDeletionBody[] = [
      { ...full, notes: { keep: [], delete: [] } },
      { ...full, notes: { ...full.notes, keep: [randomUUID()] } },
      { ...full, folders: { keep: [], delete: [] } },
      { ...full, folders: { keep: [f, randomUUID()], delete: [] } },
      { ...full, library: { keep: [], delete: [] } },
      { ...full, library: { keep: [item], delete: [randomUUID()] } },
    ];
    for (const payload of variants) {
      const res = await del(app, alice.id, bob.id, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(409);
      expect(res.json().error.code).toBe("deletion_preview_stale");
    }
    expect(await snapshot(db)).toEqual(before);
    expect(existsSync(uploadFilePath(uploadsDir, item))).toBe(true);
  });

  it("is atomic: a failure right before the account row goes leaves every row and file where it was", async () => {
    const failAt = vi.fn(async (point: GroupRacePoint) => {
      if (point === "user-delete-before-final") throw new Error("boom");
    });
    const { app, db, uploadsDir, alice, bob, carol } = await scene({ groupTestHook: failAt });
    const work = await folderOf(db, bob.id, "Work");
    const sub = await folderOf(db, bob.id, "Sub", work);
    const gone = await folderOf(db, bob.id, "Gone");
    const kept = await seedNote(db, { ownerId: bob.id }, { slug: "kept", publicToken: "tok-atomic", publicSlug: "pub" });
    await db.update(notes).set({ folderId: sub }).where(eq(notes.id, kept.id));
    const dropped = await seedNote(db, { ownerId: bob.id });
    await db.update(notes).set({ folderId: gone }).where(eq(notes.id, dropped.id));
    await seedShare(db, kept.id, carol.id, "viewer");
    await seedShare(db, kept.id, alice.id, "editor");
    const [tag] = await db.insert(tags).values({ ownerId: bob.id, name: "Idea", color: "blue" }).returning({ id: tags.id });
    await db.insert(noteTags).values({ noteId: kept.id, tagId: tag!.id });
    const keptUp = await seedUpload(db, uploadsDir, kept.id, bob.id);
    const droppedUp = await seedUpload(db, uploadsDir, dropped.id, bob.id);
    const keptItem = await writeLibraryFile(db, uploadsDir, bob.id, 5);
    const droppedItem = await writeLibraryFile(db, uploadsDir, bob.id, 6);
    await db.insert(spaceItems).values({ ownerId: bob.id, kind: "link", url: "https://example.com/a" });
    const before = await snapshot(db);

    const res = await del(app, alice.id, bob.id, await bodyFor(db, bob.id, { notes: [dropped.id], folders: [gone], library: [droppedItem] }));
    expect(res.statusCode).toBe(500);
    expect(failAt).toHaveBeenCalledWith("user-delete-before-final", {});
    expect(await snapshot(db)).toEqual(before);
    for (const id of [keptUp, droppedUp, keptItem, droppedItem]) expect(existsSync(uploadFilePath(uploadsDir, id)), id).toBe(true);
  });
});

describe("#73 account deletion: kept notes and folders go to the admin, under one new top folder", () => {
  it("a kept root note, a note in a kept folder and a note in a deleted folder all land under the top folder named after the person; kept folders keep their place under it", async () => {
    const { app, db, alice, bob } = await scene();
    const work = await folderOf(db, bob.id, "Work");
    const sub = await folderOf(db, bob.id, "Sub", work);
    const gone = await folderOf(db, bob.id, "Gone");
    const rescued = await folderOf(db, bob.id, "Rescued", gone);
    const clash = await folderOf(db, bob.id, "work", gone);
    const old = await folderOf(db, bob.id, "Old");
    const atRoot = await seedNote(db, { ownerId: bob.id });
    const inSub = await seedNote(db, { ownerId: bob.id });
    const inGone = await seedNote(db, { ownerId: bob.id });
    await db.update(notes).set({ folderId: sub }).where(eq(notes.id, inSub.id));
    await db.update(notes).set({ folderId: gone }).where(eq(notes.id, inGone.id));

    const res = await del(app, alice.id, bob.id, await bodyFor(db, bob.id, { folders: [gone, old] }));
    expect(res.statusCode, res.body).toBe(204);

    const mine = await db.select().from(folders).where(eq(folders.ownerId, alice.id));
    const roots = mine.filter(f => f.parentId === null);
    expect(roots.map(f => f.name)).toEqual(["Bob Quill"]);
    const top = roots[0]!;
    const placed = new Map(mine.map(f => [f.id, f]));
    expect(placed.get(work)).toMatchObject({ name: "Work", parentId: top.id });
    expect(placed.get(sub)).toMatchObject({ name: "Sub", parentId: work });
    expect(placed.get(rescued)).toMatchObject({ name: "Rescued", parentId: top.id });
    // Lifted next to the kept "Work", the same name case-insensitively, so it gets a suffix.
    expect(placed.get(clash)).toMatchObject({ name: "work (2)", parentId: top.id });
    expect(mine.map(f => f.id).sort()).toEqual([top.id, work, sub, rescued, clash].sort());
    expect(await db.select().from(folders).where(inArray(folders.id, [gone, old]))).toEqual([]);
    expect(await db.select().from(folders).where(eq(folders.ownerId, bob.id))).toEqual([]);
    expect(await noteRow(db, atRoot.id)).toMatchObject({ ownerId: alice.id, folderId: top.id });
    expect(await noteRow(db, inSub.id)).toMatchObject({ ownerId: alice.id, folderId: sub });
    expect(await noteRow(db, inGone.id)).toMatchObject({ ownerId: alice.id, folderId: top.id });

    const again = await person(db, "bob-other", { disabled: true, displayName: "Bob Quill" });
    const second = await seedNote(db, { ownerId: again.id });
    expect((await del(app, alice.id, again.id, await bodyFor(db, again.id))).statusCode).toBe(204);
    const [top2] = await db.select().from(folders).where(eq(folders.id, (await noteRow(db, second.id))!.folderId!));
    expect(top2).toMatchObject({ name: "Bob Quill (2)", parentId: null, ownerId: alice.id });
  });

  it("a display name with nothing usable in it names the top folder after the handle", async () => {
    const { app, db, alice } = await scene();
    const dave = await person(db, "dave", { disabled: true, displayName: " \u0007\u202e " });
    const n = await seedNote(db, { ownerId: dave.id });
    expect((await del(app, alice.id, dave.id, await bodyFor(db, dave.id))).statusCode).toBe(204);
    expect(await pathOf(db, (await noteRow(db, n.id))!.folderId)).toEqual(["dave"]);
  });

  it("with nothing kept no top folder is created", async () => {
    const { app, db, alice, bob } = await scene();
    await seedNote(db, { ownerId: bob.id });
    await folderOf(db, bob.id, "Work");
    expect((await del(app, alice.id, bob.id, await deleteAll(db, bob.id))).statusCode).toBe(204);
    expect(await db.select().from(folders)).toEqual([]);
  });

  it("kept trashed notes restore under the top folder: a deleted folder's path is rebuilt there, not merged into the admin's own folders", async () => {
    const { app, db, alice, bob } = await scene();
    const aliceWork = await folderOf(db, alice.id, "Work");
    const work = await folderOf(db, bob.id, "Work");
    const plans = await folderOf(db, bob.id, "Plans", work);
    const keptDir = await folderOf(db, bob.id, "Kept");
    const drafts = await folderOf(db, bob.id, "Drafts", keptDir);
    const inPlans = await seedNote(db, { ownerId: bob.id });
    const inDrafts = await seedNote(db, { ownerId: bob.id });
    const rootNoSnapshot = await seedNote(db, { ownerId: bob.id });
    const rootWithSnapshot = await seedNote(db, { ownerId: bob.id });
    const trash = (id: string, folderId: string | null, path: string[] | null) =>
      db.update(notes).set({ folderId, deletedAt: new Date(), deletedBy: bob.id, trashFolderPath: path }).where(eq(notes.id, id));
    await trash(inPlans.id, plans, ["Work", "Plans"]);
    await trash(inDrafts.id, drafts, ["Kept", "Drafts"]);
    await trash(rootNoSnapshot.id, null, null);
    // Its folder was deleted after it was trashed, so only the snapshot remembers where it was.
    await trash(rootWithSnapshot.id, null, ["Archive", "2024"]);
    const all = [inPlans.id, inDrafts.id, rootNoSnapshot.id, rootWithSnapshot.id];
    const trashedAt = new Map((await db.select({ id: notes.id, at: notes.deletedAt }).from(notes).where(inArray(notes.id, all))).map(r => [r.id, r.at]));

    const res = await del(app, alice.id, bob.id, await bodyFor(db, bob.id, { folders: [work, plans, drafts] }));
    expect(res.statusCode, res.body).toBe(204);
    const [top] = await db.select().from(folders).where(and(eq(folders.ownerId, alice.id), isNull(folders.parentId), eq(folders.name, "Bob Quill")));
    for (const id of all) {
      const row = (await noteRow(db, id))!;
      expect(row).toMatchObject({ ownerId: alice.id, deletedBy: null });
      expect(row.deletedAt).toEqual(trashedAt.get(id));
    }

    const restored = await inject(app, "POST", "/api/trash/restore", alice.id, { ids: all });
    expect(restored.statusCode, restored.body).toBe(200);
    expect(restored.json().skipped).toEqual([]);
    const folderOfNote = async (id: string) => (await noteRow(db, id))!.folderId;
    expect(await pathOf(db, await folderOfNote(inPlans.id))).toEqual(["Bob Quill", "Work", "Plans"]);
    expect(await pathOf(db, await folderOfNote(inDrafts.id))).toEqual(["Bob Quill", "Kept", "Drafts"]);
    expect((await db.select({ parentId: folders.parentId }).from(folders).where(eq(folders.id, (await folderOfNote(inDrafts.id))!)))[0]!.parentId).toBe(keptDir);
    expect(await folderOfNote(rootNoSnapshot.id)).toBe(top!.id);
    expect(await pathOf(db, await folderOfNote(rootWithSnapshot.id))).toEqual(["Bob Quill", "Archive", "2024"]);
    expect(await db.select().from(folders).where(eq(folders.parentId, aliceWork))).toEqual([]);
    expect(await db.select().from(notes).where(eq(notes.folderId, aliceWork))).toEqual([]);
  });

  it("each kept note: owner, slug, redirect, public link off, shares, tags, pending version state, versions and upload charges", async () => {
    const { app, db, uploadsDir, alice, bob, carol } = await scene();
    await seedNote(db, { ownerId: alice.id }, { slug: "plan" });
    const aliceOwn = await seedNote(db, { ownerId: alice.id }, { slug: "mine" });
    const [aliceIdea] = await db.insert(tags).values({ ownerId: alice.id, name: "idea", color: "green" }).returning({ id: tags.id });
    const plan = await seedNote(db, { ownerId: bob.id }, { slug: "plan", title: "Plan", publicToken: "tok-public-1", publicSlug: "pub" });
    await seedShare(db, plan.id, carol.id, "viewer");
    await seedShare(db, plan.id, alice.id, "editor");
    const [idea, fresh] = await db.insert(tags).values([{ ownerId: bob.id, name: "Idea", color: "blue" }, { ownerId: bob.id, name: "Fresh", color: "red" }]).returning({ id: tags.id });
    await db.insert(noteTags).values([{ noteId: plan.id, tagId: idea!.id }, { noteId: plan.id, tagId: fresh!.id }]);
    await db.update(notes).set({ versionPendingAt: new Date(), versionPendingEditors: [{ user_id: bob.id, agent_label: null }] }).where(eq(notes.id, plan.id));
    const [version] = await db.insert(noteVersions).values({ noteId: plan.id, seq: 1, ydoc: Buffer.from([0]), kind: "manual", editors: [{ user_id: bob.id, agent_label: null }] }).returning({ id: noteVersions.id });
    const upBob = await seedUpload(db, uploadsDir, plan.id, bob.id);
    const upCarol = await seedUpload(db, uploadsDir, plan.id, carol.id);
    const upOnAlice = await seedUpload(db, uploadsDir, aliceOwn.id, bob.id);
    await db.update(uploads).set({ chargedToId: bob.id }).where(inArray(uploads.id, [upBob, upOnAlice]));
    await db.update(uploads).set({ chargedToId: carol.id }).where(eq(uploads.id, upCarol));

    expect((await del(app, alice.id, bob.id, await bodyFor(db, bob.id))).statusCode).toBe(204);

    const moved = (await noteRow(db, plan.id))!;
    expect(moved).toMatchObject({ ownerId: alice.id, prevSlug: null, publicToken: null, publicSlug: null, versionPendingAt: null, versionPendingEditors: [] });
    expect(moved.slug).not.toBe("plan");
    expect(moved.slug.startsWith("plan")).toBe(true);
    const [redirect] = await db.select().from(noteRedirects).where(eq(noteRedirects.oldPath, `/n/${bob.handle}/plan`));
    expect(redirect?.noteId).toBe(plan.id);
    expect(await db.select({ userId: noteShares.userId, role: noteShares.role }).from(noteShares).where(eq(noteShares.noteId, plan.id))).toEqual([{ userId: carol.id, role: "viewer" }]);
    const carried = await db.select({ id: tags.id, name: tags.name, owner: tags.ownerId }).from(noteTags).innerJoin(tags, eq(tags.id, noteTags.tagId)).where(eq(noteTags.noteId, plan.id)).orderBy(asc(tags.nameKey));
    expect(carried.map(t => [t.name, t.owner])).toEqual([["Fresh", alice.id], ["idea", alice.id]]);
    expect(carried[1]!.id).toBe(aliceIdea!.id);
    expect(await db.select().from(tags).where(eq(tags.ownerId, bob.id))).toEqual([]);
    expect(await db.select({ id: noteVersions.id }).from(noteVersions).where(eq(noteVersions.noteId, plan.id))).toEqual([{ id: version!.id }]);
    const charged = new Map((await db.select({ id: uploads.id, to: uploads.chargedToId }).from(uploads)).map(u => [u.id, u.to]));
    expect(charged.get(upBob)).toBeNull();
    expect(charged.get(upCarol)).toBe(carol.id);
    // Bob's upload as an editor on a note alice already owned: not re-charged to her.
    expect(charged.get(upOnAlice)).toBeNull();
    for (const id of [upBob, upCarol, upOnAlice]) expect(existsSync(uploadFilePath(uploadsDir, id))).toBe(true);
  });
});

describe("#73 account deletion: library items, one by one", () => {
  it("kept items move to the admin (a same-URL link merges into hers); a deleted file's row, file and every reference to it go", async () => {
    const { app, db, uploadsDir, alice, bob, carol } = await scene();
    const keepFile = await writeLibraryFile(db, uploadsDir, bob.id, 4, "keep.txt");
    const dropFile = await writeLibraryFile(db, uploadsDir, bob.id, 5, "drop.txt");
    const [keepLink, dupLink, dropLink] = await db
      .insert(spaceItems)
      .values([
        { ownerId: bob.id, kind: "link", url: "https://example.com/only" },
        { ownerId: bob.id, kind: "link", url: "https://example.com/dup" },
        { ownerId: bob.id, kind: "link", url: "https://example.com/drop" },
      ])
      .returning({ id: spaceItems.id });
    const [aliceDup] = await db.insert(spaceItems).values({ ownerId: alice.id, kind: "link", url: "https://example.com/dup" }).returning({ id: spaceItems.id });
    const bobNote = await seedNote(db, { ownerId: bob.id });
    const carolNote = await seedNote(db, { ownerId: carol.id });
    await db.insert(noteReferences).values([
      { noteId: bobNote.id, targetItemId: dupLink!.id }, { noteId: bobNote.id, targetItemId: dropFile },
      { noteId: carolNote.id, targetItemId: dropFile }, { noteId: carolNote.id, targetItemId: keepFile }, { noteId: carolNote.id, targetItemId: dropLink!.id },
    ]);

    const res = await del(app, alice.id, bob.id, await bodyFor(db, bob.id, { library: [dropFile, dropLink!.id] }));
    expect(res.statusCode, res.body).toBe(204);
    const hers = await db.select({ id: spaceItems.id }).from(spaceItems).where(eq(spaceItems.ownerId, alice.id));
    expect(hers.map(i => i.id).sort()).toEqual([keepFile, keepLink!.id, aliceDup!.id].sort());
    expect(await db.select().from(spaceItems).where(inArray(spaceItems.id, [dropFile, dropLink!.id, dupLink!.id]))).toEqual([]);
    expect(existsSync(uploadFilePath(uploadsDir, keepFile))).toBe(true);
    expect(existsSync(uploadFilePath(uploadsDir, dropFile))).toBe(false);
    const refsOf = async (noteId: string) => (await db.select({ t: noteReferences.targetItemId }).from(noteReferences).where(eq(noteReferences.noteId, noteId))).map(r => r.t);
    expect(await refsOf(bobNote.id)).toEqual([aliceDup!.id]);
    expect(await refsOf(carolNote.id)).toEqual([keepFile]);
  });

  it("a list longer than the bind-parameter limit goes through: 65,536 library items to delete, next to 2,000 kept notes", async () => {
    const { db, alice, bob } = await scene();
    const items = 65_536;
    const kept = 2_000;
    await db.execute(sql`insert into notes (owner_id, title, slug) select ${bob.id}::uuid, 'n', 'n-' || g from generate_series(1, ${kept}) g`);
    await db.execute(sql`insert into space_items (owner_id, kind, url) select ${bob.id}::uuid, 'link', 'https://example.com/' || g from generate_series(1, ${items}) g`);
    const body = await bodyFor(db, bob.id);
    expect(body.library.keep).toHaveLength(items);
    const out = await db.transaction(tx =>
      deleteUserInTx(tx, { targetId: bob.id, by: alice.id, notes: body.notes, folders: body.folders, library: { keep: [], delete: body.library.keep }, lockTimeoutMs: 5000 }),
    );
    expect(out.keptNoteIds).toHaveLength(kept);
    expect(out.library).toEqual({ kept: 0, deleted: items });
    const [owned] = await db.select({ n: sql<number>`count(*)::int` }).from(notes).where(eq(notes.ownerId, alice.id));
    expect(owned!.n).toBe(kept);
    expect(await db.select().from(spaceItems)).toEqual([]);
    expect(await db.select().from(users).where(eq(users.id, bob.id))).toEqual([]);
  }, 300_000);
});

describe("#73 account deletion: deleted notes", () => {
  it("are purged, not trashed: rows, files and comments go; only the live ones get a collaboration gate", async () => {
    const hooks = spyCollabHooks();
    const { app, db, uploadsDir, alice, bob, carol } = await scene({ hooks });
    const keep = await seedNote(db, { ownerId: bob.id });
    const drop = await seedNote(db, { ownerId: bob.id });
    const dropTrashed = await seedNote(db, { ownerId: bob.id });
    await db.update(notes).set({ deletedAt: new Date(), deletedBy: bob.id, trashFolderPath: [] }).where(eq(notes.id, dropTrashed.id));
    await seedShare(db, drop.id, carol.id, "editor");
    const [comment] = await db.insert(noteComments).values({ noteId: drop.id, authorId: carol.id, body: "on a dropped note" }).returning({ id: noteComments.id });
    const dropUp = await seedUpload(db, uploadsDir, drop.id, bob.id);
    const dropTrashedUp = await seedUpload(db, uploadsDir, dropTrashed.id, bob.id);
    const keepUp = await seedUpload(db, uploadsDir, keep.id, bob.id);
    const carolNote = await seedNote(db, { ownerId: carol.id });
    await db.insert(noteReferences).values([{ noteId: carolNote.id, targetNoteId: drop.id }, { noteId: carolNote.id, targetNoteId: keep.id }]);

    const res = await del(app, alice.id, bob.id, await bodyFor(db, bob.id, { notes: [drop.id, dropTrashed.id] }));
    expect(res.statusCode).toBe(204);
    expect(await db.select().from(notes).where(inArray(notes.id, [drop.id, dropTrashed.id]))).toEqual([]);
    expect(await db.select().from(noteComments).where(eq(noteComments.id, comment!.id))).toEqual([]);
    expect(await db.select().from(uploads).where(inArray(uploads.id, [dropUp, dropTrashedUp]))).toEqual([]);
    expect(existsSync(uploadFilePath(uploadsDir, dropUp))).toBe(false);
    expect(existsSync(uploadFilePath(uploadsDir, dropTrashedUp))).toBe(false);
    expect(existsSync(uploadFilePath(uploadsDir, keepUp))).toBe(true);
    expect((await db.select({ t: noteReferences.targetNoteId }).from(noteReferences).where(eq(noteReferences.noteId, carolNote.id))).map(r => r.t)).toEqual([keep.id]);
    for (const u of [alice, carol]) {
      const trash = await inject(app, "GET", "/api/trash", u.id);
      expect(trash.statusCode).toBe(200);
      expect(trash.body).not.toContain(drop.id);
      expect(trash.body).not.toContain(dropTrashed.id);
    }
    expect(hooks.beforeNoteDeleted).toHaveBeenCalledTimes(1);
    expect(hooks.beforeNoteDeleted).toHaveBeenCalledWith(drop.id);
  });
});

describe("#73 account deletion: what the person leaves on notes that stay", () => {
  it("comments, AI edits (with others' reverts of them) and reference changes stay with no author, and no reader shows the person's name, handle or e-mail", async () => {
    const { app, db } = await buildCollabTestApp();
    const alice = await person(db, "alice", { isAdmin: true });
    const bob = await person(db, "bob-quill", { disabled: true, displayName: "Bob Quill" });
    const carol = await person(db, "carol");
    const g = await seedGroup(db, "Team", [{ userId: carol.id, role: "admin" }, { userId: bob.id, role: "member" }]);
    const groupNote = await seedNote(db, { groupId: g.id }, { title: "Group plan" });
    const trashedByBob = await seedNote(db, { groupId: g.id }, { title: "Old plan" });
    await db.update(notes).set({ deletedAt: new Date(), deletedBy: bob.id, trashFolderPath: [] }).where(eq(notes.id, trashedByBob.id));
    const carolNote = await seedNote(db, { ownerId: carol.id }, { title: "Carol's" });
    await seedShare(db, carolNote.id, bob.id, "editor");
    const minuteAgo = new Date(Date.now() - 60_000);
    const [onGroup, onCarol] = await db
      .insert(noteComments)
      // Older than the agent read lag, so read_comments lists them.
      .values([{ noteId: groupNote.id, authorId: bob.id, body: "from the group", createdAt: minuteAgo }, { noteId: carolNote.id, authorId: bob.id, body: "hi @carol", createdAt: minuteAgo }])
      .returning({ id: noteComments.id });
    await db.insert(notifications).values({ userId: carol.id, kind: "mention", noteId: carolNote.id, commentId: onCarol!.id, actorId: bob.id });
    const [edit] = await db.insert(noteAiEdits).values({ noteId: groupNote.id, userId: bob.id, agentLabel: "claude", op: "append" }).returning({ id: noteAiEdits.id });
    const [revert] = await db.insert(noteAiEdits).values({ noteId: groupNote.id, userId: carol.id, op: "revert", revertOf: edit!.id }).returning({ id: noteAiEdits.id });
    const target = await seedNote(db, { groupId: g.id });
    const [event] = await db
      .insert(noteReferenceEvents)
      .values({ noteId: groupNote.id, userId: bob.id, agentLabel: "claude", action: "add", source: "mcp", targetKind: "note", targetId: target.id })
      .returning({ id: noteReferenceEvents.id });
    await db.insert(noteVersions).values({ noteId: groupNote.id, seq: 1, ydoc: Buffer.from([0]), kind: "manual", editors: [{ user_id: bob.id, agent_label: null }] });
    const groupNoteBefore = await noteRow(db, groupNote.id);

    expect((await del(app, alice.id, bob.id, await bodyFor(db, bob.id))).statusCode).toBe(204);

    expect(byId(await db.select({ id: noteComments.id, a: noteComments.authorId }).from(noteComments))).toEqual(byId([{ id: onGroup!.id, a: null }, { id: onCarol!.id, a: null }]));
    expect(byId(await db.select({ id: noteAiEdits.id, u: noteAiEdits.userId, of: noteAiEdits.revertOf }).from(noteAiEdits)))
      .toEqual(byId([{ id: edit!.id, u: null, of: null }, { id: revert!.id, u: carol.id, of: edit!.id }]));
    expect(await db.select({ id: noteReferenceEvents.id, u: noteReferenceEvents.userId }).from(noteReferenceEvents)).toEqual([{ id: event!.id, u: null }]);
    expect(await noteRow(db, groupNote.id)).toEqual(groupNoteBefore);
    expect((await noteRow(db, trashedByBob.id))!.deletedBy).toBeNull();
    // Notifications the person caused go with the account.
    expect(await db.select().from(notifications)).toEqual([]);

    const { token } = await seedTokenForUser(db, carol.id, "notes:read");
    const readers = {
      groupComments: await inject(app, "GET", `/api/notes/${groupNote.id}/comments`, carol.id),
      carolComments: await inject(app, "GET", `/api/notes/${carolNote.id}/comments`, carol.id),
      edits: await app.inject({ method: "GET", url: `/api/notes/${groupNote.id}/edits`, headers: bearer(token) }),
      referenceLog: await inject(app, "GET", `/api/notes/${groupNote.id}/references/events`, carol.id),
      trash: await inject(app, "GET", "/api/trash", carol.id),
      mcpCarol: await mcpPost(app, rpc("tools/call", { name: "read_comments", arguments: { note_id: carolNote.id } }), { token }),
      mcpGroup: await mcpPost(app, rpc("tools/call", { name: "read_comments", arguments: { note_id: groupNote.id } }), { token }),
    };
    // Version editors keep the id (the versions API names no one for it), so only the name, handle and e-mail are checked there.
    const versions = await inject(app, "GET", `/api/notes/${groupNote.id}/versions`, carol.id);
    for (const [name, res] of [...Object.entries(readers), ["versions", versions] as const]) {
      expect(res.statusCode, `${name}: ${res.body}`).toBe(200);
      for (const trace of [bob.handle, bob.displayName, bob.email]) expect(res.body, name).not.toContain(trace);
    }
    for (const [name, res] of Object.entries(readers)) expect(res.body, name).not.toContain(bob.id);
    expect(readers.groupComments.body).toContain(onGroup!.id);
    expect(readers.carolComments.body).toContain(onCarol!.id);
    expect(readers.edits.body).toContain(edit!.id);
    expect(readers.referenceLog.body).toContain(event!.id);
    expect(readers.trash.body).toContain(trashedByBob.id);
    expect(readers.mcpCarol.body).toContain("hi @carol");
    expect(readers.mcpGroup.body).toContain("from the group");
  });

  it("everything else bound to the person goes: shares to them, memberships, tokens, sessions, favourites, mentions, notifications to them or caused by them, AI chats and actions, profile pictures", async () => {
    const { app, db, uploadsDir, alice, bob, carol } = await scene();
    const g = await seedGroup(db, "G", [{ userId: carol.id, role: "admin" }, { userId: bob.id, role: "member" }]);
    const groupNote = await seedNote(db, { groupId: g.id });
    const theirs = await seedNote(db, { ownerId: carol.id });
    await seedShare(db, theirs.id, bob.id, "editor");
    await db.insert(noteFavorites).values({ userId: bob.id, noteId: theirs.id });
    const [byCarol] = await db.insert(noteComments).values({ noteId: theirs.id, authorId: carol.id, body: "ping @bob-quill" }).returning({ id: noteComments.id });
    await db.insert(noteCommentMentions).values({ commentId: byCarol!.id, userId: bob.id, start: 5, length: 10 });
    const [byBob] = await db.insert(noteComments).values({ noteId: theirs.id, authorId: bob.id, body: "hello" }).returning({ id: noteComments.id });
    await db.insert(notifications).values([
      { userId: bob.id, kind: "mention", noteId: theirs.id, commentId: byCarol!.id, actorId: carol.id },
      { userId: carol.id, kind: "reply", noteId: theirs.id, commentId: byBob!.id, actorId: bob.id },
    ]);
    await db.insert(notificationSeen).values({ userId: bob.id, seenAt: new Date() });
    await db.insert(apiTokens).values({ userId: bob.id, kind: "pat", name: "t", scope: "notes:read", accessTokenHash: "tok-cleanup" });
    await db.insert(sessions).values({ userId: bob.id, expiresAt: new Date(Date.now() + 1e6) });
    await db.insert(aiConversations).values({ userId: bob.id });
    await db.insert(personalAiActions).values({ userId: bob.id, name: "Shorten", instruction: "Make it shorter.", position: 0 });
    const original = await seedUpload(db, uploadsDir, theirs.id, bob.id);
    // An avatar original is a file in the uploads dir named by `original_file`, not an `uploads` row.
    const [avatar] = await db
      .insert(userAvatars)
      .values({ userId: bob.id, source: "upload", originalFile: original, originalSha256: Buffer.alloc(32), originalMime: "image/png", originalSize: 4, displayData: Buffer.from([1, 2, 3]), displayMime: "image/png", displaySize: 3, isCurrent: true })
      .returning({ id: userAvatars.id });
    await db.delete(uploads).where(eq(uploads.id, original));

    expect((await del(app, alice.id, bob.id, await bodyFor(db, bob.id))).statusCode).toBe(204);
    for (const [name, rows] of Object.entries({
      shares: await db.select().from(noteShares).where(eq(noteShares.userId, bob.id)),
      members: await db.select().from(groupMembers).where(eq(groupMembers.userId, bob.id)),
      tokens: await db.select().from(apiTokens).where(eq(apiTokens.userId, bob.id)),
      sessions: await db.select().from(sessions).where(eq(sessions.userId, bob.id)),
      favorites: await db.select().from(noteFavorites).where(eq(noteFavorites.userId, bob.id)),
      mentions: await db.select().from(noteCommentMentions),
      notifications: await db.select().from(notifications),
      seen: await db.select().from(notificationSeen).where(eq(notificationSeen.userId, bob.id)),
      chats: await db.select().from(aiConversations),
      actions: await db.select().from(personalAiActions),
      avatars: await db.select().from(userAvatars).where(eq(userAvatars.id, avatar!.id)),
      user: await db.select().from(users).where(eq(users.id, bob.id)),
    })) expect(rows, name).toEqual([]);
    expect(existsSync(uploadFilePath(uploadsDir, original))).toBe(false);
    // The person's comments stay with no author; the mention text in someone else's comment stays as written.
    expect(byId(await db.select({ id: noteComments.id, a: noteComments.authorId, body: noteComments.body }).from(noteComments)))
      .toEqual(byId([{ id: byBob!.id, a: null, body: "hello" }, { id: byCarol!.id, a: carol.id, body: "ping @bob-quill" }]));
    expect(await noteRow(db, groupNote.id)).toMatchObject({ groupId: g.id });
    expect(await noteRow(db, theirs.id)).toMatchObject({ ownerId: carol.id });
    expect(await db.select({ id: groups.id }).from(groups)).toEqual([{ id: g.id }]);
  });

  it("the handle stays reserved and the e-mail becomes free: an account made with it again starts empty", async () => {
    const { app, db, alice, bob, carol } = await scene();
    await db.insert(handles).values({ handle: bob.handle, userId: bob.id, state: "live" });
    const n = await seedNote(db, { ownerId: carol.id });
    await seedShare(db, n.id, bob.id, "editor");
    const g = await seedGroup(db, "G", [{ userId: carol.id, role: "admin" }, { userId: bob.id, role: "member" }]);
    expect((await del(app, alice.id, bob.id, await bodyFor(db, bob.id))).statusCode).toBe(204);
    expect(await db.select({ userId: handles.userId }).from(handles).where(eq(handles.handle, bob.handle))).toEqual([{ userId: bob.id }]);

    const [again] = await db.insert(users).values({ email: bob.email, handle: "bob-again", displayName: "Bob" }).returning({ id: users.id });
    expect(again!.id).not.toBe(bob.id);
    expect(await db.select().from(notes).where(eq(notes.ownerId, again!.id))).toEqual([]);
    expect(await db.select().from(noteShares).where(eq(noteShares.userId, again!.id))).toEqual([]);
    expect(await db.select().from(groupMembers).where(and(eq(groupMembers.groupId, g.id), eq(groupMembers.userId, again!.id)))).toEqual([]);
  });
});

describe("#73 account deletion: the admin's storage limit", () => {
  it("never refuses: the admin's usage becomes hers plus exactly the kept bytes, over her limit; she then can't add attachments or library files but can still edit text", async () => {
    const { app, db, uploadsDir } = await buildCollabTestApp();
    const alice = await person(db, "alice", { isAdmin: true });
    const bob = await person(db, "bob-quill", { disabled: true, displayName: "Bob Quill" });
    const aliceNote = await seedNote(db, { ownerId: alice.id });
    await seedAttachment(db, uploadsDir, aliceNote.id, alice.id, 100);
    const kept = await seedNote(db, { ownerId: bob.id });
    const dropped = await seedNote(db, { ownerId: bob.id });
    await seedAttachment(db, uploadsDir, kept.id, bob.id, 1000);
    await seedAttachment(db, uploadsDir, dropped.id, bob.id, 5000);
    await writeLibraryFile(db, uploadsDir, bob.id, 300);
    const droppedFile = await writeLibraryFile(db, uploadsDir, bob.id, 7000);
    await giveUserQuota(db, alice.id, 600);
    expect((await readSpaceUsage(db, { kind: "user", id: alice.id }))!.usedBytes).toBe(100);

    const res = await del(app, alice.id, bob.id, await bodyFor(db, bob.id, { notes: [dropped.id], library: [droppedFile] }));
    expect(res.statusCode, res.body).toBe(204);
    const usage = (await readSpaceUsage(db, { kind: "user", id: alice.id }))!;
    expect(usage.usedBytes).toBe(100 + 1000 + 300);
    expect(usage.usedBytes).toBeGreaterThan(usage.quotaBytes!);

    const toNote = await upload(app, aliceNote.id, alice.id, 20);
    expect(toNote.statusCode, toNote.body).toBe(409);
    expect(toNote.json().error.code).toBe("storage_quota_exceeded");
    const toLibrary = await app.inject({
      method: "POST",
      url: "/api/spaces/me/items/files",
      payload: multipartFile(pngOf(20)),
      headers: { "content-type": `multipart/form-data; boundary=${QUOTA_BOUNDARY}` },
      cookies: await cookieOf(alice.id),
    });
    expect(toLibrary.statusCode, toLibrary.body).toBe(409);
    expect(toLibrary.json().error.code).toBe("storage_quota_exceeded");
    const { token } = await seedTokenForUser(db, alice.id);
    const edited = await app.inject({ method: "POST", url: `/api/notes/${kept.id}/edits`, headers: bearer(token), payload: { op: "append", markdown: "still editable" } });
    expect(edited.statusCode, edited.body).toBe(201);

    // Already over her limit, she still takes over the next account's kept notes.
    const dave = await person(db, "dave", { disabled: true });
    const daveNote = await seedNote(db, { ownerId: dave.id });
    await seedAttachment(db, uploadsDir, daveNote.id, dave.id, 50);
    expect((await del(app, alice.id, dave.id, await bodyFor(db, dave.id))).statusCode).toBe(204);
    expect((await readSpaceUsage(db, { kind: "user", id: alice.id }))!.usedBytes).toBe(100 + 1000 + 300 + 50);
    expect((await upload(app, aliceNote.id, alice.id, 20)).statusCode).toBe(409);
  });
});

describe("#73 account deletion: the route", () => {
  const ID_A = "00000000-0000-4000-8000-00000000000a";
  const ID_B = "00000000-0000-4000-8000-00000000000b";
  const empty = { keep: [], delete: [] };

  /** The collaboration gates the route opens, each with a spy on its release. */
  function gateSpies(hooks: ReturnType<typeof spyCollabHooks>) {
    const opened = new Map<string, ReturnType<typeof vi.fn>>();
    hooks.beforeNoteDeleted.mockImplementation(async (...args: unknown[]) => {
      const noteId = args[0] as string;
      const release = opened.get(noteId) ?? vi.fn();
      opened.set(noteId, release);
      return { release };
    });
    return opened;
  }

  it("a body that is not exactly the shared shape is 400 invalid_body before any gate is opened or row written", async () => {
    const hooks = spyCollabHooks();
    const opened = gateSpies(hooks);
    const { app, db, alice, bob } = await scene({ hooks });
    const n = await seedNote(db, { ownerId: bob.id });
    const before = await snapshot(db);
    const bad: unknown[] = [
      undefined,
      {},
      { notes: { keep: [n.id], delete: [] } },
      { notes: empty, folders: empty, library: empty, transferTo: alice.id },
      { notes: { keep: [n.id], delete: [], extra: [] }, folders: empty, library: empty },
      { notes: { keep: [], delete: [n.id], }, folders: { keep: [] }, library: empty },
      { notes: { keep: ["not-a-uuid"], delete: [n.id] }, folders: empty, library: empty },
      { notes: { keep: [], delete: [n.id, n.id] }, folders: empty, library: empty },
      { notes: { keep: [n.id, n.id.toUpperCase()], delete: [] }, folders: empty, library: empty },
      { notes: { keep: [n.id], delete: [n.id.toUpperCase()] }, folders: empty, library: empty },
      { notes: empty, folders: { keep: [ID_A], delete: [ID_A] }, library: empty },
      { notes: empty, folders: empty, library: { keep: [ID_B, ID_B], delete: [] } },
      { notes: { keep: [n.id, 5], delete: [] }, folders: empty, library: empty },
      { default: "delete", notes: { default: "keep", overrides: {} }, folders: empty, library: empty },
    ];
    for (const payload of bad) {
      const res = await del(app, alice.id, bob.id, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json().error.code, JSON.stringify(payload)).toBe("invalid_body");
    }
    expect(hooks.beforeNoteDeleted).not.toHaveBeenCalled();
    expect(opened.size).toBe(0);
    expect(await snapshot(db)).toEqual(before);
  });

  it("a body of two MiB (the default limit is one) is read, one over four MiB is 413, and nothing is written either way", async () => {
    const { app, db, alice, bob } = await scene();
    await seedNote(db, { ownerId: bob.id });
    const before = await snapshot(db);
    const ids = Array.from({ length: 50_000 }, () => randomUUID());
    const big = await del(app, alice.id, bob.id, { notes: { keep: ids, delete: [] }, folders: empty, library: empty });
    expect(big.statusCode, big.body.slice(0, 200)).toBe(409);
    expect(big.json().error.code).toBe("deletion_preview_stale");
    const res = await del(app, alice.id, bob.id, { notes: { keep: ["x".repeat(4 * 1024 * 1024)], delete: [] }, folders: empty, library: empty });
    expect(res.statusCode).toBe(413);
    expect(await snapshot(db)).toEqual(before);
  });

  it("uppercase ids are accepted", async () => {
    const { app, db, alice, bob } = await scene();
    const keep = await seedNote(db, { ownerId: bob.id });
    const drop = await seedNote(db, { ownerId: bob.id });
    await folderOf(db, bob.id, "Work");
    const up = (c: { keep: string[]; delete: string[] }) => ({ keep: c.keep.map(i => i.toUpperCase()), delete: c.delete.map(i => i.toUpperCase()) });
    const body = await bodyFor(db, bob.id, { notes: [drop.id] });
    const res = await del(app, alice.id, bob.id.toUpperCase(), { notes: up(body.notes), folders: up(body.folders), library: up(body.library) });
    expect(res.statusCode, res.body).toBe(204);
    expect((await noteRow(db, keep.id))!.ownerId).toBe(alice.id);
    expect(await noteRow(db, drop.id)).toBeUndefined();
    expect(await db.select().from(users).where(eq(users.id, bob.id))).toEqual([]);
  });

  it("gates only the target's live notes named in notes.delete: another person's open note in that list is 409 stale and its gate is never opened", async () => {
    const hooks = spyCollabHooks();
    const opened = gateSpies(hooks);
    const { app, db, alice, bob, carol } = await scene({ hooks });
    const mine = await seedNote(db, { ownerId: bob.id });
    await seedNote(db, { ownerId: bob.id });
    const trashed = await seedNote(db, { ownerId: bob.id });
    await db.update(notes).set({ deletedAt: new Date(), trashFolderPath: [] }).where(eq(notes.id, trashed.id));
    const carols = await seedNote(db, { ownerId: carol.id });
    const full = await bodyFor(db, bob.id, { notes: [mine.id, trashed.id] });
    const before = await snapshot(db);

    const res = await del(app, alice.id, bob.id, { ...full, notes: { keep: full.notes.keep, delete: [...full.notes.delete, carols.id] } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("deletion_preview_stale");
    expect([...opened.keys()]).toEqual([mine.id]);
    expect(await snapshot(db)).toEqual(before);
  });

  it("every refusal and failure after the gates opened releases them, and a success leaves the deleted notes' gates closed", async () => {
    let boom = false;
    const hooks = spyCollabHooks();
    const opened = gateSpies(hooks);
    const { app, db, alice, bob, carol } = await scene({
      hooks,
      groupTestHook: async point => {
        if (point === "user-delete-before-final" && boom) throw new Error("boom");
      },
    });
    const drop = await seedNote(db, { ownerId: bob.id });
    const keep = await seedNote(db, { ownerId: bob.id });
    const g = await seedGroup(db, "Team", [{ userId: bob.id, role: "admin" }, { userId: carol.id, role: "member" }]);
    const body = await bodyFor(db, bob.id, { notes: [drop.id] });

    const sole = await del(app, alice.id, bob.id, body);
    expect(sole.json().error.code).toBe("sole_group_admin");
    expect(opened.get(drop.id)).toHaveBeenCalledTimes(1);

    await db.update(groupMembers).set({ roleId: g.adminRoleId }).where(and(eq(groupMembers.groupId, g.id), eq(groupMembers.userId, carol.id)));
    const stale = await del(app, alice.id, bob.id, { ...body, notes: { keep: [], delete: [drop.id] } });
    expect(stale.json().error.code).toBe("deletion_preview_stale");
    expect(opened.get(drop.id)).toHaveBeenCalledTimes(2);

    boom = true;
    const failed = await del(app, alice.id, bob.id, body);
    expect(failed.statusCode).toBe(500);
    expect(opened.get(drop.id)).toHaveBeenCalledTimes(3);

    boom = false;
    const done = await del(app, alice.id, bob.id, body);
    expect(done.statusCode, done.body).toBe(204);
    expect(opened.get(drop.id)).toHaveBeenCalledTimes(3);
    expect(opened.has(keep.id)).toBe(false);
  });

  it("a gate that fails to open is a 500 and releases the gates that did open; nothing is written", async () => {
    const hooks = spyCollabHooks();
    const opened = gateSpies(hooks);
    const { app, db, alice, bob } = await scene({ hooks });
    const a = await seedNote(db, { ownerId: bob.id });
    const b = await seedNote(db, { ownerId: bob.id });
    const impl = hooks.beforeNoteDeleted.getMockImplementation()!;
    hooks.beforeNoteDeleted.mockImplementation(async (...args: unknown[]) => {
      if (args[0] === b.id) throw new Error("gate failed");
      return impl(...(args as []));
    });
    const before = await snapshot(db);
    const res = await del(app, alice.id, bob.id, await bodyFor(db, bob.id, { notes: [a.id, b.id] }));
    expect(res.statusCode).toBe(500);
    expect(opened.get(a.id)).toHaveBeenCalledTimes(1);
    expect(await snapshot(db)).toEqual(before);
  });

  it("an account re-enabled after the preview was read is 409 user_not_disabled before any gate is opened: nobody on its notes is taken out or told they were deleted", async () => {
    const hooks = spyCollabHooks();
    const opened = gateSpies(hooks);
    const { app, db, alice, bob } = await scene({ hooks });
    const drop = await seedNote(db, { ownerId: bob.id });
    const preview = await app.inject({ method: "GET", url: `/api/admin/users/${bob.id}/deletion`, cookies: await cookieOf(alice.id) });
    expect(preview.statusCode, preview.body).toBe(200);
    const listed = (preview.json() as { notes: { id: string }[] }).notes.map(n => n.id);
    expect(listed).toEqual([drop.id]);
    const enabled = await app.inject({ method: "POST", url: `/api/admin/users/${bob.id}/enable`, cookies: await cookieOf(alice.id) });
    expect(enabled.statusCode).toBe(204);
    const before = await snapshot(db);

    const res = await del(app, alice.id, bob.id, { notes: { keep: [], delete: listed }, folders: empty, library: empty });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({ code: "user_not_disabled", message: "Disable the account before deleting it." });
    expect(hooks.beforeNoteDeleted).not.toHaveBeenCalled();
    expect(opened.size).toBe(0);
    expect(hooks.onUserRevoked).not.toHaveBeenCalled();
    expect(await snapshot(db)).toEqual(before);
  });

  it("a retryable database failure is 409 server_busy; a reference collision from the link merge too", async () => {
    let fail: unknown = null;
    const { app, db, alice, bob } = await scene({
      groupTestHook: async point => {
        if (point === "user-delete-before-final" && fail) throw fail;
      },
    });
    await seedNote(db, { ownerId: bob.id });
    const before = await snapshot(db);
    for (const err of [
      Object.assign(new Error("deadlock"), { code: "40P01" }),
      Object.assign(new Error("lock timeout"), { code: "55P03" }),
      Object.assign(new Error("duplicate"), { code: "23505", constraint: "note_references_note_target_item_idx" }),
    ]) {
      fail = err;
      const res = await del(app, alice.id, bob.id, await bodyFor(db, bob.id));
      expect(res.statusCode, String((err as { code: string }).code)).toBe(409);
      expect(res.json().error.code).toBe("server_busy");
    }
    fail = Object.assign(new Error("another duplicate"), { code: "23505", constraint: "some_other_idx" });
    expect((await del(app, alice.id, bob.id, await bodyFor(db, bob.id))).statusCode).toBe(500);
    fail = Object.assign(new Error("another reference"), { code: "23503", constraint: "some_other_fk" });
    expect((await del(app, alice.id, bob.id, await bodyFor(db, bob.id))).statusCode).toBe(500);
    expect(await snapshot(db)).toEqual(before);
  });

  it("a note that reaches the account while the transaction runs fails the last statement with a foreign-key error, which is 409 deletion_preview_stale and releases the gates", async () => {
    const hooks = spyCollabHooks();
    const opened = gateSpies(hooks);
    const arrived: { db?: Db; bobId?: string; noteId?: string } = {};
    const { app, db, alice, bob } = await scene({
      hooks,
      groupTestHook: async point => {
        if (point === "user-delete-before-final") arrived.noteId = (await seedNote(arrived.db!, { ownerId: arrived.bobId! })).id;
      },
    });
    arrived.db = db;
    arrived.bobId = bob.id;
    const drop = await seedNote(db, { ownerId: bob.id });
    const res = await del(app, alice.id, bob.id, await bodyFor(db, bob.id, { notes: [drop.id] }));
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.code).toBe("deletion_preview_stale");
    expect(arrived.noteId).toBeDefined();
    expect(opened.get(drop.id)).toHaveBeenCalledTimes(1);
    expect((await db.select({ id: users.id }).from(users).where(eq(users.id, bob.id)))).toHaveLength(1);
    expect((await noteRow(db, drop.id))!.ownerId).toBe(bob.id);
    expect((await noteRow(db, arrived.noteId!))!.ownerId).toBe(bob.id);
  });

  it("after the commit: the admin is told about the kept notes, the person's connections are closed, nothing is announced when nothing is kept", async () => {
    const hooks = spyCollabHooks();
    const { app, db, alice, bob } = await scene({ hooks });
    const keep = await seedNote(db, { ownerId: bob.id });
    const keep2 = await seedNote(db, { ownerId: bob.id });
    const drop = await seedNote(db, { ownerId: bob.id });
    const res = await del(app, alice.id, bob.id, await bodyFor(db, bob.id, { notes: [drop.id] }));
    expect(res.statusCode, res.body).toBe(204);
    expect(hooks.onGroupAccessChanged).toHaveBeenCalledTimes(1);
    const [noteIds, userIds] = hooks.onGroupAccessChanged.mock.calls[0]!;
    expect([...noteIds].sort()).toEqual([keep.id, keep2.id].sort());
    expect(userIds).toEqual([alice.id]);
    expect(hooks.onUserRevoked).toHaveBeenCalledWith(bob.id);

    const dave = await person(db, "dave", { disabled: true });
    await seedNote(db, { ownerId: dave.id });
    hooks.onGroupAccessChanged.mockClear();
    expect((await del(app, alice.id, dave.id, await deleteAll(db, dave.id))).statusCode).toBe(204);
    expect(hooks.onGroupAccessChanged).not.toHaveBeenCalled();
  });

  it("the log line names both handles and the counts and the top folder, and carries no title, name or e-mail", async () => {
    const lines: string[] = [];
    const stream = new Writable({ write(chunk, _enc, cb) { lines.push(String(chunk)); cb(); } });
    const built = await buildTestApp({}, { logger: { level: "info", stream } });
    const alice = await person(built.db, "alice", { isAdmin: true });
    const bob = await person(built.db, "bob-quill", { disabled: true, displayName: "Bob Quill" });
    const keep = await seedNote(built.db, { ownerId: bob.id }, { title: "Quarterly secret title" });
    const drop = await seedNote(built.db, { ownerId: bob.id }, { title: "Another private title" });
    await folderOf(built.db, bob.id, "Kept folder");
    await folderOf(built.db, bob.id, "Dropped folder");
    await writeLibraryFile(built.db, built.uploadsDir, bob.id, 3, "kept-file.bin");
    const droppedItem = await writeLibraryFile(built.db, built.uploadsDir, bob.id, 4, "dropped-file.bin");
    await built.db.insert(spaceItems).values({ ownerId: bob.id, kind: "link", url: "https://example.com/l" });
    const folderIds = (await built.db.select({ id: folders.id, name: folders.name }).from(folders).where(eq(folders.ownerId, bob.id)));
    const droppedFolder = folderIds.find(f => f.name === "Dropped folder")!.id;
    const res = await del(built.app, alice.id, bob.id, await bodyFor(built.db, bob.id, { notes: [drop.id], folders: [droppedFolder], library: [droppedItem] }));
    expect(res.statusCode, res.body).toBe(204);

    const entries = lines.join("").split("\n").filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>);
    const mine = entries.filter(e => e.targetUserId === bob.id);
    expect(mine).toHaveLength(1);
    const top = (await noteRow(built.db, keep.id))!.folderId;
    expect(mine[0]).toMatchObject({
      level: 30,
      userId: alice.id,
      userHandle: "alice",
      targetUserId: bob.id,
      targetHandle: "bob-quill",
      notes: { kept: 1, deleted: 1 },
      folders: { kept: 1, deleted: 1 },
      library: { kept: 2, deleted: 1 },
      topFolderId: top,
    });
    expect(top).not.toBeNull();
    const text = JSON.stringify(mine[0]);
    for (const secret of ["Quarterly secret title", "Another private title", "Bob Quill", bob.email, "Kept folder", "kept-file.bin"]) expect(text).not.toContain(secret);
  });
});
