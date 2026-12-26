import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import type { AccountDeletionPreviewDto, AccountDeletionPreviewLibraryItem, TrashListDto } from "@knotebook/shared";
import { readDeletePreview } from "../src/auth/delete-user-preview.js";
import { aiConversations, apiTokens, folders, noteAiEdits, noteFavorites, notes, personalAiActions, siteSettings, tags, users } from "../src/db/schema.js";
import { readSpaceUsage } from "../src/storage/usage.js";
import { cookieOf, seedGroup, seedNote, seedShare, seedUser } from "./group-helpers.js";
import { buildTestApp } from "./helpers.js";
import { giveUserQuota, multipartFile, pngOf, QUOTA_BOUNDARY, upload } from "./storage-helpers.js";

type Method = "GET" | "POST" | "PUT" | "DELETE";

async function call(app: FastifyInstance, userId: string, method: Method, url: string, payload?: unknown): Promise<LightMyRequestResponse> {
  return app.inject({ method, url, cookies: await cookieOf(userId), ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
}

async function ok(res: Promise<LightMyRequestResponse>): Promise<LightMyRequestResponse> {
  const r = await res;
  expect(r.statusCode, r.body).toBeLessThan(300);
  return r;
}

async function previewOf(app: FastifyInstance, adminId: string, targetId: string): Promise<AccountDeletionPreviewDto> {
  const res = await call(app, adminId, "GET", `/api/admin/users/${targetId}/deletion`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as AccountDeletionPreviewDto;
}

async function libraryFile(app: FastifyInstance, userId: string, size: number): Promise<string> {
  const res = await ok(app.inject({
    method: "POST",
    url: "/api/spaces/me/items/files",
    payload: multipartFile(pngOf(size)),
    headers: { "content-type": `multipart/form-data; boundary=${QUOTA_BOUNDARY}` },
    cookies: await cookieOf(userId),
  }));
  return (res.json() as { item: { id: string } }).item.id;
}

const reference = (app: FastifyInstance, userId: string, noteId: string, target: { kind: "note"; noteId: string } | { kind: "item"; itemId: string }) =>
  ok(call(app, userId, "POST", `/api/notes/${noteId}/references`, { targets: [target] }));

const disable = async (app: FastifyInstance, adminId: string, userId: string) =>
  expect((await call(app, adminId, "POST", `/api/admin/users/${userId}/disable`)).statusCode).toBe(204);

/**
 * alice: site admin and caller. bob: the account to delete; his content is made through the app while he is still enabled, then alice disables him.
 * carol: runs the group "Team" (bob is a member), shares a note with bob, and copies bob's "Mixer" note, which is how other people's notes come to reference bob's notes and files.
 */
async function scene() {
  const built = await buildTestApp();
  const { db } = built;
  const alice = await seedUser(db, { isAdmin: true, displayName: "Alice" });
  const bob = await seedUser(db, { displayName: "  Bob Builder " });
  const carol = await seedUser(db, { displayName: "Carol" });
  const team = await seedGroup(db, "Team", [{ userId: carol.id, role: "admin" }, { userId: bob.id, role: "member" }]);

  const [work] = await db.insert(folders).values({ kind: "personal", ownerId: bob.id, name: "Work" }).returning({ id: folders.id });
  const [plans] = await db.insert(folders).values({ kind: "personal", ownerId: bob.id, name: "Plans", parentId: work!.id }).returning({ id: folders.id });
  // Bob's own filing of notes shared with him goes with the account and is never offered as a choice.
  await db.insert(folders).values({ kind: "shared", ownerId: bob.id, name: "Filed" });

  const alpha = await seedNote(db, { ownerId: bob.id }, { title: "Alpha" });
  const beta = await seedNote(db, { ownerId: bob.id }, { title: "Beta" });
  const gamma = await seedNote(db, { ownerId: bob.id }, { title: "Gamma" });
  const delta = await seedNote(db, { ownerId: bob.id }, { title: "Delta" });
  const mixer = await seedNote(db, { ownerId: bob.id }, { title: "Mixer" });
  await db.update(notes).set({ folderId: work!.id }).where(eq(notes.id, alpha.id));
  await db.update(notes).set({ folderId: plans!.id }).where(eq(notes.id, delta.id));
  await seedShare(db, mixer.id, carol.id, "viewer");

  const carolsNote = await seedNote(db, { ownerId: carol.id }, { title: "Carol private plans" });
  const groupNote = await seedNote(db, { groupId: team.id }, { title: "Team agenda" });
  const groupNote2 = await seedNote(db, { groupId: team.id }, { title: "Team roadmap" });
  return { ...built, alice, bob, carol, team, work: work!.id, plans: plans!.id, alpha, beta, gamma, delta, mixer, carolsNote, groupNote, groupNote2 };
}
type Scene = Awaited<ReturnType<typeof scene>>;

/** Copies keep the source's references, so carol's two copies (her own space and the group) reference whatever Mixer references. */
async function carolCopiesMixer(s: Scene): Promise<void> {
  await ok(call(s.app, s.carol.id, "POST", `/api/notes/${s.mixer.id}/copy`, {}));
  await ok(call(s.app, s.carol.id, "POST", `/api/notes/${s.mixer.id}/copy`, { groupId: s.team.id }));
}

describe("#73 account deletion preview: notes and folders", () => {
  it("lists every note the account owns, trashed ones included, with purge date, shares, public link, attachment bytes and references from other people's notes", async () => {
    const s = await scene();
    const { app, db, alice, bob, carol } = s;
    await seedShare(db, s.alpha.id, carol.id, "editor");
    await ok(upload(app, s.alpha.id, bob.id, 50));
    // Usage counts by note owner, so carol's attachment on bob's note moves with the note too.
    await ok(upload(app, s.alpha.id, carol.id, 30));
    await ok(upload(app, s.gamma.id, bob.id, 100));
    await ok(call(app, bob.id, "PUT", `/api/notes/${s.beta.id}/public-link`));
    await reference(app, bob.id, s.mixer.id, { kind: "note", noteId: s.alpha.id });
    await carolCopiesMixer(s);
    await ok(call(app, bob.id, "DELETE", `/api/notes/${s.gamma.id}`));
    await ok(call(app, bob.id, "DELETE", `/api/notes/${s.delta.id}`));
    const trash = (await ok(call(app, bob.id, "GET", "/api/trash"))).json() as TrashListDto;
    const purgeOf = (id: string) => trash.items.find(i => i.id === id)!.purgeAt;
    expect(purgeOf(s.gamma.id)).not.toBeNull();
    expect(purgeOf(s.delta.id)).not.toBeNull();
    await disable(app, alice.id, bob.id);

    const pv = await previewOf(app, alice.id, bob.id);
    expect(pv.user).toEqual({ id: bob.id, email: bob.email, handle: bob.handle, displayName: "  Bob Builder ", disabled: true });
    expect(pv.topFolderName).toBe("Bob Builder");
    const base = { sharedWith: 0, publicLink: false, uploadBytes: 0, referencedBy: 0, trashed: false, purgeAt: null };
    expect(pv.notes).toEqual([
      { ...base, id: s.alpha.id, title: "Alpha", folderId: s.work, sharedWith: 1, uploadBytes: 80, referencedBy: 2 },
      { ...base, id: s.beta.id, title: "Beta", folderId: null, publicLink: true },
      { ...base, id: s.delta.id, title: "Delta", folderId: s.plans, trashed: true, purgeAt: purgeOf(s.delta.id) },
      { ...base, id: s.gamma.id, title: "Gamma", folderId: null, trashed: true, purgeAt: purgeOf(s.gamma.id), uploadBytes: 100 },
      { ...base, id: s.mixer.id, title: "Mixer", folderId: null, sharedWith: 1 },
    ]);
    expect(pv.folders).toEqual([
      { id: s.plans, parentId: s.work, name: "Plans", noteCount: 1 },
      { id: s.work, parentId: null, name: "Work", noteCount: 1 },
    ]);

    await db.update(siteSettings).set({ trashRetentionDays: null }).where(eq(siteSettings.singleton, true));
    const unlimited = await previewOf(app, alice.id, bob.id);
    expect(unlimited.notes.map(n => [n.title, n.trashed, n.purgeAt])).toEqual([
      ["Alpha", false, null], ["Beta", false, null], ["Delta", true, null], ["Gamma", true, null], ["Mixer", false, null],
    ]);
  });

  it("names the top folder after the handle when the display name has nothing usable", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db, { isAdmin: true });
    const bob = await seedUser(db, { displayName: " \u0007 ", disabled: true });
    expect((await previewOf(app, alice.id, bob.id)).topFolderName).toBe(bob.handle);
  });
});

describe("#73 account deletion preview: library", () => {
  it("lists each library item with its size, references from other people's notes and from the account's own notes", async () => {
    const s = await scene();
    const { app, alice, bob } = s;
    const spec = await libraryFile(app, bob.id, 300);
    const spare = await libraryFile(app, bob.id, 40);
    const link = (await ok(call(app, bob.id, "POST", `/api/notes/${s.mixer.id}/references/links`, { url: "https://example.com/spec", title: "Spec" }))).json() as { reference: { itemId: string } };
    const bare = (await ok(call(app, bob.id, "POST", "/api/spaces/me/items/links", { url: "https://example.com/bare" }))).json() as { item: { id: string } };
    await reference(app, bob.id, s.mixer.id, { kind: "item", itemId: spec });
    await carolCopiesMixer(s);
    await disable(app, alice.id, bob.id);

    const pv = await previewOf(app, alice.id, bob.id);
    const byId = (a: AccountDeletionPreviewLibraryItem, b: AccountDeletionPreviewLibraryItem) => a.id.localeCompare(b.id);
    const expected: AccountDeletionPreviewLibraryItem[] = [
      { id: spec, kind: "file", name: "a.png", url: null, size: 300, referencedBy: 2, referencedByOwn: 1 },
      { id: spare, kind: "file", name: "a.png", url: null, size: 40, referencedBy: 0, referencedByOwn: 0 },
      { id: link.reference.itemId, kind: "link", name: "Spec", url: "https://example.com/spec", size: null, referencedBy: 2, referencedByOwn: 1 },
      { id: bare.item.id, kind: "link", name: "https://example.com/bare", url: "https://example.com/bare", size: null, referencedBy: 0, referencedByOwn: 0 },
    ];
    expect([...pv.library].sort(byId)).toEqual(expected.sort(byId));
  });
});

describe("#73 account deletion preview: history kept without a name, and what goes without a choice", () => {
  it("counts the account's comments, AI edits and reference changes on notes it doesn't own, and only its own rows of what is removed", async () => {
    const s = await scene();
    const { app, db, alice, bob, carol } = s;
    await seedShare(db, s.carolsNote.id, bob.id, "viewer");
    await seedGroup(db, "Solo", [{ userId: bob.id, role: "admin" }]);
    const duo = await seedGroup(db, "Duo", [{ userId: bob.id, role: "admin" }, { userId: carol.id, role: "admin" }]);
    for (const noteId of [s.groupNote.id, s.carolsNote.id, s.alpha.id]) {
      expect((await call(app, bob.id, "POST", `/api/notes/${noteId}/comments`, { body: "a word from bob" })).statusCode).toBe(201);
    }
    expect((await call(app, carol.id, "POST", `/api/notes/${s.groupNote.id}/comments`, { body: "carol replies" })).statusCode).toBe(201);
    await db.insert(noteAiEdits).values([
      { noteId: s.groupNote.id, userId: bob.id, op: "append" },
      { noteId: s.alpha.id, userId: bob.id, op: "append" },
      { noteId: s.groupNote.id, userId: carol.id, op: "append" },
    ]);
    await reference(app, bob.id, s.groupNote.id, { kind: "note", noteId: s.groupNote2.id });
    await reference(app, bob.id, s.mixer.id, { kind: "note", noteId: s.alpha.id });
    // A comment on a group note that is in the trash still stays.
    await ok(call(app, carol.id, "DELETE", `/api/notes/${s.groupNote.id}`));

    await db.insert(apiTokens).values([
      { userId: bob.id, kind: "pat", name: "b", scope: "notes:read", accessTokenHash: "preview-bob" },
      { userId: carol.id, kind: "pat", name: "c", scope: "notes:read", accessTokenHash: "preview-carol" },
    ]);
    await db.insert(aiConversations).values([{ userId: bob.id }, { userId: bob.id }, { userId: carol.id }]);
    await db.insert(personalAiActions).values([
      { userId: bob.id, name: "Shorten", instruction: "Make it shorter.", position: 0 },
      { userId: carol.id, name: "Shorten", instruction: "Make it shorter.", position: 0 },
    ]);
    await db.insert(noteFavorites).values([{ userId: bob.id, noteId: s.carolsNote.id }, { userId: bob.id, noteId: s.alpha.id }, { userId: carol.id, noteId: s.alpha.id }]);
    await db.insert(tags).values([
      { ownerId: bob.id, name: "Idea", color: "blue" }, { ownerId: bob.id, name: "Later", color: "red" }, { ownerId: carol.id, name: "Idea", color: "blue" },
    ]);
    await disable(app, alice.id, bob.id);

    const res = await call(app, alice.id, "GET", `/api/admin/users/${bob.id}/deletion`);
    expect(res.statusCode).toBe(200);
    const pv = res.json() as AccountDeletionPreviewDto;
    expect(pv.anonymised).toEqual({ comments: 2, aiEdits: 1, referenceEvents: 1 });
    const solo = pv.removed.groups.find(g => g.name === "Solo")!;
    expect(pv.removed).toEqual({
      sharedWithUser: 1,
      groups: [{ id: duo.id, name: "Duo" }, { id: solo.id, name: "Solo" }, { id: s.team.id, name: "Team" }],
      apiTokens: 1,
      aiConversations: 2,
      aiActions: 1,
      favorites: 2,
      tags: 2,
    });
    expect(pv.soleAdminGroups).toEqual([{ id: solo.id, name: "Solo" }]);
    // Counts only: nothing about other people's notes or comments is shown.
    for (const secret of ["Carol private plans", "Team agenda", "Team roadmap", "carol replies", "a word from bob", carol.email, carol.handle]) {
      expect(res.body).not.toContain(secret);
    }
  });
});

describe("#73 account deletion preview: the numbers the over-limit warning needs", () => {
  it("room is the caller's usage and limit, also when the caller is already over it or unlimited; the incoming bytes add up to the account's usage", async () => {
    const s = await scene();
    const { app, db, alice, bob, carol } = s;
    const own = await seedNote(db, { ownerId: alice.id }, { title: "Alice's" });
    await ok(upload(app, own.id, alice.id, 200));
    await libraryFile(app, alice.id, 50);
    await seedShare(db, s.alpha.id, carol.id, "editor");
    await ok(upload(app, s.alpha.id, bob.id, 70));
    await ok(upload(app, s.alpha.id, carol.id, 30));
    await ok(upload(app, s.gamma.id, bob.id, 100));
    await ok(call(app, bob.id, "DELETE", `/api/notes/${s.gamma.id}`));
    await libraryFile(app, bob.id, 40);
    await ok(call(app, bob.id, "POST", "/api/spaces/me/items/links", { url: "https://example.com/x" }));
    await disable(app, alice.id, bob.id);

    const aliceUsage = await readSpaceUsage(db, { kind: "user", id: alice.id });
    expect(aliceUsage!.usedBytes).toBe(250);
    const cases: Array<[number | null, { callerUsedBytes: number; callerQuotaBytes: number | null }]> = [
      [1000, { callerUsedBytes: 250, callerQuotaBytes: 1000 }],
      [100, { callerUsedBytes: 250, callerQuotaBytes: 100 }],
      [null, { callerUsedBytes: 250, callerQuotaBytes: null }],
    ];
    for (const [quota, room] of cases) {
      await giveUserQuota(db, alice.id, quota);
      const pv = await readDeletePreview(db, bob.id, alice.id);
      expect(pv!.room, String(quota)).toEqual(room);
      const usage = await readSpaceUsage(db, { kind: "user", id: alice.id });
      expect(pv!.room).toEqual({ callerUsedBytes: usage!.usedBytes, callerQuotaBytes: usage!.quotaBytes });
    }

    // Keeping everything moves exactly bob's usage: attachments by note owner (trashed and carol's included) plus library files.
    const pv = (await readDeletePreview(db, bob.id, alice.id))!;
    const incoming = pv.notes.reduce((n, x) => n + x.uploadBytes, 0) + pv.library.reduce((n, x) => n + (x.size ?? 0), 0);
    expect(incoming).toBe(240);
    expect(incoming).toBe((await readSpaceUsage(db, { kind: "user", id: bob.id }))!.usedBytes);
  });
});

describe("#73 account deletion preview: the route's room", () => {
  it("GET returns the caller's usage and limit as room, not the account's", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db, { isAdmin: true });
    const bob = await seedUser(db);
    const aliceNote = await seedNote(db, { ownerId: alice.id });
    const bobNote = await seedNote(db, { ownerId: bob.id });
    await ok(upload(app, aliceNote.id, alice.id, 200));
    await ok(upload(app, bobNote.id, bob.id, 70));
    await giveUserQuota(db, alice.id, 1000);
    await giveUserQuota(db, bob.id, 5000);
    await disable(app, alice.id, bob.id);
    const usage = await readSpaceUsage(db, { kind: "user", id: alice.id });
    expect(usage!.usedBytes).toBe(200);
    expect((await previewOf(app, alice.id, bob.id)).room).toEqual({ callerUsedBytes: usage!.usedBytes, callerQuotaBytes: 1000 });
  });
});

describe("#73 account deletion preview: guards", () => {
  it("anonymous 401, non-admin 403, malformed or unknown id 404, an enabled account 409 user_not_disabled", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db, { isAdmin: true });
    const bob = await seedUser(db, { disabled: true });
    const carol = await seedUser(db);
    const url = `/api/admin/users/${bob.id}/deletion`;
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    expect((await call(app, carol.id, "GET", url)).statusCode).toBe(403);
    for (const id of ["nope", "00000000-0000-4000-8000-000000000000"]) {
      const res = await call(app, alice.id, "GET", `/api/admin/users/${id}/deletion`);
      expect(res.statusCode, id).toBe(404);
      expect(res.json().error.code).toBe("user_not_found");
    }
    const live = await call(app, alice.id, "GET", `/api/admin/users/${carol.id}/deletion`);
    expect(live.statusCode).toBe(409);
    expect(live.json().error.code).toBe("user_not_disabled");
    expect((await call(app, alice.id, "GET", `/api/admin/users/${bob.id.toUpperCase()}/deletion`)).statusCode).toBe(200);
    expect(await previewOf(app, alice.id, bob.id)).toMatchObject({ notes: [], folders: [], library: [], anonymised: { comments: 0, aiEdits: 0, referenceEvents: 0 }, removed: { sharedWithUser: 0, groups: [], apiTokens: 0, aiConversations: 0, aiActions: 0, favorites: 0, tags: 0 }, soleAdminGroups: [] });
    expect(await db.select({ id: users.id }).from(users).where(eq(users.id, bob.id))).toHaveLength(1);
  });
});
