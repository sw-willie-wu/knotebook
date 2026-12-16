import { existsSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import {
  apiTokens, folders, groupMembers, handles, noteFavorites, noteComments, noteRedirects, noteReferences, noteShares, noteTags, notes, notificationSeen,
  sessions, spaceItems, tags, uploads, userAvatars, users,
} from "../src/db/schema.js";
import type { GroupRacePoint } from "../src/groups/test-hook.js";
import { uploadFilePath } from "../src/uploads/service.js";
import { buildTestApp } from "./helpers.js";
import { cookieOf, seedGroup, seedNote, seedShare, seedUser, spyCollabHooks } from "./group-helpers.js";
import { seedUpload } from "./copy-helpers.js";
import { giveUserQuota } from "./storage-helpers.js";

type Decision = "transfer" | "delete";
interface Body {
  transferTo: string | null;
  notes: { default: Decision; overrides: Record<string, Decision> };
  folders: { default: Decision; overrides: Record<string, Decision> };
  library: Decision;
}

const body = (transferTo: string | null, over: Partial<Body> = {}): Body => ({
  transferTo,
  notes: { default: "transfer", overrides: {} },
  folders: { default: "transfer", overrides: {} },
  library: "transfer",
  ...over,
});

const del = async (app: FastifyInstance, adminId: string, targetId: string, payload: unknown) =>
  app.inject({ method: "DELETE", url: `/api/admin/users/${targetId}`, cookies: await cookieOf(adminId), payload: payload as Record<string, unknown> });
const preview = async (app: FastifyInstance, adminId: string, targetId: string) =>
  app.inject({ method: "GET", url: `/api/admin/users/${targetId}/deletion`, cookies: await cookieOf(adminId) });

async function scene(opts: { hooks?: ReturnType<typeof spyCollabHooks>; groupTestHook?: (p: GroupRacePoint) => Promise<void> } = {}) {
  const hooks = opts.hooks ?? spyCollabHooks();
  const built = await buildTestApp({ collabHooks: hooks, ...(opts.groupTestHook ? { groupTestHook: opts.groupTestHook } : {}) });
  const admin = await seedUser(built.db, { isAdmin: true });
  const target = await seedUser(built.db, { disabled: true });
  const recipient = await seedUser(built.db);
  return { ...built, hooks, admin, target, recipient };
}

describe("#73 admin account deletion: guards", () => {
  it("anonymous 401, non-admin 403 on both endpoints", async () => {
    const { app, db, target } = await scene();
    const plain = await seedUser(db);
    for (const [method, url] of [["GET", `/api/admin/users/${target.id}/deletion`], ["DELETE", `/api/admin/users/${target.id}`]] as const) {
      expect((await app.inject({ method, url })).statusCode).toBe(401);
      const res = await app.inject({ method, url, cookies: await cookieOf(plain.id), ...(method === "DELETE" ? { payload: body(null) } : {}) });
      expect(res.statusCode).toBe(403);
    }
    expect(await db.select().from(users).where(eq(users.id, target.id))).toHaveLength(1);
  });

  it("an enabled account can't be previewed or deleted (409 user_not_disabled); a malformed or unknown id is 404", async () => {
    const { app, db, admin, recipient } = await scene();
    const live = await seedUser(db);
    const n = await seedNote(db, { ownerId: live.id });
    for (const res of [await preview(app, admin.id, live.id), await del(app, admin.id, live.id, body(recipient.id))]) {
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("user_not_disabled");
    }
    expect((await preview(app, admin.id, "nope")).statusCode).toBe(404);
    expect((await del(app, admin.id, "nope", body(null))).statusCode).toBe(404);
    expect((await del(app, admin.id, "00000000-0000-4000-8000-000000000000", body(null))).statusCode).toBe(404);
    expect(await db.select().from(notes).where(eq(notes.id, n.id))).toHaveLength(1);
  });

  it("an admin can't delete their own account", async () => {
    const { app, admin } = await scene();
    const res = await del(app, admin.id, admin.id, body(null));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("cannot_disable_self");
  });

  it("bodies that leave anything undecided or carry extra keys are 400 invalid_body", async () => {
    const { app, db, admin, target, recipient } = await scene();
    await seedNote(db, { ownerId: target.id });
    const good = body(recipient.id);
    const bad: unknown[] = [
      undefined, {}, { ...good, library: undefined }, { ...good, notes: { overrides: {} } }, { ...good, folders: undefined },
      { ...good, extra: 1 }, { ...good, notes: { default: "keep", overrides: {} } }, { ...good, transferTo: 5 },
    ];
    for (const payload of bad) expect((await del(app, admin.id, target.id, payload)).statusCode, JSON.stringify(payload)).toBe(400);
    expect(await db.select().from(users).where(eq(users.id, target.id))).toHaveLength(1);
  });

  it("recipient must be another enabled account; transferring with no recipient is refused and nothing changes", async () => {
    const { app, db, admin, target, recipient } = await scene();
    const n = await seedNote(db, { ownerId: target.id });
    const disabled = await seedUser(db, { disabled: true });
    for (const to of [disabled.id, target.id, "not-a-uuid", "00000000-0000-4000-8000-000000000000"]) {
      const res = await del(app, admin.id, target.id, body(to));
      expect(res.statusCode, to).toBe(400);
      expect(res.json().error.code).toBe("invalid_recipient");
    }
    const none = await del(app, admin.id, target.id, body(null));
    expect(none.statusCode).toBe(400);
    expect(none.json().error.code).toBe("recipient_required");
    expect((await db.select().from(notes).where(eq(notes.id, n.id)))[0]!.ownerId).toBe(target.id);
    expect(await db.select().from(users).where(eq(users.id, target.id))).toHaveLength(1);
    void recipient;
  });

  it("the only admin of a group blocks the deletion (409 sole_group_admin); with a second admin it goes through and the group is untouched", async () => {
    const { app, db, admin, target, recipient } = await scene();
    const g = await seedGroup(db, "Team", [{ userId: target.id, role: "admin" }, { userId: recipient.id, role: "member" }]);
    const gn = await seedNote(db, { groupId: g.id });
    const pv = await preview(app, admin.id, target.id);
    expect(pv.json().soleAdminGroups).toEqual([{ id: g.id, name: "Team" }]);
    const blocked = await del(app, admin.id, target.id, body(recipient.id));
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe("sole_group_admin");
    expect(await db.select().from(users).where(eq(users.id, target.id))).toHaveLength(1);

    await db.update(groupMembers).set({ roleId: g.adminRoleId }).where(and(eq(groupMembers.groupId, g.id), eq(groupMembers.userId, recipient.id)));
    const ok = await del(app, admin.id, target.id, body(recipient.id));
    expect(ok.statusCode).toBe(204);
    expect(await db.select().from(groupMembers).where(eq(groupMembers.userId, target.id))).toEqual([]);
    expect((await db.select().from(notes).where(eq(notes.id, gn.id)))[0]!.groupId).toBe(g.id);
  });
});

describe("#73 admin account deletion: preview", () => {
  it("lists notes (trashed ones flagged), folders, library totals and what is cleaned up without a choice", async () => {
    const { app, db, uploadsDir, admin, target, recipient } = await scene();
    const [f] = await db.insert(folders).values({ kind: "personal", ownerId: target.id, name: "Work" }).returning({ id: folders.id });
    const a = await seedNote(db, { ownerId: target.id }, { title: "Alpha" });
    await db.update(notes).set({ folderId: f!.id }).where(eq(notes.id, a.id));
    const b = await seedNote(db, { ownerId: target.id }, { title: "Beta" });
    await db.update(notes).set({ deletedAt: new Date() }).where(eq(notes.id, b.id));
    await seedShare(db, a.id, recipient.id, "viewer");
    const theirs = await seedNote(db, { ownerId: recipient.id });
    await seedShare(db, theirs.id, target.id, "editor");
    await seedUpload(db, uploadsDir, a.id, target.id);
    await db.insert(spaceItems).values([{ ownerId: target.id, kind: "link", url: "https://example.com/x" }, { ownerId: target.id, kind: "file", mime: "text/plain", size: 7, fileName: "a.txt" }]);
    await db.insert(apiTokens).values({ userId: target.id, kind: "pat", name: "t", scope: "notes:read", accessTokenHash: "tok-preview" });

    const res = await preview(app, admin.id, target.id);
    expect(res.statusCode).toBe(200);
    const pv = res.json();
    expect(pv.user).toMatchObject({ id: target.id, handle: target.handle, disabled: true });
    expect(pv.notes.map((n: { title: string; trashed: boolean; sharedWith: number; folderId: string | null }) => [n.title, n.trashed, n.sharedWith, n.folderId])).toEqual([
      ["Alpha", false, 1, f!.id], ["Beta", true, 0, null],
    ]);
    expect(pv.notes[0].uploadBytes).toBeGreaterThan(0);
    expect(pv.folders).toEqual([{ id: f!.id, parentId: null, name: "Work", noteCount: 1 }]);
    expect(pv.library).toEqual({ files: 1, links: 1, bytes: 7 });
    expect(pv.cleanup).toEqual({ sharedWithUser: 1, groups: 0, apiTokens: 1 });
    expect(pv.soleAdminGroups).toEqual([]);
  });
});

describe("#73 admin account deletion: transfer", () => {
  it("moves every note to the recipient (slug suffix on conflict, redirect from the old path, public link cleared, shares kept), carries tags and upload charges, and removes the account", async () => {
    const { app, db, uploadsDir, hooks, admin, target, recipient } = await scene();
    const third = await seedUser(db);
    await seedNote(db, { ownerId: recipient.id }, { slug: "plan" });
    const a = await seedNote(db, { ownerId: target.id }, { slug: "plan", title: "Plan", publicToken: "tok-public-1", publicSlug: "pub" });
    const b = await seedNote(db, { ownerId: target.id }, { slug: "other" });
    await seedShare(db, a.id, third.id, "viewer");
    await seedShare(db, a.id, recipient.id, "editor");
    const up = await seedUpload(db, uploadsDir, a.id, target.id);
    await db.update(uploads).set({ chargedToId: target.id }).where(eq(uploads.id, up));
    const [tag] = await db.insert(tags).values({ ownerId: target.id, name: "Idea", color: "blue" }).returning({ id: tags.id });
    await db.insert(noteTags).values({ noteId: a.id, tagId: tag!.id });
    await db.insert(handles).values({ handle: target.handle, userId: target.id, state: "live" });
    await db.insert(sessions).values({ userId: target.id, expiresAt: new Date(Date.now() + 1e6) });

    const res = await del(app, admin.id, target.id, body(recipient.id));
    expect(res.statusCode).toBe(204);

    const moved = await db.select().from(notes).where(inArray(notes.id, [a.id, b.id]));
    expect(moved.every(n => n.ownerId === recipient.id)).toBe(true);
    const ma = moved.find(n => n.id === a.id)!;
    expect(ma.slug).not.toBe("plan");
    expect(ma.slug.startsWith("plan")).toBe(true);
    expect(ma.publicToken).toBeNull();
    expect(ma.publicSlug).toBeNull();
    expect(moved.find(n => n.id === b.id)!.slug).toBe("other");
    const [redirect] = await db.select().from(noteRedirects).where(eq(noteRedirects.oldPath, `/n/${target.handle}/plan`));
    expect(redirect?.noteId).toBe(a.id);
    // The third person keeps access; the new owner needs no share row of their own.
    expect((await db.select().from(noteShares).where(eq(noteShares.noteId, a.id))).map(s => s.userId)).toEqual([third.id]);
    // Tags follow into the recipient's space.
    const [carried] = await db.select({ name: tags.name, owner: tags.ownerId }).from(noteTags).innerJoin(tags, eq(tags.id, noteTags.tagId)).where(eq(noteTags.noteId, a.id));
    expect(carried).toEqual({ name: "Idea", owner: recipient.id });
    expect((await db.select().from(uploads).where(eq(uploads.id, up)))[0]!.chargedToId).toBe(recipient.id);
    expect(existsSync(uploadFilePath(uploadsDir, up))).toBe(true);

    expect(await db.select().from(users).where(eq(users.id, target.id))).toEqual([]);
    expect(await db.select().from(sessions).where(eq(sessions.userId, target.id))).toEqual([]);
    // The handle stays reserved: nobody can take over the old URLs.
    expect(await db.select().from(handles).where(eq(handles.handle, target.handle))).toHaveLength(1);
    expect(hooks.onUserRevoked).toHaveBeenCalledWith(target.id);
  });

  it("per-item decisions: overridden notes are deleted (files removed, collab gate opened for live ones), the rest transfer", async () => {
    const hooks = spyCollabHooks();
    const { app, db, uploadsDir, admin, target, recipient } = await scene({ hooks });
    const keep = await seedNote(db, { ownerId: target.id });
    const drop = await seedNote(db, { ownerId: target.id });
    const dropTrashed = await seedNote(db, { ownerId: target.id });
    await db.update(notes).set({ deletedAt: new Date() }).where(eq(notes.id, dropTrashed.id));
    const dropUp = await seedUpload(db, uploadsDir, drop.id, target.id);
    const keepUp = await seedUpload(db, uploadsDir, keep.id, target.id);

    const res = await del(app, admin.id, target.id, body(recipient.id, { notes: { default: "transfer", overrides: { [drop.id]: "delete", [dropTrashed.id.toUpperCase()]: "delete" } } }));
    expect(res.statusCode).toBe(204);
    expect(await db.select().from(notes).where(inArray(notes.id, [drop.id, dropTrashed.id]))).toEqual([]);
    expect((await db.select().from(notes).where(eq(notes.id, keep.id)))[0]!.ownerId).toBe(recipient.id);
    expect(existsSync(uploadFilePath(uploadsDir, dropUp))).toBe(false);
    expect(existsSync(uploadFilePath(uploadsDir, keepUp))).toBe(true);
    // Only the live note is gated; a trashed one has no collab session.
    expect(hooks.beforeNoteDeleted).toHaveBeenCalledTimes(1);
    expect(hooks.beforeNoteDeleted).toHaveBeenCalledWith(drop.id);
  });

  it("delete-everything with no recipient removes notes, files and library items", async () => {
    const { app, db, uploadsDir, admin, target } = await scene();
    const n = await seedNote(db, { ownerId: target.id });
    const up = await seedUpload(db, uploadsDir, n.id, target.id);
    const [file] = await db.insert(spaceItems).values({ ownerId: target.id, kind: "file", mime: "text/plain", size: 3, fileName: "a.txt" }).returning({ id: spaceItems.id });
    const res = await del(app, admin.id, target.id, body(null, { notes: { default: "delete", overrides: {} }, folders: { default: "delete", overrides: {} }, library: "delete" }));
    expect(res.statusCode).toBe(204);
    expect(await db.select().from(notes).where(eq(notes.id, n.id))).toEqual([]);
    expect(await db.select().from(spaceItems).where(eq(spaceItems.id, file!.id))).toEqual([]);
    expect(existsSync(uploadFilePath(uploadsDir, up))).toBe(false);
  });

  it("an item that appeared after the preview falls under the default", async () => {
    const { app, db, admin, target, recipient } = await scene();
    const late = await seedNote(db, { ownerId: target.id });
    const res = await del(app, admin.id, target.id, body(recipient.id, { notes: { default: "delete", overrides: {} } }));
    expect(res.statusCode).toBe(204);
    expect(await db.select().from(notes).where(eq(notes.id, late.id))).toEqual([]);
  });
});

describe("#73 admin account deletion: folders", () => {
  it("kept folders move under one new top folder in the recipient's space; notes in them keep their place; notes from deleted folders land in the top folder; deleted folders disappear", async () => {
    const { app, db, admin, target, recipient } = await scene();
    const [root] = await db.insert(folders).values({ kind: "personal", ownerId: target.id, name: "Root" }).returning({ id: folders.id });
    const [child] = await db.insert(folders).values({ kind: "personal", ownerId: target.id, name: "Child", parentId: root!.id }).returning({ id: folders.id });
    const [gone] = await db.insert(folders).values({ kind: "personal", ownerId: target.id, name: "Gone" }).returning({ id: folders.id });
    const [rescued] = await db.insert(folders).values({ kind: "personal", ownerId: target.id, name: "Rescued", parentId: gone!.id }).returning({ id: folders.id });
    const inChild = await seedNote(db, { ownerId: target.id });
    const inGone = await seedNote(db, { ownerId: target.id });
    const atRoot = await seedNote(db, { ownerId: target.id });
    await db.update(notes).set({ folderId: child!.id }).where(eq(notes.id, inChild.id));
    await db.update(notes).set({ folderId: gone!.id }).where(eq(notes.id, inGone.id));

    const res = await del(app, admin.id, target.id, body(recipient.id, { folders: { default: "transfer", overrides: { [gone!.id]: "delete" } } }));
    expect(res.statusCode).toBe(204);

    const mine = await db.select().from(folders).where(eq(folders.ownerId, recipient.id));
    const byName = new Map(mine.map(f => [f.name, f]));
    expect(byName.has("Gone")).toBe(false);
    const top = mine.find(f => f.parentId === null)!;
    expect(top.name).toContain("User");
    expect(byName.get("Root")!.parentId).toBe(top.id);
    expect(byName.get("Rescued")!.id).toBe(rescued!.id);
    expect(byName.get("Rescued")!.parentId).toBe(top.id);
    expect(byName.get("Child")!.parentId).toBe(root!.id);
    const placed = new Map((await db.select({ id: notes.id, folderId: notes.folderId }).from(notes).where(inArray(notes.id, [inChild.id, inGone.id, atRoot.id]))).map(n => [n.id, n.folderId]));
    expect(placed.get(inChild.id)).toBe(child!.id);
    expect(placed.get(inGone.id)).toBe(top.id);
    expect(placed.get(atRoot.id)).toBeNull();
    expect(await db.select().from(folders).where(eq(folders.ownerId, target.id))).toEqual([]);
  });
});

describe("#73 admin account deletion: space library (#71)", () => {
  it("transfers files and links, merging a link the recipient already has and keeping note references", async () => {
    const { app, db, admin, target, recipient } = await scene();
    const [dupMine, onlyMine] = await db
      .insert(spaceItems)
      .values([{ ownerId: target.id, kind: "link", url: "https://example.com/dup" }, { ownerId: target.id, kind: "link", url: "https://example.com/only" }])
      .returning({ id: spaceItems.id });
    const [dupTheirs] = await db.insert(spaceItems).values({ ownerId: recipient.id, kind: "link", url: "https://example.com/dup" }).returning({ id: spaceItems.id });
    const [file] = await db.insert(spaceItems).values({ ownerId: target.id, kind: "file", mime: "text/plain", size: 5, fileName: "a.txt" }).returning({ id: spaceItems.id });
    const n = await seedNote(db, { ownerId: target.id });
    await db.insert(noteReferences).values([{ noteId: n.id, targetItemId: dupMine!.id }, { noteId: n.id, targetItemId: file!.id }]);

    const res = await del(app, admin.id, target.id, body(recipient.id));
    expect(res.statusCode).toBe(204);
    const items = await db.select().from(spaceItems).where(eq(spaceItems.ownerId, recipient.id));
    expect(items.map(i => i.id).sort()).toEqual([dupTheirs!.id, onlyMine!.id, file!.id].sort());
    const refs = await db.select({ t: noteReferences.targetItemId }).from(noteReferences).where(eq(noteReferences.noteId, n.id));
    expect(refs.map(r => r.t).sort()).toEqual([dupTheirs!.id, file!.id].sort());
  });

  it("library: delete removes the items and unlinks their files; a recipient without room for the moved bytes gets 409 storage_quota_exceeded and nothing changes", async () => {
    const { app, db, uploadsDir, admin, target, recipient } = await scene();
    const n = await seedNote(db, { ownerId: target.id });
    const up = await seedUpload(db, uploadsDir, n.id, target.id);
    await giveUserQuota(db, recipient.id, 5);
    const full = await del(app, admin.id, target.id, body(recipient.id));
    expect(full.statusCode).toBe(409);
    expect(full.json().error.code).toBe("storage_quota_exceeded");
    expect((await db.select().from(notes).where(eq(notes.id, n.id)))[0]!.ownerId).toBe(target.id);
    expect(await db.select().from(users).where(eq(users.id, target.id))).toHaveLength(1);
    expect(existsSync(uploadFilePath(uploadsDir, up))).toBe(true);

    const [item] = await db.insert(spaceItems).values({ ownerId: target.id, kind: "file", mime: "text/plain", size: 3, fileName: "a.txt" }).returning({ id: spaceItems.id });
    const ok = await del(app, admin.id, target.id, body(recipient.id, { notes: { default: "delete", overrides: {} }, library: "delete" }));
    expect(ok.statusCode).toBe(204);
    expect(await db.select().from(spaceItems).where(eq(spaceItems.id, item!.id))).toEqual([]);
    expect(existsSync(uploadFilePath(uploadsDir, up))).toBe(false);
  });
});

describe("#73 admin account deletion: everything else bound to the user is cleaned", () => {
  it("removes sharee rows, group memberships, tokens, favorites, comments, notification state and avatars; keeps group notes and what others own", async () => {
    const { app, db, uploadsDir, admin, target, recipient } = await scene();
    const g = await seedGroup(db, "G", [{ userId: recipient.id, role: "admin" }, { userId: target.id, role: "member" }]);
    const groupNote = await seedNote(db, { groupId: g.id });
    const theirs = await seedNote(db, { ownerId: recipient.id });
    await seedShare(db, theirs.id, target.id, "editor");
    await db.insert(noteFavorites).values({ userId: target.id, noteId: theirs.id });
    await db.insert(noteComments).values({ noteId: theirs.id, authorId: target.id, body: "hello" });
    await db.insert(notificationSeen).values({ userId: target.id, seenAt: new Date() });
    await db.insert(apiTokens).values({ userId: target.id, kind: "pat", name: "t", scope: "notes:read", accessTokenHash: "tok-cleanup" });
    const original = await seedUpload(db, uploadsDir, theirs.id, target.id);
    // An avatar original is a file in the uploads dir named by `original_file`, not an `uploads` row.
    const [avatar] = await db
      .insert(userAvatars)
      .values({ userId: target.id, source: "upload", originalFile: original, originalSha256: Buffer.alloc(32), originalMime: "image/png", originalSize: 4, displayData: Buffer.from([1, 2, 3]), displayMime: "image/png", displaySize: 3, isCurrent: true })
      .returning({ id: userAvatars.id });
    await db.delete(uploads).where(eq(uploads.id, original));

    const res = await del(app, admin.id, target.id, body(recipient.id));
    expect(res.statusCode).toBe(204);
    for (const rows of [
      await db.select().from(noteShares).where(eq(noteShares.userId, target.id)),
      await db.select().from(groupMembers).where(eq(groupMembers.userId, target.id)),
      await db.select().from(apiTokens).where(eq(apiTokens.userId, target.id)),
      await db.select().from(noteFavorites).where(eq(noteFavorites.userId, target.id)),
      await db.select().from(noteComments).where(eq(noteComments.authorId, target.id)),
      await db.select().from(notificationSeen).where(eq(notificationSeen.userId, target.id)),
      await db.select().from(userAvatars).where(eq(userAvatars.id, avatar!.id)),
    ]) expect(rows).toEqual([]);
    expect(existsSync(uploadFilePath(uploadsDir, original))).toBe(false);
    expect((await db.select().from(notes).where(eq(notes.id, groupNote.id)))[0]!.groupId).toBe(g.id);
    expect((await db.select().from(notes).where(eq(notes.id, theirs.id)))[0]!.ownerId).toBe(recipient.id);
  });

  it("is atomic: a failure after the notes moved leaves every row where it was", async () => {
    const failAt = vi.fn(async (point: GroupRacePoint) => {
      if (point === "user-delete-locked") throw new Error("boom");
    });
    const { app, db, admin, target, recipient } = await scene({ groupTestHook: failAt });
    const n = await seedNote(db, { ownerId: target.id });
    const res = await del(app, admin.id, target.id, body(recipient.id));
    expect(res.statusCode).toBe(500);
    expect((await db.select().from(notes).where(eq(notes.id, n.id)))[0]!.ownerId).toBe(target.id);
    expect(await db.select().from(users).where(eq(users.id, target.id))).toHaveLength(1);
  });
});
