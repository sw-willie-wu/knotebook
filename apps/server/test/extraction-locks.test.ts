import { describe, expect, it } from "vitest";
import type { Pool } from "pg";
import type { Db } from "../src/db/index.js";
import { deleteNotesInTx } from "../src/notes/tx/delete-notes.js";
import { trashNotesInTx } from "../src/notes/tx/trash.js";
import { eq, sql } from "drizzle-orm";
import { noteReferences, spaceItems } from "../src/db/schema.js";
import { deleteGroupWithNotesInTx, transferGroupInTx } from "../src/groups/tx/delete-group.js";
import { claimNextInTx } from "../src/extraction/tx/claim.js";
import { queueRerecognizeInTx } from "../src/extraction/tx/rerecognize.js";
import type { ExtractionTxHooks } from "../src/extraction/tx/write-result.js";
import { deleteSpaceItemInTx } from "../src/space-items/tx/library.js";
import { DEFAULT_STORAGE_LOCK_TIMEOUT_MS } from "../src/storage/tx/quota.js";
import { buildTestApp, freshDb } from "./helpers.js";
import { cookieOf, seedGroup, seedNote, seedUser, waitForBlockedOrSettled } from "./group-helpers.js";
import {
  candidateParams, claimNext, extractionRow, insertLibraryFile, insertUpload, itemExtractionRow, itemSegmentsOf, seedItemExtraction, seg, segmentsOf, successBody,
  writeResult,
} from "./extraction-helpers.js";

/**
 * Starts `other` from inside the hook and returns once it is waiting on a lock this transaction holds, so the interleaving is real;
 * the hooked transaction then carries on and `other` finishes after it commits.
 */
function holdWhile(pool: Pool, start: () => Promise<unknown>) {
  const state: { other?: Promise<unknown>; interleave?: string } = {};
  const hook = async () => {
    state.other = start();
    state.interleave = await waitForBlockedOrSettled(pool, state.other);
  };
  return { state, hook };
}

async function scene() {
  const fresh = await freshDb();
  const alice = await seedUser(fresh.db);
  return { ...fresh, alice };
}

const deleteNotes = (db: Db, ids: string[]) => db.transaction(tx => deleteNotesInTx(tx, ids));

describe("extraction transactions and note locks", () => {
  it("claim transaction and note delete do not deadlock", async () => {
    const { db, pool, alice } = await scene();
    const note = await seedNote(db, { ownerId: alice.id });
    const up = await insertUpload(db, note.id, alice.id);
    const { state, hook } = holdWhile(pool, () => deleteNotes(db, [note.id]));
    const hooks: ExtractionTxHooks = { afterClaimNotesLocked: hook };

    const claim = await claimNext(db, undefined, hooks);
    expect(state.interleave).toBe("blocked");
    expect(claim?.file).toMatchObject({ uploadId: up });
    expect(await state.other).toEqual([up]);
    expect(await extractionRow(pool, up)).toBeUndefined();
  });

  it("claim waiting on a note delete that holds the note first returns null and claims nothing", async () => {
    const { db, pool, alice } = await scene();
    const note = await seedNote(db, { ownerId: alice.id });
    const up = await insertUpload(db, note.id, alice.id);

    const holder = await pool.connect();
    let claim: ReturnType<typeof claimNext> | undefined;
    try {
      await holder.query("begin");
      await holder.query(`select id from notes where id = $1 for update`, [note.id]);
      claim = claimNext(db);
      expect(await waitForBlockedOrSettled(pool, claim)).toBe("blocked");
      await holder.query(`delete from uploads where note_id = $1`, [note.id]);
      await holder.query(`delete from notes where id = $1`, [note.id]);
      await holder.query("commit");
    } catch (e) {
      await holder.query("rollback");
      throw e;
    } finally {
      holder.release();
    }
    expect(await claim).toBeNull();
    expect(await extractionRow(pool, up)).toBeUndefined();
    expect((await pool.query(`select count(*)::int as n from attachment_extractions`)).rows[0].n).toBe(0);
  });

  it("claim transaction and group delete with notes do not deadlock", async () => {
    const { db, pool, alice } = await scene();
    const group = await seedGroup(db, "Extraction group", [{ userId: alice.id, role: "admin" }]);
    const note = await seedNote(db, { groupId: group.id });
    const up = await insertUpload(db, note.id, alice.id);
    const { state, hook } = holdWhile(pool, () => db.transaction(tx => deleteGroupWithNotesInTx(tx, { groupId: group.id, lockTimeoutMs: 10_000 })));

    const claim = await claimNext(db, undefined, { afterClaimNotesLocked: hook });
    expect(state.interleave).toBe("blocked");
    expect(claim?.file).toMatchObject({ uploadId: up });
    expect(await state.other).toMatchObject({ noteIds: [note.id], uploadIds: [up] });
    expect(await extractionRow(pool, up)).toBeUndefined();
  });

  it("result write and note delete do not deadlock", async () => {
    const { db, pool, alice } = await scene();
    const note = await seedNote(db, { ownerId: alice.id });
    const up = await insertUpload(db, note.id, alice.id);
    const claim = await claimNext(db);
    const { state, hook } = holdWhile(pool, () => deleteNotes(db, [note.id]));

    const outcome = await writeResult(db, { kind: "success", claim: claim!, body: successBody([seg(1, "text_layer"), seg(2, "none")]) }, { afterResultNotesLocked: hook });
    expect(state.interleave).toBe("blocked");
    expect(outcome).toBe("replaced");
    expect(await state.other).toEqual([up]);
    expect(await extractionRow(pool, up)).toBeUndefined();
    expect(await segmentsOf(pool, up)).toEqual([]);
  });

  it("note delete arriving while the result write holds the search state row waits, and both finish", async () => {
    const { db, pool, alice } = await scene();
    const note = await seedNote(db, { ownerId: alice.id });
    const up = await insertUpload(db, note.id, alice.id);
    const claim = await claimNext(db);
    const { state, hook } = holdWhile(pool, () => deleteNotes(db, [note.id]));

    const outcome = await writeResult(db, { kind: "success", claim: claim!, body: successBody([seg(1, "text_layer")]) }, { afterResultStateLocked: hook });
    expect(state.interleave).toBe("blocked");
    expect(outcome).toBe("replaced");
    expect(await state.other).toEqual([up]);
    expect(await extractionRow(pool, up)).toBeUndefined();
    expect((await pool.query(`select count(*)::int as n from note_search_state where note_id = $1`, [note.id])).rows[0].n).toBe(0);
  });

  it("trash waits for the result write and both succeed", async () => {
    const { db, pool, alice } = await scene();
    const note = await seedNote(db, { ownerId: alice.id });
    const up = await insertUpload(db, note.id, alice.id);
    const claim = await claimNext(db);
    const { state, hook } = holdWhile(pool, () => db.transaction(tx => trashNotesInTx(tx, { ids: [note.id], by: alice.id })));

    const outcome = await writeResult(db, { kind: "success", claim: claim!, body: successBody([seg(1, "text_layer")]) }, { afterResultNotesLocked: hook });
    expect(state.interleave).toBe("blocked");
    expect(outcome).toBe("replaced");
    expect(await state.other).toMatchObject({ trashed: [note.id] });
    expect(await extractionRow(pool, up)).toMatchObject({ status: "done", claimed_at: null });
    expect(await segmentsOf(pool, up)).toHaveLength(1);
    expect((await pool.query(`select deleted_at is not null as trashed from notes where id = $1`, [note.id])).rows[0].trashed).toBe(true);
  });
});

describe("library file extraction and space item locks", () => {
  const extractionRows = async (pool: Pool) => (await pool.query(`select count(*)::int as n from space_item_extractions`)).rows[0].n as number;
  const groupScene = async () => {
    const s = await scene();
    const bob = await seedUser(s.db);
    const group = await seedGroup(s.db, "Library group", [{ userId: s.alice.id, role: "admin" }, { userId: bob.id, role: "admin" }]);
    const item = await insertLibraryFile(s.db, { groupId: group.id });
    return { ...s, bob, group, item };
  };
  const deleteGroup = (db: Db, groupId: string) => db.transaction(tx => deleteGroupWithNotesInTx(tx, { groupId, lockTimeoutMs: 10_000 }));
  const transferTo = (db: Db, groupId: string, recipient: string, by: string) =>
    db.transaction(tx => transferGroupInTx(tx, { groupId, transferTo: recipient, by, fallbackFolderName: "Group", lockTimeoutMs: DEFAULT_STORAGE_LOCK_TIMEOUT_MS }));
  const itemRow = async (pool: Pool, id: string) =>
    (await pool.query(`select id, owner_id, group_id from space_items where id = $1`, [id])).rows[0] as { id: string; owner_id: string | null; group_id: string | null } | undefined;

  it("result write and deleting the file do not deadlock; the delete removes what was written", async () => {
    const { db, pool, alice } = await scene();
    const item = await insertLibraryFile(db, { ownerId: alice.id });
    const claim = await claimNext(db);
    const { state, hook } = holdWhile(pool, () => db.transaction(tx => deleteSpaceItemInTx(tx, { itemId: item, userId: alice.id })));

    const outcome = await writeResult(db, { kind: "success", claim: claim!, body: successBody([seg(1, "text_layer"), seg(2, "none")]) }, { afterResultItemRowLocked: hook });
    expect(state.interleave).toBe("blocked");
    expect(outcome).toBe("replaced");
    expect(await state.other).toEqual({ kind: "file" });
    expect(await itemExtractionRow(pool, item)).toBeUndefined();
    expect(await itemSegmentsOf(pool, item)).toEqual([]);
  });

  it("claim of a library file and deleting the file do not deadlock", async () => {
    const { db, pool, alice } = await scene();
    const item = await insertLibraryFile(db, { ownerId: alice.id });
    const { state, hook } = holdWhile(pool, () => db.transaction(tx => deleteSpaceItemInTx(tx, { itemId: item, userId: alice.id })));

    const claim = await claimNext(db, undefined, { afterClaimItemLocked: hook });
    expect(state.interleave).toBe("blocked");
    expect(claim?.file).toEqual({ kind: "item", itemId: item });
    expect(await state.other).toEqual({ kind: "file" });
    expect(await itemExtractionRow(pool, item)).toBeUndefined();
    expect(await extractionRows(pool)).toBe(0);
  });

  it("claim of a library file and group delete with notes do not deadlock", async () => {
    const { db, pool, group, item } = await groupScene();
    const { state, hook } = holdWhile(pool, () => deleteGroup(db, group.id));

    const claim = await claimNext(db, undefined, { afterClaimItemLocked: hook });
    expect(state.interleave).toBe("blocked");
    expect(claim?.file).toEqual({ kind: "item", itemId: item });
    expect(await state.other).toMatchObject({ spaceFileIds: [item] });
    expect(await extractionRows(pool)).toBe(0);
  });

  it("result write and group delete with notes do not deadlock", async () => {
    const { db, pool, group, item } = await groupScene();
    const claim = await claimNext(db);
    const { state, hook } = holdWhile(pool, () => deleteGroup(db, group.id));

    const outcome = await writeResult(db, { kind: "success", claim: claim!, body: successBody([seg(1, "text_layer"), seg(2, "ocr")]) }, { afterResultItemRowLocked: hook });
    expect(state.interleave).toBe("blocked");
    expect(outcome).toBe("replaced");
    expect(await state.other).toMatchObject({ spaceFileIds: [item] });
    expect(await itemExtractionRow(pool, item)).toBeUndefined();
    expect(await itemSegmentsOf(pool, item)).toEqual([]);
  });

  it("claim of a library file and group transfer: the transfer waits, both finish, the id stays", async () => {
    const { db, pool, alice, bob, group, item } = await groupScene();
    const { state, hook } = holdWhile(pool, () => transferTo(db, group.id, bob.id, alice.id));

    const claim = await claimNext(db, undefined, { afterClaimItemLocked: hook });
    expect(state.interleave).toBe("blocked");
    expect(claim?.file).toEqual({ kind: "item", itemId: item });
    await state.other;
    const row = await itemExtractionRow(pool, item);
    expect(row).toMatchObject({ status: "pending" });
    expect(new Date(row!.claimed_at as string).getTime()).toBe(claim!.claimedAt.getTime());
    expect(await itemRow(pool, item)).toEqual({ id: item, owner_id: bob.id, group_id: null });
  });

  it("result write and group transfer don't wait on each other; the row stays with the same id", async () => {
    const { db, pool, alice, bob, group, item } = await groupScene();
    const claim = await claimNext(db);
    const { state, hook } = holdWhile(pool, () => transferTo(db, group.id, bob.id, alice.id));

    const outcome = await writeResult(db, { kind: "success", claim: claim!, body: successBody([seg(1, "text_layer"), seg(2, "ocr")]) }, { afterResultItemRowLocked: hook });
    expect(state.interleave).toBe("settled");
    expect(outcome).toBe("replaced");
    await state.other;
    expect(await itemRow(pool, item)).toEqual({ id: item, owner_id: bob.id, group_id: null });
    expect(await itemExtractionRow(pool, item)).toMatchObject({ status: "done", claimed_at: null });
    expect((await itemSegmentsOf(pool, item)).map(x => [x.number, x.source])).toEqual([[1, "text_layer"], [2, "ocr"]]);
  });

  it("copying a note that references the file doesn't wait on a claim or a result write", async () => {
    const { db, pool, alice } = await scene();
    const { app } = await buildTestApp({ db });
    const note = await seedNote(db, { ownerId: alice.id });
    const item = await insertLibraryFile(db, { ownerId: alice.id });
    await db.insert(noteReferences).values({ noteId: note.id, targetItemId: item, addedBy: alice.id });
    const cookies = await cookieOf(alice.id);
    const copyNote = () => app.inject({ method: "POST", url: `/api/notes/${note.id}/copy`, cookies, payload: {} });
    const expectCopied = async (res: unknown) => {
      const r = res as Awaited<ReturnType<typeof copyNote>>;
      expect(r.statusCode).toBe(201);
      const refs = await db.select({ target: noteReferences.targetItemId }).from(noteReferences).where(eq(noteReferences.noteId, (r.json() as { id: string }).id));
      expect(refs).toEqual([{ target: item }]);
    };

    const duringClaim = holdWhile(pool, copyNote);
    const claim = await claimNext(db, undefined, { afterClaimItemLocked: duringClaim.hook });
    expect(duringClaim.state.interleave).toBe("settled");
    expect(claim?.file).toEqual({ kind: "item", itemId: item });
    await expectCopied(await duringClaim.state.other);

    const duringWrite = holdWhile(pool, copyNote);
    const outcome = await writeResult(db, { kind: "success", claim: claim!, body: successBody([seg(1, "text_layer")]) }, { afterResultItemRowLocked: duringWrite.hook });
    expect(duringWrite.state.interleave).toBe("settled");
    expect(outcome).toBe("replaced");
    await expectCopied(await duringWrite.state.other);
    expect(await itemExtractionRow(pool, item)).toMatchObject({ status: "done", claimed_at: null });
    expect(await itemSegmentsOf(pool, item)).toHaveLength(1);
    expect((await db.select({ id: spaceItems.id }).from(spaceItems)).map(r => r.id)).toEqual([item]);
  });

  it("queueing re-recognition skips a library row a claim holds instead of waiting for it", async () => {
    const { db, pool, alice } = await scene();
    const item = await insertLibraryFile(db, { ownerId: alice.id });
    await seedItemExtraction(db, item, { status: "done", extractorVersion: 1, segments: [{ number: 1, source: "text_layer" }, { number: 2, source: "none" }] });
    const state: { other?: Promise<number>; interleave?: string } = {};

    const claim = await db.transaction(async tx => {
      const c = await claimNextInTx(tx, candidateParams({ extractorVersion: 2 }));
      expect((await tx.execute<{ claimed: boolean }>(sql`select claimed_at is not null as claimed from space_item_extractions where item_id = ${item}`)).rows).toEqual([{ claimed: true }]);
      state.other = db.transaction(t => queueRerecognizeInTx(t, 660_000));
      state.interleave = await waitForBlockedOrSettled(pool, state.other);
      return c;
    });
    expect(state.interleave).toBe("settled");
    expect(claim?.file).toEqual({ kind: "item", itemId: item });
    expect(await state.other).toBe(0);
    expect(await itemExtractionRow(pool, item)).toMatchObject({ status: "done", reextract_requested_at: null });
  });
});
