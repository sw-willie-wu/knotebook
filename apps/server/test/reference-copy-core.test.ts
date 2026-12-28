import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { FastifyBaseLogger } from "fastify";
import { asc, eq } from "drizzle-orm";
import type { CopiedFileRef } from "@knotebook/shared";
import type { Db } from "../src/db/index.js";
import { noteReferenceEvents, noteReferences, notes, spaceItems } from "../src/db/schema.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import { TxAbort } from "../src/http/tx-abort.js";
import { discardPreparedFiles, prepareReferenceCopies, type PreparedReferenceCopies, type ReferenceCopyDeps } from "../src/references/copy-to-space.js";
import { createItemCopiesInTx, lockReferenceCopiesInTx, repointReferencesInTx } from "../src/references/tx/copy-to-space.js";
import type { ReferenceActor } from "../src/references/tx/write.js";
import type { StorageSpace } from "../src/storage/space.js";
import { assertSpaceRoomInTx, lockSpaceInTx } from "../src/storage/tx/quota.js";
import { uploadFilePath } from "../src/uploads/service.js";
import { seedGroup, seedNote, seedRole, seedUser, setMemberRole } from "./group-helpers.js";
import { freshDb, freshUploadsDir } from "./helpers.js";
import { filesIn, giveGroupQuota } from "./storage-helpers.js";

type Space = { ownerId: string } | { groupId: string };

async function setup(uploadLimit = 100) {
  const { db } = await freshDb();
  const uploadsDir = freshUploadsDir();
  const log = { error: vi.fn(), warn: vi.fn() };
  const uploadLimiter = new FixedWindowLimiter({ limit: uploadLimit, windowMs: 600_000 });
  const deps: ReferenceCopyDeps = { db, uploadsDir, log: log as unknown as FastifyBaseLogger, uploadLimiter };
  const alice = await seedUser(db);
  const group = await seedGroup(db, "G", [{ userId: alice.id, role: "member" }]);
  const target: StorageSpace = { kind: "group", id: group.id };
  const note = (await seedNote(db, { ownerId: alice.id })).id;
  return { db, uploadsDir, log, deps, alice, group, target, note };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

async function seedFile(ctx: Ctx, space: Space, over: { size?: number; fileName?: string; mime?: string; createdBy?: string; noFile?: boolean } = {}): Promise<string> {
  const [r] = await ctx.db.insert(spaceItems)
    .values({ ...space, kind: "file", fileName: over.fileName ?? "a.pdf", mime: over.mime ?? "application/pdf", size: over.size ?? 10, createdBy: over.createdBy ?? null })
    .returning({ id: spaceItems.id });
  if (!over.noFile) await writeFile(uploadFilePath(ctx.uploadsDir, r!.id), `bytes of ${r!.id}`);
  return r!.id;
}
async function seedLink(db: Db, space: Space, url: string, title: string | null = null): Promise<string> {
  const [r] = await db.insert(spaceItems).values({ ...space, kind: "link", url, title }).returning({ id: spaceItems.id });
  return r!.id;
}
let clock = 0;
/** References in the order given, a minute apart, so their order is known. */
async function reference(db: Db, noteId: string, itemId: string): Promise<string> {
  const [r] = await db.insert(noteReferences).values({ noteId, targetItemId: itemId, addedAt: new Date(Date.UTC(2020, 0, 1) + 60_000 * clock++) }).returning({ id: noteReferences.id });
  return r!.id;
}
const refsOf = (db: Db, noteId: string) =>
  db.select().from(noteReferences).where(eq(noteReferences.noteId, noteId)).orderBy(asc(noteReferences.addedAt), asc(noteReferences.id));
const eventsOf = async (db: Db, noteId: string) =>
  (await db.select().from(noteReferenceEvents).where(eq(noteReferenceEvents.noteId, noteId)).orderBy(asc(noteReferenceEvents.createdAt), asc(noteReferenceEvents.id)))
    .map(e => ({ action: e.action, source: e.source, referenceId: e.referenceId, targetKind: e.targetKind, targetId: e.targetId }));
const itemsIn = (db: Db, groupId: string) => db.select().from(spaceItems).where(eq(spaceItems.groupId, groupId));
const actorOf = (userId: string): ReferenceActor => ({ userId, tokenId: null, agentLabel: null, source: "web" });

const prepare = (ctx: Ctx, over: { reuse?: readonly CopiedFileRef[]; attachments?: { bytes: number; uploads: number }; target?: StorageSpace; userId?: string } = {}) =>
  prepareReferenceCopies(ctx.deps, {
    noteId: ctx.note, userId: over.userId ?? ctx.alice.id, target: over.target ?? ctx.target, reuse: over.reuse ?? [], attachments: over.attachments ?? { bytes: 0, uploads: 0 },
  });
async function ready(ctx: Ctx, over: Parameters<typeof prepare>[1] = {}): Promise<PreparedReferenceCopies> {
  const p = await prepare(ctx, over);
  if (p.kind !== "ready") throw new Error(`not ready: ${p.kind} ${p.kind === "aborted" ? p.err.errCode : ""}`);
  return p.prepared;
}
/** The part of a move these functions make up, in its order. */
function apply(ctx: Ctx, prepared: PreparedReferenceCopies) {
  return ctx.db.transaction(async tx => {
    await tx.select({ id: notes.id }).from(notes).where(eq(notes.id, ctx.note)).for("update");
    const locked = await lockReferenceCopiesInTx(tx, { noteId: ctx.note, userId: ctx.alice.id, prepared });
    if (locked.incomingBytes > 0) await assertSpaceRoomInTx(tx, prepared.target, locked.incomingBytes, { lockTimeoutMs: 5000 });
    else if (locked.needsSpaceLock) await lockSpaceInTx(tx, prepared.target, { lockTimeoutMs: 5000 });
    const made = await createItemCopiesInTx(tx, locked, ctx.alice.id);
    await repointReferencesInTx(tx, { noteId: ctx.note, map: made.map, actor: actorOf(ctx.alice.id) });
    return { locked, ...made };
  });
}

describe("copying a note's referenced items into another space", () => {
  it("a file gets a row and a name of its own in the target; the original, its bytes and another note's reference stay", async () => {
    const ctx = await setup();
    const { db, alice, group, uploadsDir } = ctx;
    const file = await seedFile(ctx, { ownerId: alice.id }, { size: 42, fileName: "plan.pdf" });
    const other = (await seedNote(db, { ownerId: alice.id })).id;
    await reference(db, other, file);
    const ref = await reference(db, ctx.note, file);
    const [refBefore] = await refsOf(db, ctx.note);
    const [original] = await db.select().from(spaceItems).where(eq(spaceItems.id, file));

    const out = await apply(ctx, await ready(ctx));
    const [copy, ...more] = await itemsIn(db, group.id);
    expect(more).toEqual([]);
    expect(copy).toMatchObject({ kind: "file", ownerId: null, createdBy: alice.id, mime: "application/pdf", size: 42, fileName: "plan.pdf" });
    expect(copy!.id).not.toBe(file);
    expect(out.result).toEqual({ files: [{ fromItemId: file, toItemId: copy!.id }], linkItemIds: [], left: 0 });
    expect(out.unusedFileIds).toEqual([]);
    expect(await refsOf(db, ctx.note)).toEqual([{ ...refBefore, targetItemId: copy!.id }]);
    expect(await eventsOf(db, ctx.note)).toEqual([{ action: "add", source: "web", referenceId: ref, targetKind: "file", targetId: copy!.id }]);
    expect((await db.select().from(spaceItems).where(eq(spaceItems.id, file)))[0]).toEqual(original);
    expect((await refsOf(db, other)).map(r => r.targetItemId)).toEqual([file]);
    expect(await eventsOf(db, other)).toEqual([]);

    await unlink(uploadFilePath(uploadsDir, file));
    expect(await readFile(uploadFilePath(uploadsDir, copy!.id), "utf8")).toBe(`bytes of ${file}`);
  });

  it("a link whose address the target has is reused with the target's title; a new address is created with the source's", async () => {
    const ctx = await setup();
    const { db, alice, group } = ctx;
    const theirs = await seedLink(db, { groupId: group.id }, "https://same.example/", "Group title");
    const same = await seedLink(db, { ownerId: alice.id }, "https://same.example/", "My title");
    const fresh = await seedLink(db, { ownerId: alice.id }, "https://new.example/", "New title");
    for (const id of [same, fresh]) await reference(db, ctx.note, id);
    const out = await apply(ctx, await ready(ctx));
    const rows = await itemsIn(db, group.id);
    expect(rows.map(r => [r.url, r.title, r.createdBy]).sort()).toEqual([
      ["https://new.example/", "New title", alice.id], ["https://same.example/", "Group title", null],
    ]);
    const created = rows.find(r => r.id !== theirs)!.id;
    expect(out.result).toEqual({ files: [], linkItemIds: [theirs, created], left: 0 });
    expect((await refsOf(db, ctx.note)).map(r => r.targetItemId)).toEqual([theirs, created]);
    expect(out.locked).toMatchObject({ incomingBytes: 0, needsSpaceLock: true });
  });

  it("a note that already references the target's link keeps that reference and drops the re-pointed one, logged as a removal", async () => {
    const ctx = await setup();
    const { db, alice, group } = ctx;
    const mine = await seedLink(db, { ownerId: alice.id }, "https://same.example/");
    const theirs = await seedLink(db, { groupId: group.id }, "https://same.example/");
    await reference(db, ctx.note, mine);
    const kept = await reference(db, ctx.note, theirs);
    await apply(ctx, await ready(ctx));
    expect((await refsOf(db, ctx.note)).map(r => [r.id, r.targetItemId])).toEqual([[kept, theirs]]);
    expect(await eventsOf(db, ctx.note)).toEqual([{ action: "remove", source: "web", referenceId: null, targetKind: "link", targetId: mine }]);
  });

  it("the same new address from two libraries becomes one link and one reference, the earlier one", async () => {
    const ctx = await setup();
    const { db, alice, group } = ctx;
    const third = await seedGroup(db, "Third", [{ userId: alice.id, role: "member" }]);
    const a = await seedLink(db, { ownerId: alice.id }, "https://same.example/", "A");
    const b = await seedLink(db, { groupId: third.id }, "https://same.example/", "B");
    const first = await reference(db, ctx.note, b);
    await reference(db, ctx.note, a);
    const out = await apply(ctx, await ready(ctx));
    const [link, ...more] = await itemsIn(db, group.id);
    expect(more).toEqual([]);
    expect(link!.title).toBe("B");
    expect(out.result.linkItemIds).toEqual([link!.id]);
    expect((await refsOf(db, ctx.note)).map(r => [r.id, r.targetItemId])).toEqual([[first, link!.id]]);
    expect((await eventsOf(db, ctx.note)).map(e => [e.action, e.targetId])).toEqual([["remove", a], ["add", link!.id]]);
  });

  it("an unreadable item and a file missing on disk stay as they are and count as left; an item of the target is neither touched nor counted", async () => {
    const ctx = await setup();
    const { db, alice, group } = ctx;
    const outside = await seedGroup(db, "Outside", []);
    const hidden = await seedFile(ctx, { groupId: outside.id });
    const gone = await seedFile(ctx, { ownerId: alice.id }, { noFile: true, size: 1000 });
    const already = await seedFile(ctx, { groupId: group.id });
    for (const id of [hidden, gone, already]) await reference(db, ctx.note, id);
    const refs = await refsOf(db, ctx.note);
    const before = await filesIn(ctx.uploadsDir);
    // 10 bytes are in use; a missing file must not count toward the room.
    await giveGroupQuota(db, group.id, 10);
    const prepared = await ready(ctx);
    expect(prepared).toMatchObject({ files: [], reuse: [], missing: [gone] });
    const out = await apply(ctx, prepared);
    expect(out.result).toEqual({ files: [], linkItemIds: [], left: 2 });
    expect(out.locked).toMatchObject({ incomingBytes: 0, needsSpaceLock: false });
    expect([...out.locked.liveItemIds].sort()).toEqual([hidden, gone, already].sort());
    expect(await refsOf(db, ctx.note)).toEqual(refs);
    expect(await eventsOf(db, ctx.note)).toEqual([]);
    expect(await filesIn(ctx.uploadsDir)).toEqual(before);
  });

  it("copies into a personal library too, whatever the case of the ids", async () => {
    const ctx = await setup();
    const { db, alice, group } = ctx;
    const file = await seedFile(ctx, { groupId: group.id });
    await reference(db, ctx.note, file);
    const p = await prepareReferenceCopies(ctx.deps, {
      noteId: ctx.note.toUpperCase(), userId: alice.id, target: { kind: "user", id: alice.id.toUpperCase() }, reuse: [], attachments: { bytes: 0, uploads: 0 },
    });
    if (p.kind !== "ready") throw new Error(p.kind);
    expect(p.prepared.target).toEqual({ kind: "user", id: alice.id });
    const { result } = await apply(ctx, p.prepared);
    const mine = await db.select().from(spaceItems).where(eq(spaceItems.ownerId, alice.id));
    expect(mine.map(i => i.id)).toEqual([result.files[0]!.toItemId]);
  });
});

describe("reusing an earlier copy", () => {
  async function pairScene(over: Parameters<typeof seedFile>[2] & { space?: Space } = {}) {
    const ctx = await setup();
    const file = await seedFile(ctx, { ownerId: ctx.alice.id });
    await reference(ctx.db, ctx.note, file);
    const { space, ...rest } = over;
    const earlier = await seedFile(ctx, space ?? { groupId: ctx.group.id }, { createdBy: ctx.alice.id, ...rest });
    return { ctx, file, earlier };
  }

  it("points at the earlier copy: no new row, file, bytes, limiter charge or space lock", async () => {
    const { ctx, file, earlier } = await pairScene();
    await giveGroupQuota(ctx.db, ctx.group.id, 10);
    const before = await filesIn(ctx.uploadsDir);
    const consume = vi.spyOn(ctx.deps.uploadLimiter, "consumeMany");
    const pair = { fromItemId: file, toItemId: earlier };
    const prepared = await ready(ctx, { reuse: [{ fromItemId: file.toUpperCase(), toItemId: earlier.toUpperCase() }, { fromItemId: file, toItemId: randomUUID() }] });
    expect(prepared).toMatchObject({ files: [], reuse: [pair], missing: [] });
    expect(consume.mock.calls).toEqual([[ctx.alice.id, 0]]);
    const out = await apply(ctx, prepared);
    expect(out.result).toEqual({ files: [pair], linkItemIds: [], left: 0 });
    expect(out.locked).toMatchObject({ incomingBytes: 0, needsSpaceLock: false });
    expect((await refsOf(ctx.db, ctx.note)).map(r => r.targetItemId)).toEqual([earlier]);
    expect(await itemsIn(ctx.db, ctx.group.id)).toHaveLength(1);
    expect(await filesIn(ctx.uploadsDir)).toEqual(before);
  });

  for (const [what, over] of [
    ["someone else's", { createdBy: undefined }],
    ["another size", { size: 11 }],
    ["another name", { fileName: "b.pdf" }],
    ["another type", { mime: "text/plain; charset=utf-8" }],
    ["another space", {}],
  ] as const) {
    it(`a pair naming ${what} file is ignored and the file is copied`, async () => {
      const { ctx, file, earlier } = await pairScene(over);
      const { db } = ctx;
      const bob = await seedUser(db);
      if (what === "someone else's") await db.update(spaceItems).set({ createdBy: bob.id }).where(eq(spaceItems.id, earlier));
      if (what === "another space") await db.update(spaceItems).set({ groupId: null, ownerId: ctx.alice.id }).where(eq(spaceItems.id, earlier));
      const prepared = await ready(ctx, { reuse: [{ fromItemId: file, toItemId: earlier }] });
      expect(prepared.reuse).toEqual([]);
      expect(prepared.files.map(f => f.fromItemId)).toEqual([file]);
      const { result } = await apply(ctx, prepared);
      expect(result.files[0]!.toItemId).not.toBe(earlier);
    });
  }

  it("a pair for a file the note doesn't reference, a link, or a second source of one copy is ignored", async () => {
    const { ctx, file, earlier } = await pairScene();
    const { db, alice, group } = ctx;
    const unreferenced = await seedFile(ctx, { ownerId: alice.id });
    const twin = await seedFile(ctx, { ownerId: alice.id });
    await reference(db, ctx.note, twin);
    const link = await seedLink(db, { ownerId: alice.id }, "https://a.example/");
    await reference(db, ctx.note, link);
    const prepared = await ready(ctx, {
      reuse: [
        { fromItemId: unreferenced, toItemId: earlier }, { fromItemId: link, toItemId: earlier }, { fromItemId: "nope", toItemId: earlier },
        { fromItemId: file, toItemId: earlier }, { fromItemId: twin, toItemId: earlier },
      ],
    });
    expect(prepared.reuse).toEqual([{ fromItemId: file, toItemId: earlier }]);
    expect(prepared.files.map(f => f.fromItemId)).toEqual([twin]);
    await apply(ctx, prepared);
    expect(await refsOf(db, ctx.note)).toHaveLength(3);
    expect(await itemsIn(db, group.id)).toHaveLength(3);
  });

  for (const [what, change] of [
    ["is deleted", async (ctx: Ctx, id: string) => { await ctx.db.delete(spaceItems).where(eq(spaceItems.id, id)); }],
    ["is no longer the person's", async (ctx: Ctx, id: string) => { await ctx.db.update(spaceItems).set({ createdBy: null }).where(eq(spaceItems.id, id)); }],
  ] as const) {
    it(`an earlier copy that ${what} after the preparation refuses the whole transaction as busy`, async () => {
      const { ctx, file, earlier } = await pairScene();
      const prepared = await ready(ctx, { reuse: [{ fromItemId: file, toItemId: earlier }] });
      await change(ctx, earlier);
      await expect(apply(ctx, prepared)).rejects.toMatchObject({ status: 409, errCode: "server_busy" });
      expect((await refsOf(ctx.db, ctx.note)).map(r => r.targetItemId)).toEqual([file]);
    });
  }
});

describe("refusals before any file is made", () => {
  it("a group the person isn't in, a missing group and a malformed id answer the same 404; a role without the library 403", async () => {
    const ctx = await setup();
    const { db, alice } = ctx;
    await reference(db, ctx.note, await seedFile(ctx, { ownerId: alice.id }));
    const outside = await seedGroup(db, "Outside", []);
    const createOnly = await seedGroup(db, "CreateOnly", [{ userId: alice.id, role: "member" }]);
    await setMemberRole(db, createOnly.id, alice.id, await seedRole(db, createOnly.id, "C", { canRead: true, canCreate: true }));
    const before = await filesIn(ctx.uploadsDir);
    const answers = [];
    for (const id of [outside.id, randomUUID(), "nope", createOnly.id]) {
      const p = await prepare(ctx, { target: { kind: "group", id } });
      answers.push(p.kind === "aborted" ? [p.err.status, p.err.errCode, p.err.message] : p.kind);
    }
    const missing = [404, "group_not_found", "No group with that id."];
    expect(answers).toEqual([missing, missing, missing, [403, "forbidden", "Your role in this group can't use its library."]]);
    const bob = await seedUser(db);
    expect(await prepare(ctx, { target: { kind: "user", id: bob.id } })).toMatchObject({ kind: "aborted", err: { status: 404 } });
    expect(await filesIn(ctx.uploadsDir)).toEqual(before);
  });

  it("no room: the attachments and the new files are added up, exactly full fits, and a refusal links nothing and charges nothing", async () => {
    const ctx = await setup(3);
    const { db, alice, group } = ctx;
    await reference(db, ctx.note, await seedFile(ctx, { ownerId: alice.id }, { size: 60 }));
    await giveGroupQuota(db, group.id, 100);
    const before = await filesIn(ctx.uploadsDir);
    expect(await prepare(ctx, { attachments: { bytes: 41, uploads: 2 } })).toMatchObject({
      kind: "aborted", err: { errCode: "storage_quota_exceeded", usedBytes: 0, quotaBytes: 100, incomingBytes: 101 },
    });
    expect(await filesIn(ctx.uploadsDir)).toEqual(before);
    // All three units are still there: one for the file and two for the attachments.
    expect((await prepare(ctx, { attachments: { bytes: 40, uploads: 2 } })).kind).toBe("ready");
    expect(ctx.deps.uploadLimiter.isBlocked(alice.id)).toBe(true);
  });

  it("over the upload limit nothing is linked", async () => {
    const ctx = await setup(2);
    const { db, alice } = ctx;
    for (let i = 0; i < 2; i++) await reference(db, ctx.note, await seedFile(ctx, { ownerId: alice.id }));
    ctx.deps.uploadLimiter.consume(alice.id);
    const before = await filesIn(ctx.uploadsDir);
    expect(await prepare(ctx)).toEqual({ kind: "upload_rate_limited" });
    expect(await filesIn(ctx.uploadsDir)).toEqual(before);
  });

  it("when a file can't be made, those already made are removed and the error is thrown", async () => {
    const ctx = await setup();
    const { db, alice } = ctx;
    const ok = await seedFile(ctx, { ownerId: alice.id });
    const bad = await seedFile(ctx, { ownerId: alice.id }, { noFile: true });
    // Neither a hard link nor a file copy works on a folder.
    await mkdir(uploadFilePath(ctx.uploadsDir, bad));
    for (const id of [ok, bad]) await reference(db, ctx.note, id);
    const before = await filesIn(ctx.uploadsDir);
    await expect(prepare(ctx)).rejects.toMatchObject({ code: expect.any(String) });
    expect(await filesIn(ctx.uploadsDir)).toEqual(before);
  });
});

describe("changes between the preparation and the lock", () => {
  it("a file referenced meanwhile refuses the transaction as busy", async () => {
    const ctx = await setup();
    const { db, alice } = ctx;
    await reference(db, ctx.note, await seedFile(ctx, { ownerId: alice.id }));
    const prepared = await ready(ctx);
    const late = await seedFile(ctx, { ownerId: alice.id });
    await reference(db, ctx.note, late);
    await expect(apply(ctx, prepared)).rejects.toMatchObject({ status: 409, errCode: "server_busy" });
    expect(await eventsOf(db, ctx.note)).toEqual([]);
  });

  it("a reference removed meanwhile leaves its prepared file unused, and a removed member's third-space file isn't copied", async () => {
    const ctx = await setup();
    const { db, alice, group } = ctx;
    const third = await seedGroup(db, "Third", [{ userId: alice.id, role: "member" }]);
    const [removed, lost] = [await seedFile(ctx, { ownerId: alice.id }), await seedFile(ctx, { groupId: third.id })];
    const ref = await reference(db, ctx.note, removed);
    await reference(db, ctx.note, lost);
    const prepared = await ready(ctx);
    expect(prepared.files).toHaveLength(2);
    await db.delete(noteReferences).where(eq(noteReferences.id, ref));
    await db.$client.query("delete from group_members where group_id = $1", [third.id]);
    const out = await apply(ctx, prepared);
    expect(out.unusedFileIds).toEqual(prepared.files.map(f => f.toItemId));
    expect(out.result).toEqual({ files: [], linkItemIds: [], left: 1 });
    expect(out.locked).toMatchObject({ incomingBytes: 0, needsSpaceLock: false });
    expect(await itemsIn(db, group.id)).toEqual([]);
  });

  it("a role that lost the library meanwhile is refused inside the transaction", async () => {
    const ctx = await setup();
    const { db, alice, group } = ctx;
    await reference(db, ctx.note, await seedFile(ctx, { ownerId: alice.id }));
    const prepared = await ready(ctx);
    await setMemberRole(db, group.id, alice.id, await seedRole(db, group.id, "C", { canRead: true, canCreate: true }));
    await expect(apply(ctx, prepared)).rejects.toMatchObject({ status: 403, errCode: "forbidden" });
    await db.$client.query("delete from group_members where group_id = $1", [group.id]);
    await expect(apply(ctx, prepared)).rejects.toMatchObject({ status: 404, errCode: "group_not_found" });
  });

  it("room taken by someone else meanwhile: refused under the lock, and no file is left", async () => {
    const ctx = await setup();
    const { db, alice, group } = ctx;
    await reference(db, ctx.note, await seedFile(ctx, { ownerId: alice.id }, { size: 60 }));
    await giveGroupQuota(db, group.id, 100);
    const prepared = await ready(ctx);
    await seedFile(ctx, { groupId: group.id }, { size: 41, noFile: true });
    const err = await apply(ctx, prepared).then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ errCode: "storage_quota_exceeded" });
    expect(await filesIn(ctx.uploadsDir)).toContain(prepared.files[0]!.toItemId);
    await discardPreparedFiles(ctx.deps, prepared, err);
    expect(await filesIn(ctx.uploadsDir)).not.toContain(prepared.files[0]!.toItemId);
  });
});

describe("discardPreparedFiles", () => {
  const pg = (code: string) => new Error("Failed query", { cause: Object.assign(new Error("x"), { code }) });
  for (const [what, err, kept] of [
    ["a refusal", new TxAbort(409, "server_busy", "x"), false],
    ["a constraint violation", pg("23503"), false],
    ["a deadlock reported without a wrapper", Object.assign(new Error("x"), { code: "40P01" }), false],
    ["a connection failure during commit", pg("08006"), true],
    ["a pooler's protocol violation", pg("08P01"), true],
    ["a server shutdown", pg("57P01"), true],
    ["a broken socket", pg("EPIPE"), true],
    ["a lost connection without a code", new Error("Connection terminated unexpectedly"), true],
  ] as const) {
    it(`${what}: the files are ${kept ? "kept, since the rows may have been committed" : "removed"}`, async () => {
      const ctx = await setup();
      await reference(ctx.db, ctx.note, await seedFile(ctx, { ownerId: ctx.alice.id }));
      const prepared = await ready(ctx);
      await discardPreparedFiles(ctx.deps, prepared, err);
      expect((await filesIn(ctx.uploadsDir)).includes(prepared.files[0]!.toItemId)).toBe(kept);
    });
  }
});
