import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { Db } from "../src/db/index.js";
import { noteReferenceEvents, noteReferences, spaceItems } from "../src/db/schema.js";
import { TxAbort } from "../src/http/tx-abort.js";
import type { ReferenceActor } from "../src/references/tx/write.js";
import { insertLibraryFileInTx, insertNoteSpaceFileInTx } from "../src/space-items/tx/insert-file.js";
import { spaceLockKey, type StorageSpace } from "../src/storage/space.js";
import { StorageQuotaExceeded } from "../src/storage/tx/quota.js";
import { deleteUploadFilesAnyName, uploadFilePath, uploadTempPath } from "../src/uploads/service.js";
import { seedGroup, seedNote, seedRole, seedUser, setMemberRole, waitForBlockedOrSettled } from "./group-helpers.js";
import { freshDb, freshUploadsDir } from "./helpers.js";
import { giveGroupQuota, giveUserQuota, pngOf } from "./storage-helpers.js";

const webActor = (userId: string): ReferenceActor => ({ userId, tokenId: null, agentLabel: null, source: "web" });
const log = { error: () => {} };

async function stage(uploadsDir: string, size = 20): Promise<{ id: string; tempPath: string; finalPath: string }> {
  const id = randomUUID();
  const tempPath = uploadTempPath(uploadsDir, id);
  await writeFile(tempPath, pngOf(size));
  return { id, tempPath, finalPath: uploadFilePath(uploadsDir, id) };
}

const fileInput = (staged: { id: string; tempPath: string; finalPath: string }, size = 20) => ({
  ...staged, mime: "image/png", size, fileName: "a.png", lockTimeoutMs: 5000,
});

const itemsOf = (db: Db, space: StorageSpace) =>
  db.select().from(spaceItems).where(space.kind === "user" ? eq(spaceItems.ownerId, space.id) : eq(spaceItems.groupId, space.id));

describe("space file inserts", () => {
  it("note path: item, reference and upload event in one transaction; file renamed before commit", async () => {
    const { db } = await freshDb();
    const uploadsDir = freshUploadsDir();
    const alice = await seedUser(db);
    const note = await seedNote(db, { ownerId: alice.id });
    const staged = await stage(uploadsDir);

    const { referenceId } = await db.transaction(tx =>
      insertNoteSpaceFileInTx(tx, { ...fileInput(staged), noteId: note.id, actor: webActor(alice.id) }),
    );

    const [item] = await itemsOf(db, { kind: "user", id: alice.id });
    expect(item).toMatchObject({ id: staged.id, kind: "file", ownerId: alice.id, groupId: null, createdBy: alice.id, mime: "image/png", size: 20, fileName: "a.png" });
    const refs = await db.select().from(noteReferences).where(eq(noteReferences.noteId, note.id));
    expect(refs).toEqual([expect.objectContaining({ id: referenceId, targetItemId: staged.id, targetNoteId: null, addedBy: alice.id })]);
    const events = await db.select().from(noteReferenceEvents).where(eq(noteReferenceEvents.noteId, note.id));
    expect(events).toEqual([expect.objectContaining({ action: "upload", source: "web", referenceId, targetKind: "file", targetId: staged.id, userId: alice.id })]);
    expect(existsSync(staged.finalPath)).toBe(true);
    expect(existsSync(staged.tempPath)).toBe(false);

    // A failed rename (temp file missing) takes the rows with it.
    const missing = { id: randomUUID(), tempPath: uploadTempPath(uploadsDir, "missing"), finalPath: uploadFilePath(uploadsDir, "missing") };
    await expect(
      db.transaction(tx => insertNoteSpaceFileInTx(tx, { ...fileInput(missing), noteId: note.id, actor: webActor(alice.id) })),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await itemsOf(db, { kind: "user", id: alice.id })).toHaveLength(1);
    expect(await db.select().from(noteReferences).where(eq(noteReferences.noteId, note.id))).toHaveLength(1);
    expect(await db.select().from(noteReferenceEvents).where(eq(noteReferenceEvents.noteId, note.id))).toHaveLength(1);
  });

  it("note path refuses at 200 references before taking the space lock; no final file", async () => {
    const { db } = await freshDb();
    const uploadsDir = freshUploadsDir();
    const alice = await seedUser(db);
    const note = await seedNote(db, { ownerId: alice.id });
    const links = await db
      .insert(spaceItems)
      .values(Array.from({ length: 200 }, (_, i) => ({ ownerId: alice.id, kind: "link", url: `https://example.com/${i}` })))
      .returning({ id: spaceItems.id });
    await db.insert(noteReferences).values(links.map(l => ({ noteId: note.id, targetItemId: l.id, addedBy: alice.id })));
    const staged = await stage(uploadsDir);
    const lockedPoints: string[] = [];
    const hook = async (point: string) => { lockedPoints.push(point); };

    // Another connection holds the space lock: taking it would end in 55P03 instead of the 409.
    const holder = await db.$client.connect();
    try {
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock(hashtextextended($1::text, 0))", [spaceLockKey({ kind: "user", id: alice.id })]);
      const err = await db
        .transaction(tx => insertNoteSpaceFileInTx(tx, { ...fileInput(staged), noteId: note.id, actor: webActor(alice.id), lockTimeoutMs: 50 }, hook))
        .catch(e => e);
      expect(err).toBeInstanceOf(TxAbort);
      expect(err).toMatchObject({ status: 409, errCode: "reference_limit_reached" });
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    expect(lockedPoints).toEqual([]);
    expect(existsSync(staged.finalPath)).toBe(false);
    expect(await db.select().from(spaceItems).where(and(eq(spaceItems.ownerId, alice.id), eq(spaceItems.kind, "file")))).toHaveLength(0);
    expect(await db.select().from(noteReferences).where(eq(noteReferences.noteId, note.id))).toHaveLength(200);
  });

  it("quota counts the new file; over quota is StorageQuotaExceeded and the temp file is gone", async () => {
    const { db } = await freshDb();
    const uploadsDir = freshUploadsDir();
    const alice = await seedUser(db);
    await giveUserQuota(db, alice.id, 100);
    const note = await seedNote(db, { ownerId: alice.id });

    const first = await stage(uploadsDir, 60);
    await db.transaction(tx => insertNoteSpaceFileInTx(tx, { ...fileInput(first, 60), noteId: note.id, actor: webActor(alice.id) }));

    // 60 used + 41 incoming is one byte over; the file already stored counts.
    const second = await stage(uploadsDir, 41);
    const err = await db
      .transaction(tx => insertNoteSpaceFileInTx(tx, { ...fileInput(second, 41), noteId: note.id, actor: webActor(alice.id) }))
      .catch(e => e);
    expect(err).toBeInstanceOf(StorageQuotaExceeded);
    expect(err).toMatchObject({ usedBytes: 60, quotaBytes: 100, incomingBytes: 41 });
    await deleteUploadFilesAnyName(uploadsDir, [second.id], log);
    expect(existsSync(second.tempPath)).toBe(false);
    expect(existsSync(second.finalPath)).toBe(false);
    expect(await itemsOf(db, { kind: "user", id: alice.id })).toHaveLength(1);
    expect(await db.select().from(noteReferences).where(eq(noteReferences.noteId, note.id))).toHaveLength(1);

    // Exactly filling the quota passes.
    const third = await stage(uploadsDir, 40);
    await db.transaction(tx => insertNoteSpaceFileInTx(tx, { ...fileInput(third, 40), noteId: note.id, actor: webActor(alice.id) }));
    expect(await itemsOf(db, { kind: "user", id: alice.id })).toHaveLength(2);
  });

  it("note path in a group note charges the group space", async () => {
    const { db } = await freshDb();
    const uploadsDir = freshUploadsDir();
    const alice = await seedUser(db);
    const group = await seedGroup(db, "G", [{ userId: alice.id, role: "member" }]);
    await giveGroupQuota(db, group.id, 10);
    const note = await seedNote(db, { groupId: group.id });
    const staged = await stage(uploadsDir, 20);
    await expect(
      db.transaction(tx => insertNoteSpaceFileInTx(tx, { ...fileInput(staged, 20), noteId: note.id, actor: webActor(alice.id) })),
    ).rejects.toBeInstanceOf(StorageQuotaExceeded);
    await giveGroupQuota(db, group.id, null);
    await db.transaction(tx => insertNoteSpaceFileInTx(tx, { ...fileInput(staged, 20), noteId: note.id, actor: webActor(alice.id) }));
    const [item] = await itemsOf(db, { kind: "group", id: group.id });
    expect(item).toMatchObject({ id: staged.id, groupId: group.id, ownerId: null });
  });

  it("library path rechecks membership under the space row lock", async () => {
    const { db } = await freshDb();
    const uploadsDir = freshUploadsDir();
    const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const group = await seedGroup(db, "G", [{ userId: alice.id, role: "member" }]);
    const space: StorageSpace = { kind: "group", id: group.id };

    const ok = await stage(uploadsDir);
    await db.transaction(tx => insertLibraryFileInTx(tx, { ...fileInput(ok), space, userId: alice.id }));
    const [item] = await itemsOf(db, space);
    expect(item).toMatchObject({ id: ok.id, kind: "file", groupId: group.id, createdBy: alice.id });
    expect(existsSync(ok.finalPath)).toBe(true);
    expect(await db.select().from(noteReferences)).toHaveLength(0);
    expect(await db.select().from(noteReferenceEvents)).toHaveLength(0);

    // The role is lowered to read-only after the route's own check.
    const readOnly = await seedRole(db, group.id, "reader", { canRead: true });
    await setMemberRole(db, group.id, alice.id, readOnly);
    const denied = await stage(uploadsDir);
    const err = await db.transaction(tx => insertLibraryFileInTx(tx, { ...fileInput(denied), space, userId: alice.id })).catch(e => e);
    expect(err).toBeInstanceOf(TxAbort);
    expect(err).toMatchObject({ status: 403, errCode: "forbidden" });
    expect(existsSync(denied.finalPath)).toBe(false);
    expect(await itemsOf(db, space)).toHaveLength(1);

    // A user can only fill their own personal library.
    const own = await stage(uploadsDir);
    await db.transaction(tx => insertLibraryFileInTx(tx, { ...fileInput(own), space: { kind: "user", id: alice.id }, userId: alice.id }));
    const foreign = await stage(uploadsDir);
    await expect(
      db.transaction(tx => insertLibraryFileInTx(tx, { ...fileInput(foreign), space: { kind: "user", id: alice.id }, userId: bob.id })),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("library upload rechecks membership after the space row lock: a demotion committed while it waited is a 403", async () => {
    const { db, pool } = await freshDb();
    const uploadsDir = freshUploadsDir();
    const alice = await seedUser(db);
    const group = await seedGroup(db, "G", [{ userId: alice.id, role: "member" }]);
    const readOnly = await seedRole(db, group.id, "reader", { canRead: true });
    const space: StorageSpace = { kind: "group", id: group.id };
    const staged = await stage(uploadsDir);

    // The holder does what a role change does: lockGroup (FOR UPDATE on the groups row), then the change, then commit.
    const holder = await db.$client.connect();
    let outcome: Promise<unknown>;
    try {
      await holder.query("begin");
      await holder.query("select id from groups where id = $1 for update", [group.id]);
      outcome = db.transaction(tx => insertLibraryFileInTx(tx, { ...fileInput(staged), space, userId: alice.id })).catch(e => e);
      expect(await waitForBlockedOrSettled(pool, outcome)).toBe("blocked");
      await holder.query("update group_members set role_id = $1 where group_id = $2 and user_id = $3", [readOnly, group.id, alice.id]);
      await holder.query("commit");
    } finally {
      holder.release();
    }
    const err = await outcome;
    expect(err).toBeInstanceOf(TxAbort);
    expect(err).toMatchObject({ status: 403, errCode: "forbidden" });
    expect(existsSync(staged.finalPath)).toBe(false);
    expect(await itemsOf(db, space)).toHaveLength(0);
  });

  it("library upload waits for a group being deleted and then 404s", async () => {
    const { db, pool } = await freshDb();
    const uploadsDir = freshUploadsDir();
    const alice = await seedUser(db);
    const group = await seedGroup(db, "G", [{ userId: alice.id, role: "member" }]);
    const space: StorageSpace = { kind: "group", id: group.id };
    const staged = await stage(uploadsDir);

    const holder = await db.$client.connect();
    let outcome: Promise<unknown>;
    try {
      await holder.query("begin");
      await holder.query("select id from groups where id = $1 for update", [group.id]);
      outcome = db.transaction(tx => insertLibraryFileInTx(tx, { ...fileInput(staged), space, userId: alice.id })).catch(e => e);
      expect(await waitForBlockedOrSettled(pool, outcome)).toBe("blocked");
      await holder.query("delete from groups where id = $1", [group.id]);
      await holder.query("commit");
    } finally {
      holder.release();
    }
    const err = await outcome;
    expect(err).toBeInstanceOf(TxAbort);
    expect(err).toMatchObject({ status: 404, errCode: "not_found" });
    expect(existsSync(staged.finalPath)).toBe(false);
    expect(await db.select().from(spaceItems).where(eq(spaceItems.groupId, group.id))).toHaveLength(0);
  });
});
