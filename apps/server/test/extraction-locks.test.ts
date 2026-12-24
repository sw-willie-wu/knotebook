import { describe, expect, it } from "vitest";
import type { Pool } from "pg";
import type { Db } from "../src/db/index.js";
import { deleteNotesInTx } from "../src/notes/tx/delete-notes.js";
import { trashNotesInTx } from "../src/notes/tx/trash.js";
import { deleteGroupWithNotesInTx } from "../src/groups/tx/delete-group.js";
import type { ExtractionTxHooks } from "../src/extraction/tx/write-result.js";
import { freshDb } from "./helpers.js";
import { seedGroup, seedNote, seedUser, waitForBlockedOrSettled } from "./group-helpers.js";
import { claimNext, extractionRow, insertUpload, seg, segmentsOf, successBody, writeResult } from "./extraction-helpers.js";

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
