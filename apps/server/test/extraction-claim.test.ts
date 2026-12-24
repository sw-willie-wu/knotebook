import { describe, expect, it } from "vitest";
import { spaceItems } from "../src/db/schema.js";
import { freshDb } from "./helpers.js";
import { seedNote, seedUser, waitForBlockedOrSettled } from "./group-helpers.js";
import {
  candidateParams, claimNext, extractionRow, insertLibraryFile, insertUpload, itemExtractionRow, PDF, seedExtraction, seedItemExtraction, seg,
  segmentsOf, successBody, writeResult,
} from "./extraction-helpers.js";

async function scene() {
  const fresh = await freshDb();
  const alice = await seedUser(fresh.db);
  const note = await seedNote(fresh.db, { ownerId: alice.id });
  return { ...fresh, alice, note };
}

describe("claimNextInTx", () => {
  it("inserts a pending row and claims the newest upload first", async () => {
    const { db, pool, alice, note } = await scene();
    const oldest = await insertUpload(db, note.id, alice.id, { ageSeconds: 3_600 * 3, size: 30 });
    const newest = await insertUpload(db, note.id, alice.id, { ageSeconds: 3_600, size: 10 });
    const middle = await insertUpload(db, note.id, alice.id, { ageSeconds: 3_600 * 2, size: 20 });

    const first = await claimNext(db);
    expect(first).toMatchObject({ file: { kind: "upload", uploadId: newest, noteId: note.id }, mime: PDF, size: 10, priorStatus: "pending", attempts: 0 });
    const row = await extractionRow(pool, newest);
    expect(row).toMatchObject({ status: "pending", attempts: 0, extractor_version: null });
    expect(new Date(row!.claimed_at as string).getTime()).toBe(first!.claimedAt.getTime());
    const { rows } = await pool.query(`select claimed_at = date_trunc('milliseconds', claimed_at) as whole_ms from attachment_extractions where upload_id = $1`, [newest]);
    expect(rows[0].whole_ms).toBe(true);
    expect(await extractionRow(pool, middle)).toBeUndefined();
    expect(await extractionRow(pool, oldest)).toBeUndefined();

    expect((await claimNext(db))?.file).toMatchObject({ uploadId: middle });
    expect((await claimNext(db))?.file).toMatchObject({ uploadId: oldest });
    expect(await claimNext(db)).toBeNull();
  });

  it("skips trashed notes, unsupported mimes and text without a utf-8 charset", async () => {
    const { db, pool, alice, note } = await scene();
    const trashedNote = await seedNote(db, { ownerId: alice.id });
    await pool.query(`update notes set deleted_at = now() where id = $1`, [trashedNote.id]);
    const inTrash = await insertUpload(db, trashedNote.id, alice.id, { ageSeconds: 10 });
    const image = await insertUpload(db, note.id, alice.id, { mime: "image/png", ageSeconds: 20 });
    const legacyOffice = await insertUpload(db, note.id, alice.id, { mime: "application/msword", ageSeconds: 30 });
    const plainNoCharset = await insertUpload(db, note.id, alice.id, { mime: "text/plain", ageSeconds: 40 });
    const csvOtherCharset = await insertUpload(db, note.id, alice.id, { mime: "text/csv; charset=iso-8859-1", ageSeconds: 50 });
    const plainUtf8 = await insertUpload(db, note.id, alice.id, { mime: "text/plain; charset=utf-8", ageSeconds: 60 });

    expect(await claimNext(db)).toMatchObject({ file: { uploadId: plainUtf8 }, mime: "text/plain; charset=utf-8" });
    expect(await claimNext(db)).toBeNull();
    for (const id of [inTrash, image, legacyOffice, plainNoCharset, csvOtherCharset]) expect(await extractionRow(pool, id)).toBeUndefined();

    await pool.query(`update notes set deleted_at = null where id = $1`, [trashedNote.id]);
    expect((await claimNext(db))?.file).toMatchObject({ uploadId: inTrash });
  });

  it("only formats the sidecar reports are candidates, compared without case or parameters", async () => {
    const { db, alice, note } = await scene();
    const pdf = await insertUpload(db, note.id, alice.id, { mime: "Application/PDF", ageSeconds: 10 });
    await insertUpload(db, note.id, alice.id, { mime: "text/markdown; charset=utf-8", ageSeconds: 20 });
    expect(await claimNext(db, candidateParams({ formats: [] }))).toBeNull();
    expect(await claimNext(db, candidateParams({ formats: ["application/pdf"] }))).toMatchObject({ file: { uploadId: pdf } });
    expect(await claimNext(db, candidateParams({ formats: ["application/pdf"] }))).toBeNull();
  });

  it("fresh claim is skipped; abandoned claim is claimable", async () => {
    const { db, pool, alice, note } = await scene();
    const up = await insertUpload(db, note.id, alice.id);
    const first = await claimNext(db);
    expect(first?.file).toMatchObject({ uploadId: up });
    expect(await claimNext(db)).toBeNull();

    await pool.query(`update attachment_extractions set claimed_at = claimed_at - interval '10 seconds' where upload_id = $1`, [up]);
    expect(await claimNext(db, candidateParams({ abandonAfterMs: 60_000 }))).toBeNull();
    const again = await claimNext(db, candidateParams({ abandonAfterMs: 5_000 }));
    expect(again?.file).toMatchObject({ uploadId: up });
    expect(again!.claimedAt.getTime()).toBeGreaterThan(first!.claimedAt.getTime() - 10_000);
  });

  it("done row with the current version is not a candidate; other version is; reextract flag is", async () => {
    const { db, alice, note } = await scene();
    const current = await insertUpload(db, note.id, alice.id, { ageSeconds: 10 });
    const older = await insertUpload(db, note.id, alice.id, { ageSeconds: 20 });
    const flagged = await insertUpload(db, note.id, alice.id, { ageSeconds: 30 });
    const failed = await insertUpload(db, note.id, alice.id, { ageSeconds: 40 });
    const unsupported = await insertUpload(db, note.id, alice.id, { ageSeconds: 50 });
    const partial = await insertUpload(db, note.id, alice.id, { ageSeconds: 60 });
    const pending = await insertUpload(db, note.id, alice.id, { ageSeconds: 70 });
    await seedExtraction(db, current, { status: "done", extractorVersion: 2 });
    await seedExtraction(db, older, { status: "done", extractorVersion: 1 });
    await seedExtraction(db, flagged, { status: "done", extractorVersion: 2, reextract: true });
    await seedExtraction(db, failed, { status: "failed", extractorVersion: 2, errorCode: "unreadable" });
    await seedExtraction(db, unsupported, { status: "unsupported", extractorVersion: 2, errorCode: "unsupported_type" });
    await seedExtraction(db, partial, { status: "partial", extractorVersion: 2, truncatedReason: "time" });
    await seedExtraction(db, pending, { status: "pending", attempts: 2 });

    const p = candidateParams({ extractorVersion: 2 });
    expect(await claimNext(db, p)).toMatchObject({ file: { uploadId: older }, priorStatus: "done", attempts: 0 });
    expect(await claimNext(db, p)).toMatchObject({ file: { uploadId: flagged }, priorStatus: "done" });
    expect(await claimNext(db, p)).toMatchObject({ file: { uploadId: pending }, priorStatus: "pending", attempts: 2 });
    expect(await claimNext(db, p)).toBeNull();

    expect(await claimNext(db, candidateParams({ extractorVersion: 3 }))).toMatchObject({ file: { uploadId: current } });
  });

  it("row locked by another transaction → null, not the next candidate", async () => {
    const { db, pool, alice, note } = await scene();
    const newer = await insertUpload(db, note.id, alice.id, { ageSeconds: 10 });
    const older = await insertUpload(db, note.id, alice.id, { ageSeconds: 20 });
    await seedExtraction(db, newer, { status: "pending" });
    await seedExtraction(db, older, { status: "pending" });

    const holder = await pool.connect();
    let claim: ReturnType<typeof claimNext> | undefined;
    try {
      await holder.query("begin");
      await holder.query(`select 1 from attachment_extractions where upload_id = $1 for update`, [newer]);
      claim = claimNext(db);
      expect(await waitForBlockedOrSettled(pool, claim)).toBe("settled");
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    expect(await claim).toBeNull();
    expect((await extractionRow(pool, older))?.claimed_at).toBeNull();
    expect((await extractionRow(pool, newer))?.claimed_at).toBeNull();
  });

  it("abandoned claim is re-claimed without counting an attempt", async () => {
    const { db, pool, alice, note } = await scene();
    const up = await insertUpload(db, note.id, alice.id);
    await seedExtraction(db, up, { status: "pending", attempts: 1 });
    const first = await claimNext(db);
    expect(first).toMatchObject({ file: { uploadId: up }, attempts: 1 });

    // The process holding `first` died; age its claim past the abandon limit.
    await pool.query(`update attachment_extractions set claimed_at = claimed_at - interval '10 seconds' where upload_id = $1`, [up]);
    const abandoned = { ...first!, claimedAt: new Date(first!.claimedAt.getTime() - 10_000) };
    const second = await claimNext(db, candidateParams({ abandonAfterMs: 5_000 }));
    expect(second).toMatchObject({ file: { uploadId: up }, attempts: 1 });
    expect((await extractionRow(pool, up))?.attempts).toBe(1);

    const body = successBody([seg(1, "text_layer")]);
    expect(await writeResult(db, { kind: "success", claim: abandoned, body })).toBe("stale_claim");
    expect(await extractionRow(pool, up)).toMatchObject({ status: "pending", attempts: 1 });
    expect(new Date((await extractionRow(pool, up))!.claimed_at as string).getTime()).toBe(second!.claimedAt.getTime());
    expect(await segmentsOf(pool, up)).toEqual([]);

    expect(await writeResult(db, { kind: "success", claim: second!, body })).toBe("replaced");
    expect(await extractionRow(pool, up)).toMatchObject({ status: "done", attempts: 0, claimed_at: null });
  });
});

describe("claimNextInTx: library files", () => {
  it("attachments and library files are claimed together, newest upload first", async () => {
    const { db, pool } = await freshDb();
    const alice = await seedUser(db);
    const note = await seedNote(db, { ownerId: alice.id });
    const oldUpload = await insertUpload(db, note.id, alice.id, { ageSeconds: 40 });
    const oldItem = await insertLibraryFile(db, { ownerId: alice.id }, { ageSeconds: 30 });
    const newUpload = await insertUpload(db, note.id, alice.id, { ageSeconds: 20 });
    const newItem = await insertLibraryFile(db, { ownerId: alice.id }, { ageSeconds: 10 });
    const order: unknown[] = [];
    for (let c = await claimNext(db); c !== null; c = await claimNext(db)) order.push(c.file);
    expect(order).toEqual([
      { kind: "item", itemId: newItem },
      { kind: "upload", uploadId: newUpload, noteId: note.id },
      { kind: "item", itemId: oldItem },
      { kind: "upload", uploadId: oldUpload, noteId: note.id },
    ]);
    expect(await itemExtractionRow(pool, newItem)).toMatchObject({ status: "pending", attempts: 0 });
  });

  it("a library file no note references is claimed with its mime and size, claimed_at in whole milliseconds", async () => {
    const { db, pool } = await freshDb();
    const alice = await seedUser(db);
    const item = await insertLibraryFile(db, { ownerId: alice.id }, { size: 10 });
    const claim = await claimNext(db);
    expect(claim).toMatchObject({ file: { kind: "item", itemId: item }, mime: PDF, size: 10, priorStatus: "pending", attempts: 0 });
    expect(new Date((await itemExtractionRow(pool, item))!.claimed_at as string).getTime()).toBe(claim!.claimedAt.getTime());
    const { rows } = await pool.query(`select claimed_at = date_trunc('milliseconds', claimed_at) as whole_ms from space_item_extractions where item_id = $1`, [item]);
    expect(rows[0].whole_ms).toBe(true);
  });

  it("a file deleted while the claim waits on its row: null, no row, no error", async () => {
    const { db, pool } = await freshDb();
    const alice = await seedUser(db);
    const item = await insertLibraryFile(db, { ownerId: alice.id });
    const holder = await pool.connect();
    let claim: ReturnType<typeof claimNext> | undefined;
    try {
      await holder.query("begin");
      await holder.query(`delete from space_items where id = $1`, [item]);
      claim = claimNext(db);
      expect(await waitForBlockedOrSettled(pool, claim)).toBe("blocked");
      await holder.query("commit");
    } catch (e) {
      await holder.query("rollback");
      throw e;
    } finally {
      holder.release();
    }
    expect(await claim).toBeNull();
    expect((await pool.query(`select count(*)::int as n from space_item_extractions`)).rows[0].n).toBe(0);
  });

  it("link items, unsupported mimes and text without a utf-8 charset are not claimed", async () => {
    const { db, pool } = await freshDb();
    const alice = await seedUser(db);
    const [link] = await db.insert(spaceItems).values({ ownerId: alice.id, kind: "link", url: "https://example.com/a" }).returning({ id: spaceItems.id });
    const image = await insertLibraryFile(db, { ownerId: alice.id }, { mime: "image/png", ageSeconds: 20 });
    const plainNoCharset = await insertLibraryFile(db, { ownerId: alice.id }, { mime: "text/plain", ageSeconds: 30 });
    const plainUtf8 = await insertLibraryFile(db, { ownerId: alice.id }, { mime: "text/plain; charset=utf-8", ageSeconds: 40 });

    expect(await claimNext(db)).toMatchObject({ file: { kind: "item", itemId: plainUtf8 }, mime: "text/plain; charset=utf-8" });
    expect(await claimNext(db)).toBeNull();
    for (const id of [link!.id, image, plainNoCharset]) expect(await itemExtractionRow(pool, id)).toBeUndefined();
  });

  it("a library file with no file name is claimed", async () => {
    const { db } = await freshDb();
    const alice = await seedUser(db);
    const item = await insertLibraryFile(db, { ownerId: alice.id }, { fileName: null });
    expect(await claimNext(db)).toMatchObject({ file: { kind: "item", itemId: item }, mime: PDF, size: 1234 });
  });

  it("settled library rows follow the attachment rules", async () => {
    const { db, pool } = await freshDb();
    const alice = await seedUser(db);
    const lib = (ageSeconds: number) => insertLibraryFile(db, { ownerId: alice.id }, { ageSeconds });
    const current = await lib(10);
    const older = await lib(20);
    const flagged = await lib(30);
    const pending = await lib(40);
    await seedItemExtraction(db, current, { status: "done", extractorVersion: 2 });
    await seedItemExtraction(db, older, { status: "done", extractorVersion: 1 });
    await seedItemExtraction(db, flagged, { status: "done", extractorVersion: 2, reextract: true });
    await seedItemExtraction(db, pending, { status: "pending", attempts: 2 });

    const p = candidateParams({ extractorVersion: 2 });
    expect(await claimNext(db, p)).toMatchObject({ file: { kind: "item", itemId: older }, priorStatus: "done", attempts: 0 });
    expect(await claimNext(db, p)).toMatchObject({ file: { kind: "item", itemId: flagged }, priorStatus: "done" });
    expect(await claimNext(db, p)).toMatchObject({ file: { kind: "item", itemId: pending }, priorStatus: "pending", attempts: 2 });
    expect((await itemExtractionRow(pool, pending))?.attempts).toBe(2);
    expect(await claimNext(db, p)).toBeNull();

    expect(await claimNext(db, candidateParams({ extractorVersion: 3 }))).toMatchObject({ file: { kind: "item", itemId: current } });
  });

  it("fresh library claim is skipped; abandoned claim is claimable", async () => {
    const { db, pool } = await freshDb();
    const alice = await seedUser(db);
    const item = await insertLibraryFile(db, { ownerId: alice.id });
    const first = await claimNext(db);
    expect(first?.file).toEqual({ kind: "item", itemId: item });
    expect(await claimNext(db)).toBeNull();

    await pool.query(`update space_item_extractions set claimed_at = claimed_at - interval '10 seconds' where item_id = $1`, [item]);
    expect(await claimNext(db, candidateParams({ abandonAfterMs: 60_000 }))).toBeNull();
    const again = await claimNext(db, candidateParams({ abandonAfterMs: 5_000 }));
    expect(again?.file).toEqual({ kind: "item", itemId: item });
    expect(again!.claimedAt.getTime()).toBeGreaterThan(first!.claimedAt.getTime() - 10_000);
  });

  it("library row locked by another transaction → null, not the next candidate", async () => {
    const { db, pool } = await freshDb();
    const alice = await seedUser(db);
    const newer = await insertLibraryFile(db, { ownerId: alice.id }, { ageSeconds: 10 });
    const older = await insertLibraryFile(db, { ownerId: alice.id }, { ageSeconds: 20 });
    await seedItemExtraction(db, newer, { status: "pending" });
    await seedItemExtraction(db, older, { status: "pending" });

    const holder = await pool.connect();
    let claim: ReturnType<typeof claimNext> | undefined;
    try {
      await holder.query("begin");
      await holder.query(`select 1 from space_item_extractions where item_id = $1 for update`, [newer]);
      claim = claimNext(db);
      expect(await waitForBlockedOrSettled(pool, claim)).toBe("settled");
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    expect(await claim).toBeNull();
    expect((await itemExtractionRow(pool, older))?.claimed_at).toBeNull();
    expect((await itemExtractionRow(pool, newer))?.claimed_at).toBeNull();
  });
});
