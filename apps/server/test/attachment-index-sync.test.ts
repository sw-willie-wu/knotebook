import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import type { Pool } from "pg";
import type { Db } from "../src/db/index.js";
import { attachmentSegments, noteSearchState, notes, uploads } from "../src/db/schema.js";
import {
  ATTACHMENT_INDEX_SYNC_INTERVAL_MS, SEARCH_INDEX_ATTACHMENTS_NOTE_MAX, SEARCH_INDEX_ATTACHMENT_ROWS_MAX, runAttachmentIndexSync,
  startAttachmentIndexSync, syncNoteAttachmentIndexInTx, type AttachmentIndexHooks, type AttachmentIndexSyncResult,
} from "../src/notes/attachment-index.js";
import { writeSearchIndex } from "../src/notes/search-index.js";
import { buildTestApp, freshDb } from "./helpers.js";
import { cookieOf, seedNote, seedUser, sleep, waitForBlockedOrSettled } from "./group-helpers.js";
import { claimNext, seg, successBody, writeResult } from "./extraction-helpers.js";
import { searchDoc, type Blk } from "./search-doc.js";
import { captureLog, extractOf, makeGate, seedNoteState, setNoteState, stateRow } from "./search-helpers.js";
import { attachmentIndexRows, insertUpload, seedExtraction, uploadBlock, type SeedSegment } from "./attachment-search-helpers.js";
import { seedUpload } from "./copy-helpers.js";

type Seeded = Parameters<typeof seedExtraction>[2];

const sync = (db: Db, opts: { batch?: number; hooks?: AttachmentIndexHooks; signal?: AbortSignal; log?: ReturnType<typeof captureLog>["log"] } = {}) =>
  runAttachmentIndexSync(db, opts.log ?? captureLog().log, opts);

/** In the order the sync inserted them. */
async function writtenRows(pool: Pool, noteId: string): Promise<Array<[string, string, number, string, string]>> {
  const { rows } = await pool.query(
    `select source_id, section_id, ord, heading, body from note_search_sections where note_id = $1 and source_kind <> 'note' order by id`,
    [noteId],
  );
  return rows.map(r => [r.source_id, r.section_id, r.ord, r.heading, r.body]);
}

/** Fails at once, instead of hanging, when `work` finishes without ever reaching the gate. */
async function reach(gate: { reached: Promise<void> }, work: Promise<unknown>): Promise<void> {
  const first = await Promise.race([gate.reached.then(() => "reached"), work.then(() => "settled", () => "settled")]);
  expect(first).toBe("reached");
}

const bodies = async (db: Db, noteId: string) => (await attachmentIndexRows(db, noteId)).map(r => [r.sourceId, r.body]);

const setDirty = (db: Db, noteId: string, dirty: boolean) =>
  db.update(noteSearchState).set({ attachmentsDirty: dirty }).where(eq(noteSearchState.noteId, noteId));

async function index(db: Db, noteId: string, version: number, blocks: Blk[]): Promise<void> {
  if (version === 1) await seedNoteState(db, noteId, searchDoc(blocks), 1);
  else await setNoteState(db, noteId, searchDoc(blocks), version);
  expect(await writeSearchIndex(db, noteId, version, extractOf(blocks))).toBe("written");
}

async function replaceSegments(db: Db, uploadId: string, segments: readonly SeedSegment[]): Promise<void> {
  await db.delete(attachmentSegments).where(eq(attachmentSegments.uploadId, uploadId));
  await db.insert(attachmentSegments).values(segments.map((s, ord) => ({
    uploadId, ord, kind: s.kind ?? "page", number: s.number, label: s.label ?? "", format: "text", source: s.source, text: s.text ?? "",
  })));
}

/** A note whose document links each upload (in the given order) and that has been indexed once, so it is dirty. */
async function linkedNote(db: Db, ownerId: string, files: ReadonlyArray<{ row?: Seeded; ageSeconds?: number; id?: string }>) {
  const note = await seedNote(db, { ownerId });
  const ids: string[] = [];
  for (const f of files) {
    const id = f.id === undefined
      ? await insertUpload(db, note.id, ownerId, f.ageSeconds === undefined ? {} : { ageSeconds: f.ageSeconds })
      : (await db.insert(uploads).values({ id: f.id, noteId: note.id, uploaderId: ownerId, mime: "application/pdf", size: 1234, createdAt: new Date(Date.now() - (f.ageSeconds ?? 0) * 1000) }).returning({ id: uploads.id }))[0]!.id;
    if (f.row) await seedExtraction(db, id, f.row);
    ids.push(id);
  }
  const blocks: Blk[] = [{ id: "p", text: "intro" }, ...ids.map((id, i) => uploadBlock(`f${i}`, id))];
  await index(db, note.id, 1, blocks);
  expect((await stateRow(db, note.id))!.attachmentsDirty).toBe(ids.length > 0);
  return { noteId: note.id, ids, blocks };
}

const done = (text: string): Seeded => ({ status: "done", segments: [{ number: 1, source: "text_layer", text }] });

async function scene() {
  const fresh = await freshDb();
  const alice = await seedUser(fresh.db);
  return { ...fresh, alice };
}

describe("what the sync writes", () => {
  it("sync writes done and partial uploads in upload order, skipping none and empty segments", async () => {
    const s = await scene();
    const { noteId, ids: [newer, older] } = await linkedNote(s.db, s.alice.id, [
      // The newer upload has the smaller id, so ordering by id alone would put it first.
      { id: "00000000-0000-4000-8000-000000000001", ageSeconds: 10, row: { status: "done", segments: [
        { kind: "page", number: 1, source: "text_layer", text: "newer page", label: "Cover" },
        { kind: "page", number: 2, source: "none", text: "text of a page that was not recognised" },
        { kind: "page", number: 3, source: "text_layer", text: "" },
        { kind: "slide", number: 2, source: "ocr", text: "newer slide" },
      ] } },
      { id: "00000000-0000-4000-8000-000000000002", ageSeconds: 60, row: { status: "partial", truncatedReason: "max_chars", segments: [
        { kind: "sheet", number: 3, source: "text_layer", text: "older sheet", label: "Sheet3" },
        { kind: "section", number: 4, source: "text_layer", text: "older section", label: "Intro" },
      ] } },
    ]);

    expect(await sync(s.db)).toEqual({ notes: 1, rows: 4, failed: 0 });
    expect(await writtenRows(s.pool, noteId)).toEqual([
      [older, "sh3", 0, "Sheet3", "older sheet"],
      [older, "sec4", 1, "Intro", "older section"],
      [newer, "p1", 0, "Cover", "newer page"],
      [newer, "s2", 3, "", "newer slide"],
    ]);
    expect(await stateRow(s.db, noteId)).toMatchObject({
      attachmentsDirty: false, attachmentCapped: false,
      attachmentUnits: "older sheet".length + "older section".length + "newer page".length + "newer slide".length,
    });
    expect(await sync(s.db)).toEqual({ notes: 0, rows: 0, failed: 0 });
  });

  it("a label longer than the heading cap is cut to it", async () => {
    const s = await scene();
    const { noteId } = await linkedNote(s.db, s.alice.id, [{ row: { status: "done", segments: [{ number: 1, source: "text_layer", text: "t", label: "L".repeat(1_500) }] } }]);
    await sync(s.db);
    expect((await attachmentIndexRows(s.db, noteId))[0]!.heading).toBe("L".repeat(1_000));
  });

  it("sync rebuilds from the current segments only", async () => {
    const s = await scene();
    const { noteId, ids: [u] } = await linkedNote(s.db, s.alice.id, [{ row: { status: "done", segments: [{ number: 1, source: "text_layer", text: "old one" }, { number: 2, source: "text_layer", text: "old two" }] } }]);
    await sync(s.db);
    expect(await bodies(s.db, noteId)).toEqual([[u, "old one"], [u, "old two"]]);

    await replaceSegments(s.db, u!, [{ number: 1, source: "text_layer", text: "new one" }]);
    await setDirty(s.db, noteId, true);
    expect(await sync(s.db)).toEqual({ notes: 1, rows: 1, failed: 0 });
    expect(await bodies(s.db, noteId)).toEqual([[u, "new one"]]);
  });

  it("an upload owned by another note is never indexed under the pasting note", async () => {
    const s = await scene();
    const owner = await seedNote(s.db, { ownerId: s.alice.id });
    const foreign = await insertUpload(s.db, owner.id, s.alice.id);
    await seedExtraction(s.db, foreign, done("owner's secret"));
    const pasting = await seedNote(s.db, { ownerId: s.alice.id });
    const own = await insertUpload(s.db, pasting.id, s.alice.id);
    await seedExtraction(s.db, own, done("pasting note's own file"));
    await index(s.db, pasting.id, 1, [uploadBlock("f1", foreign), uploadBlock("f2", own)]);
    expect((await stateRow(s.db, pasting.id))!.uploadIds).toEqual([foreign, own].sort());

    await sync(s.db);
    expect(await bodies(s.db, pasting.id)).toEqual([[own, "pasting note's own file"]]);
    expect(await bodies(s.db, owner.id)).toEqual([]);
  });

  it("pending, failed and unsupported uploads are not indexed", async () => {
    const s = await scene();
    const text = [{ number: 1, source: "text_layer" as const, text: "should not appear" }];
    const { noteId, ids } = await linkedNote(s.db, s.alice.id, [
      { row: { status: "pending", segments: text } },
      { row: { status: "failed", errorCode: "unreadable", segments: text } },
      { row: { status: "unsupported", errorCode: "unsupported", segments: text } },
      {},
      { row: done("indexed") },
    ]);
    await sync(s.db);
    expect(await bodies(s.db, noteId)).toEqual([[ids[4], "indexed"]]);
    expect((await stateRow(s.db, noteId))!.attachmentsDirty).toBe(false);
  });

  it("unlinked uploads are not indexed", async () => {
    const s = await scene();
    const { noteId, ids: [linked] } = await linkedNote(s.db, s.alice.id, [{ row: done("linked") }]);
    const unlinked = await insertUpload(s.db, noteId, s.alice.id);
    await seedExtraction(s.db, unlinked, done("unlinked"));
    await sync(s.db);
    expect(await bodies(s.db, noteId)).toEqual([[linked, "linked"]]);
  });

  it("text cap truncates the crossing segment and sets attachment_capped", async () => {
    const s = await scene();
    const first = "a".repeat(SEARCH_INDEX_ATTACHMENTS_NOTE_MAX - 4);
    const { noteId, ids: [u, after] } = await linkedNote(s.db, s.alice.id, [
      { ageSeconds: 20, row: { status: "done", segments: [{ number: 1, source: "text_layer", text: first }, { number: 2, source: "text_layer", text: "bcdefghijk" }, { number: 3, source: "text_layer", text: "later" }] } },
      { ageSeconds: 10, row: done("next file") },
    ]);
    expect(await sync(s.db)).toEqual({ notes: 1, rows: 2, failed: 0 });
    const rows = await attachmentIndexRows(s.db, noteId);
    expect(rows.map(r => [r.sourceId, r.sectionId, r.body.length])).toEqual([[u, "p1", first.length], [u, "p2", 4]]);
    expect(rows[1]!.body).toBe("bcde");
    expect(rows.some(r => r.sourceId === after)).toBe(false);
    expect(await stateRow(s.db, noteId)).toMatchObject({ attachmentUnits: SEARCH_INDEX_ATTACHMENTS_NOTE_MAX, attachmentCapped: true, attachmentsDirty: false });
  });

  it("a cut inside a surrogate pair leaves no lone surrogate", async () => {
    const s = await scene();
    const { noteId } = await linkedNote(s.db, s.alice.id, [{ row: { status: "done", segments: [
      { number: 1, source: "text_layer", text: "a".repeat(SEARCH_INDEX_ATTACHMENTS_NOTE_MAX - 2) },
      { number: 2, source: "text_layer", text: "x\u{1F600}yz" },
    ] } }]);
    await sync(s.db);
    expect((await attachmentIndexRows(s.db, noteId)).map(r => r.body.slice(0, 3))).toEqual(["aaa", "x"]);
    expect(await stateRow(s.db, noteId)).toMatchObject({ attachmentUnits: SEARCH_INDEX_ATTACHMENTS_NOTE_MAX - 1, attachmentCapped: true });
  });

  it("row cap stops at 10 000 rows and sets attachment_capped", async () => {
    const s = await scene();
    const segs = (n: number): Seeded => ({ status: "done", segments: Array.from({ length: n }, (_, i) => ({ kind: "section" as const, number: i + 1, source: "text_layer" as const, text: `s${i + 1}` })) });
    const over = await linkedNote(s.db, s.alice.id, [{ ageSeconds: 20, row: segs(SEARCH_INDEX_ATTACHMENT_ROWS_MAX) }, { ageSeconds: 10, row: done("one more") }]);
    const exact = await linkedNote(s.db, s.alice.id, [{ row: segs(SEARCH_INDEX_ATTACHMENT_ROWS_MAX) }]);
    expect(await sync(s.db)).toEqual({ notes: 2, rows: 2 * SEARCH_INDEX_ATTACHMENT_ROWS_MAX, failed: 0 });
    const count = async (noteId: string) => (await s.pool.query(`select count(*)::int as n, count(distinct source_id)::int as files from note_search_sections where note_id = $1 and source_kind <> 'note'`, [noteId])).rows[0];
    expect(await count(over.noteId)).toEqual({ n: SEARCH_INDEX_ATTACHMENT_ROWS_MAX, files: 1 });
    expect(await stateRow(s.db, over.noteId)).toMatchObject({ attachmentCapped: true });
    expect(await count(exact.noteId)).toEqual({ n: SEARCH_INDEX_ATTACHMENT_ROWS_MAX, files: 1 });
    expect(await stateRow(s.db, exact.noteId)).toMatchObject({ attachmentCapped: false });
  });

  it("undo brings the rows back after one sync", async () => {
    const s = await scene();
    const { noteId, ids: [u1, u2], blocks } = await linkedNote(s.db, s.alice.id, [{ row: done("first file") }, { row: done("second file") }]);
    await sync(s.db);
    expect(await bodies(s.db, noteId)).toEqual([[u1, "first file"], [u2, "second file"]].sort());

    await index(s.db, noteId, 2, blocks.filter(b => b.id !== "f0"));
    expect(await bodies(s.db, noteId)).toEqual([[u2, "second file"]]);
    await index(s.db, noteId, 3, blocks);
    expect((await stateRow(s.db, noteId))!.attachmentsDirty).toBe(true);
    await sync(s.db);
    expect(await bodies(s.db, noteId)).toEqual([[u1, "first file"], [u2, "second file"]].sort());
  });

  it("copied note becomes searchable after one sync", async () => {
    const { app, db, uploadsDir } = await buildTestApp();
    const alice = await seedUser(db);
    const src = await seedNote(db, { ownerId: alice.id }, { title: "Src" });
    const own = await seedUpload(db, uploadsDir, src.id, alice.id, undefined, { mime: "application/pdf", fileName: "own.pdf" });
    await seedExtraction(db, own, done("copied text"));
    await index(db, src.id, 1, [{ id: "p", text: "intro" }, uploadBlock("f1", own)]);
    await sync(db);
    const srcRows = await attachmentIndexRows(db, src.id);

    const res = await app.inject({ method: "POST", url: `/api/notes/${src.id}/copy`, cookies: await cookieOf(alice.id), payload: {} });
    expect(res.statusCode).toBe(201);
    const copyId = res.json().id as string;
    const [copied] = await db.select({ id: uploads.id }).from(uploads).where(eq(uploads.noteId, copyId));
    expect(await attachmentIndexRows(db, copyId)).toEqual([]);
    expect(await sync(db)).toEqual({ notes: 1, rows: 1, failed: 0 });
    expect(await bodies(db, copyId)).toEqual([[copied!.id, "copied text"]]);
    expect(await attachmentIndexRows(db, src.id)).toEqual(srcRows);
  });

  it("trashed notes are synced too", async () => {
    const s = await scene();
    const { noteId, ids: [u] } = await linkedNote(s.db, s.alice.id, [{ row: done("in the trash") }]);
    await s.db.update(notes).set({ deletedAt: new Date(), deletedBy: s.alice.id }).where(eq(notes.id, noteId));
    await sync(s.db);
    expect(await bodies(s.db, noteId)).toEqual([[u, "in the trash"]]);
  });

  it("a deleted note is skipped without error", async () => {
    const s = await scene();
    expect(await s.db.transaction(tx => syncNoteAttachmentIndexInTx(tx, randomUUID()))).toEqual({ outcome: "gone", rows: 0 });
    const a = await linkedNote(s.db, s.alice.id, [{ row: done("a") }]);
    const b = await linkedNote(s.db, s.alice.id, [{ row: done("b") }]);
    const [first, second] = [a.noteId, b.noteId].sort();
    const { log, warns } = captureLog();
    const result = await sync(s.db, { log, hooks: { afterSyncStateLocked: async id => { if (id === first) await s.pool.query(`delete from notes where id = $1`, [second]); } } });
    expect(result).toEqual({ notes: 1, rows: 1, failed: 0 });
    expect(warns).toEqual([]);
  });
});

describe("runs", () => {
  it("two concurrent runs index a note once", async () => {
    const s = await scene();
    const { noteId } = await linkedNote(s.db, s.alice.id, [{ row: { status: "done", segments: [1, 2, 3].map(n => ({ number: n, source: "text_layer" as const, text: `t${n}` })) } }]);
    const gate = makeGate();
    const first = sync(s.db, { hooks: { afterSyncStateLocked: gate.wait } });
    await reach(gate, first);
    const second = sync(s.db);
    try {
      expect(await waitForBlockedOrSettled(s.pool, second)).toBe("blocked");
    } finally {
      gate.open();
    }
    const results = await Promise.all([first, second]);
    expect(results.reduce((n, r) => n + r.notes, 0)).toBe(1);
    expect(results.reduce((n, r) => n + r.rows, 0)).toBe(3);
    expect((await attachmentIndexRows(s.db, noteId)).map(r => r.body)).toEqual(["t1", "t2", "t3"]);
  });

  it("a sync that finds the note already clean under the lock leaves its rows alone", async () => {
    const s = await scene();
    const { noteId, ids: [u] } = await linkedNote(s.db, s.alice.id, [{ row: done("from segments") }]);
    const c = await s.pool.connect();
    let run: Promise<AttachmentIndexSyncResult> | undefined;
    try {
      await c.query("begin");
      await c.query(`select note_id from note_search_state where note_id = $1 for update`, [noteId]);
      run = sync(s.db);
      expect(await waitForBlockedOrSettled(s.pool, run)).toBe("blocked");
      await c.query(`insert into note_search_sections (note_id, source_kind, source_id, section_id, ord, body) values ($1, 'attach' || 'ment', $2, 'p1', 0, 'written by the other sync')`, [noteId, u]);
      await c.query(`update note_search_state set attachments_dirty = false where note_id = $1`, [noteId]);
      await c.query("commit");
    } finally {
      await c.query("rollback").catch(() => undefined);
      c.release();
    }
    expect(await run).toEqual({ notes: 0, rows: 0, failed: 0 });
    expect(await bodies(s.db, noteId)).toEqual([[u, "written by the other sync"]]);
  });

  it("a note whose sync throws is retried in the next round, not again in the same one, and the other dirty notes are still synced", async () => {
    const s = await scene();
    const made = [];
    for (let i = 0; i < 3; i += 1) made.push(await linkedNote(s.db, s.alice.id, [{ row: done(`file ${i}`) }]));
    const ids = made.map(m => m.noteId).sort();
    const failing = ids[1]!;
    let attempts = 0;
    const abort = new AbortController();
    const hooks: AttachmentIndexHooks = {
      afterSyncStateLocked: async id => {
        if (id !== failing) return;
        attempts += 1;
        // Bounds a run that would otherwise pick the failing note forever.
        if (attempts > 3) abort.abort();
        throw new Error("boom with note text");
      },
    };
    const { log, warns } = captureLog();
    expect(await sync(s.db, { hooks, log, signal: abort.signal })).toEqual({ notes: 2, rows: 2, failed: 1 });
    expect(attempts).toBe(1);
    expect(warns).toHaveLength(1);
    expect(warns[0]!.obj).toEqual({ code: null, constraint: null, name: "Error", noteId: failing });
    for (const id of ids) expect((await stateRow(s.db, id))!.attachmentsDirty).toBe(id === failing);

    expect(await sync(s.db, { hooks, signal: abort.signal })).toEqual({ notes: 0, rows: 0, failed: 1 });
    expect(attempts).toBe(2);
    expect((await stateRow(s.db, failing))!.attachmentsDirty).toBe(true);
  });

  it("more dirty notes than the batch size are all synced in one round", async () => {
    const s = await scene();
    const made = [];
    for (let i = 0; i < 6; i += 1) made.push(await linkedNote(s.db, s.alice.id, [{ row: done(`file ${i}`) }]));
    const ids = made.map(m => m.noteId).sort();
    await setDirty(s.db, ids[0]!, false);
    const locked: string[] = [];
    const hooks: AttachmentIndexHooks = { afterSyncStateLocked: async id => { locked.push(id); if (id === ids[3]) await setDirty(s.db, ids[0]!, true); } };
    expect(await sync(s.db, { batch: 2, hooks })).toEqual({ notes: 5, rows: 5, failed: 0 });
    expect(locked).toEqual(ids.slice(1));
    for (const id of ids) expect((await stateRow(s.db, id))!.attachmentsDirty).toBe(id === ids[0]);
    expect(await sync(s.db, { batch: 2 })).toEqual({ notes: 1, rows: 1, failed: 0 });
    for (const id of ids) expect((await stateRow(s.db, id))!.attachmentsDirty).toBe(false);
  });
});

const isDeadlock = (e: unknown) => (e as { code?: string; cause?: { code?: string } }).code === "40P01" || (e as { cause?: { code?: string } }).cause?.code === "40P01";

/** A note with one claimed upload `u` whose segments the result write will replace; `linked` says whether the document already links it. */
async function claimedScene(opts: { linked: boolean; indexed: boolean; prior?: Seeded }) {
  const s = await scene();
  const note = await seedNote(s.db, { ownerId: s.alice.id });
  const u = await insertUpload(s.db, note.id, s.alice.id);
  if (opts.prior) await seedExtraction(s.db, u, opts.prior);
  const blocks: Blk[] = [{ id: "p", text: "intro" }, ...(opts.linked ? [uploadBlock("f1", u)] : [])];
  await seedNoteState(s.db, note.id, searchDoc(blocks), 1);
  if (opts.indexed) expect(await writeSearchIndex(s.db, note.id, 1, extractOf(blocks))).toBe("written");
  const claim = await claimNext(s.db);
  expect(claim?.file).toMatchObject({ uploadId: u });
  return { ...s, noteId: note.id, u, blocks, claim: claim! };
}

const freshText = successBody([seg(1, "text_layer", "fresh text")]);

describe("with the note index and the result write", () => {
  it("result write that arrives during the note's first index write is still searchable after one sync", async () => {
    const s = await claimedScene({ linked: true, indexed: false });
    const indexGate = makeGate();
    const firstIndex = writeSearchIndex(s.db, s.noteId, 1, extractOf(s.blocks), { hooks: { afterWriteForTest: indexGate.wait } });
    await indexGate.reached;

    const resultGate = makeGate();
    const result = writeResult(s.db, { kind: "success", claim: s.claim, body: freshText }, { afterResultStateLocked: resultGate.wait });
    let run: Promise<AttachmentIndexSyncResult> | undefined;
    try {
      await Promise.race([resultGate.reached, waitForBlockedOrSettled(s.pool, result)]);
      indexGate.open();
      expect(await firstIndex).toBe("written");
      expect((await stateRow(s.db, s.noteId))!.attachmentsDirty).toBe(true);
      await resultGate.reached;
      run = sync(s.db);
      await waitForBlockedOrSettled(s.pool, run);
    } finally {
      indexGate.open();
      resultGate.open();
    }
    const [outcome] = await Promise.all([result, run]);
    expect(outcome).toBe("replaced");
    const settled = { rows: await bodies(s.db, s.noteId), dirty: (await stateRow(s.db, s.noteId))!.attachmentsDirty };
    expect(settled).toEqual({ rows: [[s.u, "fresh text"]], dirty: false });
    await sync(s.db);
    expect({ rows: await bodies(s.db, s.noteId), dirty: (await stateRow(s.db, s.noteId))!.attachmentsDirty }).toEqual(settled);
  });

  it("note index write, then sync, then the first result: the result marks the note dirty and the next sync indexes it", async () => {
    const s = await claimedScene({ linked: true, indexed: false });
    const resultGate = makeGate();
    const result = writeResult(s.db, { kind: "success", claim: s.claim, body: freshText }, { afterResultNotesLocked: resultGate.wait });
    await resultGate.reached;
    try {
      expect(await writeSearchIndex(s.db, s.noteId, 1, extractOf(s.blocks))).toBe("written");
      expect(await sync(s.db)).toEqual({ notes: 1, rows: 0, failed: 0 });
      expect((await stateRow(s.db, s.noteId))!.attachmentsDirty).toBe(false);
    } finally {
      resultGate.open();
    }
    expect(await result).toBe("replaced");
    expect((await stateRow(s.db, s.noteId))!.attachmentsDirty).toBe(true);
    await sync(s.db);
    expect(await bodies(s.db, s.noteId)).toEqual([[s.u, "fresh text"]]);
  });

  it("a note index write that commits while the sync waits for the state row: the sync indexes what it linked", async () => {
    const s = await scene();
    const { noteId, ids: [u1], blocks } = await linkedNote(s.db, s.alice.id, [{ row: done("first file") }]);
    const u2 = await insertUpload(s.db, noteId, s.alice.id);
    await seedExtraction(s.db, u2, done("second file"));
    const next = [...blocks, uploadBlock("f9", u2)];
    await setNoteState(s.db, noteId, searchDoc(next), 2);
    const gate = makeGate();
    const write = writeSearchIndex(s.db, noteId, 2, extractOf(next), { hooks: { afterWriteForTest: gate.wait } });
    await gate.reached;
    const run = sync(s.db);
    try {
      expect(await waitForBlockedOrSettled(s.pool, run)).toBe("blocked");
    } finally {
      gate.open();
    }
    expect(await write).toBe("written");
    expect(await run).toEqual({ notes: 1, rows: 2, failed: 0 });
    expect(await bodies(s.db, noteId)).toEqual([[u1, "first file"], [u2, "second file"]].sort());
    expect((await stateRow(s.db, noteId))!.attachmentsDirty).toBe(false);
  });

  for (const pause of ["afterSyncReadForTest", "afterSyncWriteForTest"] as const) {
    it(`a replacement that arrives while the sync holds the note (${pause}) leaves the note dirty, never the old text clean`, async () => {
      const s = await claimedScene({ linked: true, indexed: true, prior: { status: "done", reextract: true, segments: [{ number: 1, source: "text_layer", text: "old text" }] } });
      const gate = makeGate();
      const run = sync(s.db, { hooks: { [pause]: gate.wait } });
      await reach(gate, run);
      const result = writeResult(s.db, { kind: "success", claim: s.claim, body: freshText });
      try {
        expect(await waitForBlockedOrSettled(s.pool, result)).toBe("blocked");
      } finally {
        gate.open();
      }
      expect(await run).toEqual({ notes: 1, rows: 1, failed: 0 });
      expect(await result).toBe("replaced");
      expect({ rows: await bodies(s.db, s.noteId), dirty: (await stateRow(s.db, s.noteId))!.attachmentsDirty }).toEqual({ rows: [], dirty: true });
      await sync(s.db);
      expect({ rows: await bodies(s.db, s.noteId), dirty: (await stateRow(s.db, s.noteId))!.attachmentsDirty }).toEqual({ rows: [[s.u, "fresh text"]], dirty: false });
    });
  }

  it("note index, result write and sync on one note never deadlock", async () => {
    const holders = ["sync", "note index"] as const;
    for (const holder of holders) {
      const s = await claimedScene({ linked: true, indexed: true, prior: { status: "done", reextract: true, segments: [{ number: 1, source: "text_layer", text: "old text" }] } });
      const extra = await insertUpload(s.db, s.noteId, s.alice.id);
      await seedExtraction(s.db, extra, done("extra file"));
      const next = [...s.blocks, uploadBlock("f9", extra)];
      await setNoteState(s.db, s.noteId, searchDoc(next), 2);
      const gate = makeGate();
      const pending: Array<Promise<unknown>> = [];
      if (holder === "sync") pending.push(sync(s.db, { hooks: { afterSyncStateLocked: gate.wait } }));
      else pending.push(writeSearchIndex(s.db, s.noteId, 2, extractOf(next), { hooks: { afterWriteForTest: gate.wait } }));
      await reach(gate, pending[0]!);
      const others = holder === "sync"
        ? [writeSearchIndex(s.db, s.noteId, 2, extractOf(next)), writeResult(s.db, { kind: "success", claim: s.claim, body: freshText })]
        : [sync(s.db), writeResult(s.db, { kind: "success", claim: s.claim, body: freshText })];
      try {
        expect(await waitForBlockedOrSettled(s.pool, Promise.all(others))).toBe("blocked");
      } finally {
        gate.open();
      }
      const settled = await Promise.allSettled([...pending, ...others]);
      for (const r of settled) {
        if (r.status === "rejected") expect(isDeadlock(r.reason) ? "40P01" : r.reason).toBe("no error");
      }
      await sync(s.db);
      expect((await stateRow(s.db, s.noteId))!.uploadIds).toEqual([s.u, extra].sort());
      expect(await bodies(s.db, s.noteId)).toEqual([[s.u, "fresh text"], [extra, "extra file"]].sort());
      expect((await stateRow(s.db, s.noteId))!.attachmentsDirty).toBe(false);
    }
  });

  it("sync and note delete don't deadlock", async () => {
    const s = await scene();
    const { noteId } = await linkedNote(s.db, s.alice.id, [{ row: done("going away") }]);
    const gate = makeGate();
    const run = sync(s.db, { hooks: { afterSyncStateLocked: gate.wait } });
    await reach(gate, run);
    const del = s.pool.query(`delete from notes where id = $1`, [noteId]);
    try {
      expect(await waitForBlockedOrSettled(s.pool, del)).toBe("blocked");
    } finally {
      gate.open();
    }
    expect(await run).toEqual({ notes: 1, rows: 1, failed: 0 });
    expect((await del).rowCount).toBe(1);
    expect((await s.pool.query(`select count(*)::int as n from note_search_sections where note_id = $1`, [noteId])).rows[0].n).toBe(0);
  });
});

describe("startAttachmentIndexSync", () => {
  it("runs every 15 seconds by default", () => {
    expect(ATTACHMENT_INDEX_SYNC_INTERVAL_MS).toBe(15_000);
  });

  it("startAttachmentIndexSync runs on its interval and stops", async () => {
    const s = await scene();
    const { noteId, ids: [u] } = await linkedNote(s.db, s.alice.id, [{ row: done("first") }]);
    const results: AttachmentIndexSyncResult[] = [];
    let second!: () => void;
    const secondRun = new Promise<void>(r => (second = r));
    const job = startAttachmentIndexSync(s.db, captureLog().log, {
      intervalMs: 50,
      afterRunForTest: async r => {
        results.push(r);
        if (results.length === 1) {
          await replaceSegments(s.db, u!, [{ number: 1, source: "text_layer", text: "second" }]);
          await setDirty(s.db, noteId, true);
        } else if (results.length === 2) second();
      },
    });
    await Promise.race([secondRun, sleep(10_000)]);
    await job.stop();
    expect(results.slice(0, 2)).toEqual([{ notes: 1, rows: 1, failed: 0 }, { notes: 1, rows: 1, failed: 0 }]);
    expect(await bodies(s.db, noteId)).toEqual([[u, "second"]]);
    const after = results.length;
    await new Promise(r => setTimeout(r, 200));
    expect(results.length).toBe(after);
  });

  it("stop() waits for the transaction in flight and starts no other", async () => {
    const s = await scene();
    const a = await linkedNote(s.db, s.alice.id, [{ row: done("a") }]);
    const b = await linkedNote(s.db, s.alice.id, [{ row: done("b") }]);
    const [first, second] = [a.noteId, b.noteId].sort();
    const gate = makeGate();
    const locked: string[] = [];
    const job = startAttachmentIndexSync(s.db, captureLog().log, {
      intervalMs: 60_000,
      hooks: { afterSyncStateLocked: async id => { locked.push(id); if (id === first) await gate.wait(); } },
    });
    let stopped = false;
    let stopping: Promise<void> | undefined;
    try {
      await reach(gate, sleep(10_000));
      stopping = job.stop().then(() => { stopped = true; });
      await sleep(100);
      expect(stopped).toBe(false);
    } finally {
      gate.open();
      await (stopping ?? job.stop());
    }
    expect(locked).toEqual([first]);
    expect((await stateRow(s.db, first!))!.attachmentsDirty).toBe(false);
    expect((await stateRow(s.db, second!))!.attachmentsDirty).toBe(true);
    expect((await s.pool.query(`select count(*)::int as n from pg_stat_activity where datname = current_database() and state like 'idle in transaction%'`)).rows[0].n).toBe(0);
  });
});

describe("wiring in index.ts", () => {
  const src = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/index.ts"), "utf8");

  it("starts after listen, whatever the extractor setting", () => {
    const callAt = src.indexOf("startAttachmentIndexSync(db, logger)");
    expect(callAt).toBeGreaterThan(src.indexOf(".listen("));
    const line = src.slice(src.lastIndexOf("\n", callAt), src.indexOf("\n", callAt));
    expect(line).not.toMatch(/extractor|collab/);
  });

  it("the shutdown handler stops the sync before app.close() and pool.end()", () => {
    const onceAt = src.indexOf("process.once(");
    const stopAt = src.indexOf("attachmentIndexSync.stop()", onceAt);
    expect(onceAt).toBeGreaterThan(-1);
    expect(stopAt).toBeGreaterThan(onceAt);
    for (const step of [".then(() => collab.destroy())", ".then(() => app.close())", ".then(() => pool.end())"]) {
      expect(src.indexOf(step, onceAt)).toBeGreaterThan(stopAt);
    }
  });
});
