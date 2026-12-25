/**
 * Group deletion (delete-all and transfer, including the same-URL merge) and note copy x library items and references.
 * Race cases prove the overlap through `waitForBlockedOrSettled` inside the hook and assert `"blocked"` at the end.
 */
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { eq, inArray, or } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { describe, expect, it } from "vitest";
import { noteReferenceEvents, noteReferences, notes, spaceItems } from "../src/db/schema.js";
import type { GroupHookCtx, GroupRacePoint } from "../src/groups/test-hook.js";
import { uploadFilePath } from "../src/uploads/service.js";
import { buildTestApp } from "./helpers.js";
import { seedFolder, setNoteFolder } from "./folder-helpers.js";
import { cookieOf, seedGroup, seedNote, seedShare, seedUser, spyCollabHooks, waitForBlockedOrSettled, waitForLockWaiters } from "./group-helpers.js";
import { giveUserQuota, seedAttachment, seedSpaceItem } from "./storage-helpers.js";
import { insertLibraryFile, itemExtractionRow, itemSegmentsOf, seedItemExtraction } from "./extraction-helpers.js";

type Handler = (p: GroupRacePoint, ctx: GroupHookCtx) => Promise<void>;

async function build() {
  const box: { handler: Handler } = { handler: async () => {} };
  const built = await buildTestApp({ collabHooks: spyCollabHooks(), groupTestHook: (p, c) => box.handler(p, c) });
  return { ...built, box, pool: built.db.$client };
}

const transfer = async (app: FastifyInstance, groupId: string, userId: string, transferTo: string) =>
  app.inject({ method: "DELETE", url: `/api/groups/${groupId}`, cookies: await cookieOf(userId), payload: { mode: "transfer", transferTo } });
const deleteAll = async (app: FastifyInstance, groupId: string, userId: string) =>
  app.inject({ method: "DELETE", url: `/api/groups/${groupId}`, cookies: await cookieOf(userId), payload: { mode: "delete" } });
const copy = async (app: FastifyInstance, noteId: string, userId: string, payload: Record<string, unknown> = {}) =>
  app.inject({ method: "POST", url: `/api/notes/${noteId}/copy`, cookies: await cookieOf(userId), payload });
const addLink = async (app: FastifyInstance, noteId: string, userId: string, url: string) =>
  app.inject({ method: "POST", url: `/api/notes/${noteId}/references/links`, cookies: await cookieOf(userId), payload: { url } });

const refsOf = (db: Awaited<ReturnType<typeof build>>["db"], noteId: string) => db.select().from(noteReferences).where(eq(noteReferences.noteId, noteId));

describe("group deletion x library items", () => {
  it("delete-all removes the group's items and files; events elsewhere show deleted", async () => {
    const { app, db, uploadsDir } = await build();
    const alice = await seedUser(db);
    const g = await seedGroup(db, "G", [{ userId: alice.id, role: "admin" }]);
    const host = await seedNote(db, { groupId: g.id });
    const file = await seedSpaceItem(db, { kind: "group", id: g.id }, { size: 5 });
    const link = await seedSpaceItem(db, { kind: "group", id: g.id }, { url: "https://a.example/x" });
    await writeFile(uploadFilePath(uploadsDir, file), "hello");
    await db.insert(noteReferences).values([{ noteId: host.id, targetItemId: file }, { noteId: host.id, targetItemId: link }]);
    const personal = await seedNote(db, { ownerId: alice.id });
    await db.insert(noteReferenceEvents).values({ noteId: personal.id, userId: alice.id, action: "add", source: "web", targetKind: "file", targetId: file });
    const eventsUrl = `/api/notes/${personal.id}/references/events`;
    const before = await app.inject({ method: "GET", url: eventsUrl, cookies: await cookieOf(alice.id) });
    expect(before.json().events[0].target.state).toBe("visible");

    const res = await deleteAll(app, g.id, alice.id);

    expect(res.statusCode).toBe(204);
    expect(await db.select().from(spaceItems).where(inArray(spaceItems.id, [file, link]))).toEqual([]);
    expect(await db.select().from(noteReferences)).toEqual([]);
    expect(existsSync(uploadFilePath(uploadsDir, file))).toBe(false);
    const after = await app.inject({ method: "GET", url: eventsUrl, cookies: await cookieOf(alice.id) });
    expect(after.json().events[0].target.state).toBe("deleted");
  });

  it("transfer moves items to the recipient and blocks when attachments plus space files don't fit", async () => {
    const { app, db, uploadsDir } = await build();
    const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const g = await seedGroup(db, "G", [{ userId: alice.id, role: "admin" }, { userId: bob.id, role: "admin" }]);
    const note = await seedNote(db, { groupId: g.id });
    await seedAttachment(db, uploadsDir, note.id, alice.id, 300, { noFile: true });
    const file = await seedSpaceItem(db, { kind: "group", id: g.id }, { size: 800 });
    const link = await seedSpaceItem(db, { kind: "group", id: g.id }, { url: "https://a.example/x" });
    await giveUserQuota(db, bob.id, 1000);

    const blocked = await transfer(app, g.id, alice.id, bob.id);

    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe("storage_quota_exceeded");
    const still = await db.select({ id: spaceItems.id, groupId: spaceItems.groupId, ownerId: spaceItems.ownerId }).from(spaceItems).where(inArray(spaceItems.id, [file, link]));
    expect(still.every(r => r.groupId === g.id && r.ownerId === null)).toBe(true);
    expect((await db.select({ groupId: notes.groupId }).from(notes).where(eq(notes.id, note.id)))[0]!.groupId).toBe(g.id);

    await giveUserQuota(db, bob.id, 1100);
    const ok = await transfer(app, g.id, alice.id, bob.id);

    expect(ok.statusCode).toBe(204);
    const moved = await db.select({ id: spaceItems.id, groupId: spaceItems.groupId, ownerId: spaceItems.ownerId }).from(spaceItems).where(inArray(spaceItems.id, [file, link]));
    expect(moved).toHaveLength(2);
    expect(moved.every(r => r.groupId === null && r.ownerId === bob.id)).toBe(true);
  });

  it("transfer merges a URL the recipient already has: references repointed, duplicates keep the earlier row, events retargeted, the group link deleted, the recipient's title kept", async () => {
    const { app, db } = await build();
    const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const g = await seedGroup(db, "G", [{ userId: alice.id, role: "admin" }, { userId: bob.id, role: "admin" }]);
    const url = "https://same.example/page";
    const [mine] = await db.insert(spaceItems).values({ ownerId: bob.id, kind: "link", url, title: "Mine" }).returning({ id: spaceItems.id });
    const [theirs] = await db.insert(spaceItems).values({ groupId: g.id, kind: "link", url, title: "Theirs" }).returning({ id: spaceItems.id });
    const other = await seedSpaceItem(db, { kind: "group", id: g.id }, { url: "https://other.example/" });
    const r = mine!.id;
    const gl = theirs!.id;
    const [nOnly, nBothGroupEarlier, nBothMineEarlier, nTie] = await Promise.all([1, 2, 3, 4].map(() => seedNote(db, { groupId: g.id })));
    const early = new Date("2026-01-01T00:00:00Z");
    const late = new Date("2026-02-01T00:00:00Z");
    const insertRef = async (noteId: string, targetItemId: string, addedAt: Date) =>
      (await db.insert(noteReferences).values({ noteId, targetItemId, addedAt }).returning({ id: noteReferences.id }))[0]!.id;
    const onlyRef = await insertRef(nOnly.id, gl, early);
    const keepG = await insertRef(nBothGroupEarlier.id, gl, early);
    const dropMine = await insertRef(nBothGroupEarlier.id, r, late);
    const dropG = await insertRef(nBothMineEarlier.id, gl, late);
    const keepMine = await insertRef(nBothMineEarlier.id, r, early);
    const tieG = await insertRef(nTie.id, gl, early);
    const tieMine = await insertRef(nTie.id, r, early);
    const tieKeep = tieG < tieMine ? tieG : tieMine;
    const event = (noteId: string, referenceId: string | null, targetId: string) =>
      db.insert(noteReferenceEvents).values({ noteId, userId: alice.id, action: "add", source: "web", targetKind: "link", targetId, referenceId });
    await event(nOnly.id, onlyRef, gl);
    await event(nBothMineEarlier.id, dropG, gl);

    const res = await transfer(app, g.id, alice.id, bob.id);

    expect(res.statusCode).toBe(204);
    const items = await db.select().from(spaceItems).where(or(eq(spaceItems.ownerId, bob.id), eq(spaceItems.id, gl)));
    expect(items.map(i => i.id).sort()).toEqual([r, other].sort());
    expect(items.find(i => i.id === r)!.title).toBe("Mine");
    expect(items.find(i => i.id === other)!.ownerId).toBe(bob.id);
    const refId = async (noteId: string) => (await refsOf(db, noteId)).map(x => ({ id: x.id, target: x.targetItemId }));
    expect(await refId(nOnly.id)).toEqual([{ id: onlyRef, target: r }]);
    expect(await refId(nBothGroupEarlier.id)).toEqual([{ id: keepG, target: r }]);
    expect(await refId(nBothMineEarlier.id)).toEqual([{ id: keepMine, target: r }]);
    expect(await refId(nTie.id)).toEqual([{ id: tieKeep, target: r }]);
    expect(await db.select({ id: noteReferences.id }).from(noteReferences).where(inArray(noteReferences.id, [dropMine, dropG]))).toEqual([]);
    const events = await db.select().from(noteReferenceEvents);
    expect(events.map(e => e.targetId)).toEqual([r, r]);
    expect(events.find(e => e.noteId === nOnly.id)!.referenceId).toBe(onlyRef);
    expect(events.find(e => e.noteId === nBothMineEarlier.id)!.referenceId).toBeNull();
  });

  it("transfer with only links still serializes with a concurrent add of the same URL in the recipient's space", async () => {
    const { app, db, box, pool } = await build();
    const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const g = await seedGroup(db, "G", [{ userId: alice.id, role: "admin" }, { userId: bob.id, role: "admin" }]);
    const url = "https://race.example/";
    await db.insert(spaceItems).values({ groupId: g.id, kind: "link", url });
    const bobNote = await seedNote(db, { ownerId: bob.id });
    let second: Promise<LightMyRequestResponse> | undefined;
    let interleave: string | undefined;
    box.handler = async (p, ctx) => {
      if (p !== "storage-space-locked" || ctx.groupId !== g.id || second) return;
      second = addLink(app, bobNote.id, bob.id, url);
      interleave = await waitForBlockedOrSettled(pool, second);
    };

    const moved = await transfer(app, g.id, alice.id, bob.id);
    const added = await second!;

    expect(interleave).toBe("blocked");
    expect(moved.statusCode).toBe(204);
    expect(added.statusCode).toBeLessThan(300);
    const rows = await db.select({ ownerId: spaceItems.ownerId }).from(spaceItems).where(eq(spaceItems.url, url));
    expect(rows).toEqual([{ ownerId: bob.id }]);
    expect(await refsOf(db, bobNote.id)).toHaveLength(1);
  });

  it("transfer whose link merge collides with a concurrent add of the recipient's link to the same note answers 409 server_busy and changes nothing", async () => {
    const { app, db, box, pool } = await build();
    const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const g = await seedGroup(db, "G", [{ userId: alice.id, role: "admin" }, { userId: bob.id, role: "admin" }]);
    const url = "https://collide.example/";
    const [mine] = await db.insert(spaceItems).values({ ownerId: bob.id, kind: "link", url }).returning({ id: spaceItems.id });
    const [theirs] = await db.insert(spaceItems).values({ groupId: g.id, kind: "link", url }).returning({ id: spaceItems.id });
    const bobNote = await seedNote(db, { ownerId: bob.id });
    await db.insert(noteReferences).values({ noteId: bobNote.id, targetItemId: theirs!.id });
    const concurrent = await pool.connect();
    let committed: Promise<void> | undefined;
    box.handler = async (p, ctx) => {
      if (p !== "storage-space-locked" || ctx.groupId !== g.id || committed) return;
      await concurrent.query("begin");
      await concurrent.query("insert into note_references (note_id, target_item_id) values ($1, $2)", [bobNote.id, mine!.id]);
      committed = waitForLockWaiters(pool, 1).then(() => concurrent.query("commit")).then(() => undefined);
    };

    const res = await transfer(app, g.id, alice.id, bob.id);
    await committed;
    concurrent.release();

    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("server_busy");
    expect((await refsOf(db, bobNote.id)).map(r => r.targetItemId)).toEqual(expect.arrayContaining([theirs!.id, mine!.id]));
    expect(await db.select({ id: spaceItems.id }).from(spaceItems).where(eq(spaceItems.groupId, g.id))).toHaveLength(1);
  });

  it("transfer keeps a library file's extracted text under the same id", async () => {
    const { app, db, pool } = await build();
    const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const g = await seedGroup(db, "G", [{ userId: alice.id, role: "admin" }, { userId: bob.id, role: "admin" }]);
    const file = await insertLibraryFile(db, { groupId: g.id });
    await seedItemExtraction(db, file, { status: "done", pageCount: 2, segments: [{ number: 1, source: "text_layer", text: "ledger" }, { number: 2, source: "ocr", text: "minutes" }] });
    const row = await itemExtractionRow(pool, file);
    const segments = await itemSegmentsOf(pool, file);

    const res = await transfer(app, g.id, alice.id, bob.id);

    expect(res.statusCode).toBe(204);
    expect(await db.select({ id: spaceItems.id, ownerId: spaceItems.ownerId, groupId: spaceItems.groupId }).from(spaceItems)).toEqual([{ id: file, ownerId: bob.id, groupId: null }]);
    expect(await itemExtractionRow(pool, file)).toEqual(row);
    expect(await itemSegmentsOf(pool, file)).toEqual(segments);
  });

  it("delete-all and deleting a library file take the file's extracted text with them", async () => {
    const { app, db, pool } = await build();
    const alice = await seedUser(db);
    const g = await seedGroup(db, "G", [{ userId: alice.id, role: "admin" }]);
    const inGroup = await insertLibraryFile(db, { groupId: g.id });
    const personal = await insertLibraryFile(db, { ownerId: alice.id });
    const kept = await insertLibraryFile(db, { ownerId: alice.id });
    for (const id of [inGroup, personal, kept]) await seedItemExtraction(db, id, { status: "done", segments: [{ number: 1, source: "text_layer" }, { number: 2, source: "none" }] });
    const keptBefore = { row: await itemExtractionRow(pool, kept), segments: await itemSegmentsOf(pool, kept) };

    expect((await deleteAll(app, g.id, alice.id)).statusCode).toBe(204);
    expect((await app.inject({ method: "DELETE", url: `/api/space-items/${personal}`, cookies: await cookieOf(alice.id) })).statusCode).toBe(204);

    for (const id of [inGroup, personal]) {
      expect(await itemExtractionRow(pool, id)).toBeUndefined();
      expect(await itemSegmentsOf(pool, id)).toEqual([]);
    }
    expect({ row: await itemExtractionRow(pool, kept), segments: await itemSegmentsOf(pool, kept) }).toEqual(keptBefore);
  });
});

describe("note copy x references", () => {
  it("copy copies references of all three kinds with the copier as adder, no events; cross-space copy keeps them", async () => {
    const { app, db } = await build();
    const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const src = await seedNote(db, { ownerId: alice.id });
    const target = await seedNote(db, { ownerId: alice.id });
    const file = await seedSpaceItem(db, { kind: "user", id: alice.id }, { size: 5 });
    const link = await seedSpaceItem(db, { kind: "user", id: alice.id }, { url: "https://a.example/x" });
    await seedShare(db, src.id, bob.id, "viewer");
    await db.insert(noteReferences).values([
      { noteId: src.id, targetNoteId: target.id, addedBy: alice.id },
      { noteId: src.id, targetItemId: file, addedBy: alice.id },
      { noteId: src.id, targetItemId: link, addedBy: alice.id },
    ]);

    const own = await copy(app, src.id, alice.id);
    const cross = await copy(app, src.id, bob.id);

    expect([own.statusCode, cross.statusCode]).toEqual([201, 201]);
    for (const [res, adder] of [[own, alice.id], [cross, bob.id]] as const) {
      const refs = await refsOf(db, res.json().id);
      expect(refs.map(r => r.targetNoteId ?? r.targetItemId).sort()).toEqual([target.id, file, link].sort());
      expect(refs.every(r => r.addedBy === adder)).toBe(true);
    }
    expect(await db.select().from(noteReferenceEvents)).toEqual([]);
    expect(await refsOf(db, src.id)).toHaveLength(3);
  });

  it("a group source moved to another space before the copy locks it is 404", async () => {
    const { app, db, box } = await build();
    const alice = await seedUser(db);
    const [g1, g2] = await Promise.all([seedGroup(db, "G1", [{ userId: alice.id, role: "admin" }]), seedGroup(db, "G2", [{ userId: alice.id, role: "admin" }])]);
    const src = await seedNote(db, { groupId: g1.id });
    box.handler = async p => {
      if (p === "note-copy-source-read") await db.update(notes).set({ groupId: g2.id }).where(eq(notes.id, src.id));
    };

    const res = await copy(app, src.id, alice.id);

    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("not_found");
    expect(await db.select({ id: notes.id }).from(notes)).toEqual([{ id: src.id }]);
  });

  describe.each([true, false])("copying a group note to a personal space while the group is deleted (delete all), references: %s", withRefs => {
    const seedScene = async () => {
      const built = await build();
      const alice = await seedUser(built.db);
      const g = await seedGroup(built.db, "G", [{ userId: alice.id, role: "admin" }]);
      // The deletion locks notes by ascending id, so the referenced note must sort first.
      const [lowId, highId] = [randomUUID(), randomUUID()].sort() as [string, string];
      const target = await seedNote(built.db, { groupId: g.id }, { id: lowId });
      const src = await seedNote(built.db, { groupId: g.id }, { id: highId });
      if (withRefs) await built.db.insert(noteReferences).values({ noteId: src.id, targetNoteId: target.id, addedBy: alice.id });
      return { ...built, alice, g, src };
    };

    it("copy holding the source while the deletion starts: no deadlock, copy 201 then the deletion 204", async () => {
      const s = await seedScene();
      let second: Promise<LightMyRequestResponse> | undefined;
      let interleave: string | undefined;
      s.box.handler = async p => {
        if (p !== "note-copy-locked" || second) return;
        second = deleteAll(s.app, s.g.id, s.alice.id);
        interleave = await waitForBlockedOrSettled(s.pool, second);
      };

      const copied = await copy(s.app, s.src.id, s.alice.id);
      const deleted = await second!;

      expect(interleave).toBe("blocked");
      expect([copied.statusCode, deleted.statusCode]).toEqual([201, 204]);
    });

    it("deletion holds the group first, the copy queues behind it: copy 404, deletion 204", async () => {
      const s = await seedScene();
      let second: Promise<LightMyRequestResponse> | undefined;
      let interleave: string | undefined;
      s.box.handler = async p => {
        if (p !== "group-delete-locked" || second) return;
        second = copy(s.app, s.src.id, s.alice.id);
        interleave = await waitForBlockedOrSettled(s.pool, second);
      };

      const deleted = await deleteAll(s.app, s.g.id, s.alice.id);
      const copied = await second!;

      expect(interleave).toBe("blocked");
      expect([deleted.statusCode, copied.statusCode]).toEqual([204, 404]);
    });
  });

  it.each([true, false])("copy holding the source while its folder is deleted: no deadlock, both succeed (references: %s)", async withRefs => {
    const { app, db, box, pool } = await build();
    const alice = await seedUser(db);
    const folder = (await seedFolder(db, { personal: alice.id }, { name: "F" })).id;
    // Folder delete locks its notes by ascending id, so the referenced note sorts first.
    const [lowId, highId] = [randomUUID(), randomUUID()].sort() as [string, string];
    const target = await seedNote(db, { ownerId: alice.id }, { id: lowId });
    const src = await seedNote(db, { ownerId: alice.id }, { id: highId });
    await setNoteFolder(pool, target.id, folder);
    await setNoteFolder(pool, src.id, folder);
    if (withRefs) await db.insert(noteReferences).values({ noteId: src.id, targetNoteId: target.id, addedBy: alice.id });
    let second: Promise<LightMyRequestResponse> | undefined;
    let interleave: string | undefined;
    box.handler = async p => {
      if (p !== "note-copy-locked" || second) return;
      second = app.inject({ method: "DELETE", url: `/api/folders/${folder}`, cookies: await cookieOf(alice.id) });
      interleave = await waitForBlockedOrSettled(pool, second);
    };

    const copied = await copy(app, src.id, alice.id);
    const deleted = await second!;

    expect(interleave).toBe("blocked");
    expect([copied.statusCode, deleted.statusCode]).toEqual([201, 200]);
  });

  it("deleting a group while a copy holds library items it references: the deletion waits and both succeed", async () => {
    const { app, db, box, pool } = await build();
    const alice = await seedUser(db);
    const g = await seedGroup(db, "G", [{ userId: alice.id, role: "admin" }]);
    const src = await seedNote(db, { ownerId: alice.id });
    const items = [await seedSpaceItem(db, { kind: "group", id: g.id }, { url: "https://a.example/1" }), await seedSpaceItem(db, { kind: "group", id: g.id }, { url: "https://a.example/2" })];
    await db.insert(noteReferences).values(items.map(i => ({ noteId: src.id, targetItemId: i })));
    let second: Promise<LightMyRequestResponse> | undefined;
    let interleave: string | undefined;
    box.handler = async p => {
      if (p !== "note-copy-locked" || second) return;
      second = deleteAll(app, g.id, alice.id);
      interleave = await waitForBlockedOrSettled(pool, second);
    };

    const copied = await copy(app, src.id, alice.id);
    const deleted = await second!;

    expect(interleave).toBe("blocked");
    expect([copied.statusCode, deleted.statusCode]).toEqual([201, 204]);
    expect(await refsOf(db, copied.json().id)).toEqual([]);
  });

  it("copy skips a referenced note purged before the copy locks it", async () => {
    const { app, db, box } = await build();
    const alice = await seedUser(db);
    const src = await seedNote(db, { ownerId: alice.id });
    const gone = await seedNote(db, { ownerId: alice.id });
    const kept = await seedNote(db, { ownerId: alice.id });
    await db.insert(noteReferences).values([{ noteId: src.id, targetNoteId: gone.id }, { noteId: src.id, targetNoteId: kept.id }]);
    box.handler = async p => {
      if (p !== "note-copy-references-read") return;
      await db.update(notes).set({ deletedAt: new Date() }).where(eq(notes.id, gone.id));
      const purged = await app.inject({ method: "POST", url: "/api/trash/purge", cookies: await cookieOf(alice.id), payload: { ids: [gone.id] } });
      expect(purged.json().purged).toEqual([gone.id]);
    };

    const res = await copy(app, src.id, alice.id);

    expect(res.statusCode).toBe(201);
    expect((await refsOf(db, res.json().id)).map(r => r.targetNoteId)).toEqual([kept.id]);
  });
});

describe("permanent deletion x references", () => {
  it("permanently deleting a note removes its references and references to it; items stay", async () => {
    const { app, db } = await build();
    const alice = await seedUser(db);
    const [n1, n2, n3] = await Promise.all([1, 2, 3].map(() => seedNote(db, { ownerId: alice.id })));
    const item = await seedSpaceItem(db, { kind: "user", id: alice.id }, { url: "https://a.example/x" });
    await db.insert(noteReferences).values([
      { noteId: n1.id, targetNoteId: n2.id },
      { noteId: n1.id, targetItemId: item },
      { noteId: n3.id, targetNoteId: n1.id },
      { noteId: n3.id, targetItemId: item },
    ]);
    await db.update(notes).set({ deletedAt: new Date() }).where(eq(notes.id, n1.id));

    const res = await app.inject({ method: "POST", url: "/api/trash/purge", cookies: await cookieOf(alice.id), payload: { ids: [n1.id] } });

    expect(res.json().purged).toEqual([n1.id]);
    const left = await db.select().from(noteReferences);
    expect(left.map(r => [r.noteId, r.targetNoteId, r.targetItemId])).toEqual([[n3.id, null, item]]);
    expect(await db.select({ id: spaceItems.id }).from(spaceItems)).toEqual([{ id: item }]);
  });
});
