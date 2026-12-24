import { describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { and, asc, eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/index.js";
import { attachmentExtractions, attachmentSegments, uploads } from "../src/db/schema.js";
import { buildTestApp } from "./helpers.js";
import { cookieOf, seedNote, seedUser } from "./group-helpers.js";
import { imageDoc, seedDoc, seedUpload } from "./copy-helpers.js";

type ExtractionInsert = typeof attachmentExtractions.$inferInsert;
type SegmentInput = Omit<typeof attachmentSegments.$inferInsert, "uploadId">;

const PDF = "application/pdf";
const T0 = new Date("2026-01-02T03:04:05.678Z");
const T1 = new Date("2026-01-03T03:04:05.678Z");
const T2 = new Date("2026-01-04T03:04:05.678Z");
const T3 = new Date("2026-01-05T03:04:05.678Z");

const copy = async (app: FastifyInstance, noteId: string, userId: string) =>
  app.inject({ method: "POST", url: `/api/notes/${noteId}/copy`, cookies: await cookieOf(userId), payload: {} });

async function seedExtraction(db: Db, uploadId: string, row: Omit<ExtractionInsert, "uploadId">, segments: SegmentInput[] = []): Promise<void> {
  await db.insert(attachmentExtractions).values({ uploadId, ...row });
  if (segments.length > 0) await db.insert(attachmentSegments).values(segments.map(s => ({ uploadId, ...s })));
}

async function extractionOf(db: Db, uploadId: string) {
  const [row] = await db.select().from(attachmentExtractions).where(eq(attachmentExtractions.uploadId, uploadId));
  return row ?? null;
}

async function segmentsOf(db: Db, uploadId: string) {
  const rows = await db.select().from(attachmentSegments).where(eq(attachmentSegments.uploadId, uploadId)).orderBy(asc(attachmentSegments.ord));
  return rows.map(({ uploadId: _u, ...rest }) => rest);
}

async function extractionCount(db: Db): Promise<number> {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(attachmentExtractions);
  return r!.n;
}

async function segmentCount(db: Db): Promise<number> {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(attachmentSegments);
  return r!.n;
}

async function copiedUploadId(db: Db, noteId: string, fileName: string): Promise<string> {
  const rows = await db.select({ id: uploads.id }).from(uploads).where(and(eq(uploads.noteId, noteId), eq(uploads.fileName, fileName)));
  expect(rows).toHaveLength(1);
  return rows[0]!.id;
}

async function backendPid(c: PoolClient): Promise<number> {
  return (await c.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
}

/** Polls until `waitingSql` (one int column `n`, parameter $1 = `pid`) reports a waiter; "settled" if `pending` finishes first. */
async function blockedOrSettled(pool: Pool, pending: Promise<unknown>, waitingSql: string, pid: number): Promise<"blocked" | "settled"> {
  let settled = false;
  void pending.then(() => { settled = true; }, () => { settled = true; });
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (settled) return "settled";
    const { rows } = await pool.query<{ n: number }>(waitingSql, [pid]);
    if (rows[0]!.n > 0) return "blocked";
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error("blockedOrSettled: neither blocked nor settled within 5 s");
}

const SOMEONE_WAITS_ON_PID = "select count(*)::int as n from pg_stat_activity where datname = current_database() and $1 = any(pg_blocking_pids(pid))";
const PID_WAITS = "select cardinality(pg_blocking_pids($1))::int as n";

const doneRow = (over: Partial<ExtractionInsert> = {}): Omit<ExtractionInsert, "uploadId"> => ({
  status: "done",
  extractorVersion: 1,
  toolRelease: "1.2.3",
  flavor: "standard",
  errorCode: null,
  chars: 5,
  pageCount: 2,
  pagesWithoutText: 1,
  truncatedReason: null,
  attempts: 0,
  claimedAt: null,
  reextractRequestedAt: null,
  extractedAt: T0,
  updatedAt: T1,
  ...over,
});

const twoPages: SegmentInput[] = [
  { ord: 0, kind: "page", number: 1, label: "p1", format: "text", source: "text_layer", text: "hello" },
  { ord: 1, kind: "page", number: 2, label: "", format: "markdown", source: "none", text: "" },
];

describe("copying a note with extracted attachments", () => {
  it("copy carries non-pending rows and segments under the new upload id, claimed_at null, attempts 0", async () => {
    const { app, db, uploadsDir } = await buildTestApp();
    const u = await seedUser(db);
    const src = await seedNote(db, { ownerId: u.id }, { title: "Src" });
    const up = await seedUpload(db, uploadsDir, src.id, u.id, undefined, { mime: PDF, fileName: "a.pdf" });
    await seedDoc(db, src.id, imageDoc([`/api/uploads/${up}`]));
    // A re-extraction that failed keeps the old segments with an error code; the row is also claimed and has a pending recognise request.
    await seedExtraction(db, up, doneRow({ errorCode: "timeout", attempts: 2, claimedAt: T2, reextractRequestedAt: T3, truncatedReason: "time" }), twoPages);
    const srcBefore = await extractionOf(db, up);

    const res = await copy(app, src.id, u.id);
    expect(res.statusCode).toBe(201);
    const newUp = await copiedUploadId(db, res.json().id as string, "a.pdf");
    expect(newUp).not.toBe(up);

    expect(await extractionOf(db, newUp)).toEqual({ ...srcBefore, uploadId: newUp, claimedAt: null, attempts: 0 });
    expect(await segmentsOf(db, newUp)).toEqual(await segmentsOf(db, up));
    expect(await segmentsOf(db, newUp)).toHaveLength(2);
    expect(await extractionOf(db, up)).toEqual(srcBefore);
  });

  it("pending source rows are not copied; the new upload becomes a candidate", async () => {
    const { app, db, uploadsDir } = await buildTestApp();
    const u = await seedUser(db);
    const src = await seedNote(db, { ownerId: u.id }, { title: "Src" });
    const pending = await seedUpload(db, uploadsDir, src.id, u.id, undefined, { mime: PDF, fileName: "pending.pdf" });
    const done = await seedUpload(db, uploadsDir, src.id, u.id, undefined, { mime: PDF, fileName: "done.pdf" });
    await seedDoc(db, src.id, imageDoc([`/api/uploads/${pending}`, `/api/uploads/${done}`]));
    await seedExtraction(db, pending, { status: "pending", claimedAt: T2, attempts: 1 });
    await seedExtraction(db, done, doneRow(), twoPages);

    const res = await copy(app, src.id, u.id);
    expect(res.statusCode).toBe(201);
    const noteId = res.json().id as string;
    const newPending = await copiedUploadId(db, noteId, "pending.pdf");
    // No row at all is the "new attachment" case of the candidate rules, so the next round picks it up on its own.
    expect(await extractionOf(db, newPending)).toBeNull();
    expect(await segmentsOf(db, newPending)).toEqual([]);
    expect(await extractionOf(db, await copiedUploadId(db, noteId, "done.pdf"))).toMatchObject({ status: "done" });
    expect(await extractionOf(db, pending)).toMatchObject({ status: "pending", attempts: 1 });
  });

  it("failed and unsupported rows are copied too", async () => {
    const { app, db, uploadsDir } = await buildTestApp();
    const u = await seedUser(db);
    const src = await seedNote(db, { ownerId: u.id }, { title: "Src" });
    const failed = await seedUpload(db, uploadsDir, src.id, u.id, undefined, { mime: PDF, fileName: "failed.pdf" });
    const unsupported = await seedUpload(db, uploadsDir, src.id, u.id, undefined, { mime: PDF, fileName: "unsupported.pdf" });
    const partial = await seedUpload(db, uploadsDir, src.id, u.id, undefined, { mime: PDF, fileName: "partial.pdf" });
    await seedDoc(db, src.id, imageDoc([failed, unsupported, partial].map(id => `/api/uploads/${id}`)));
    await seedExtraction(db, failed, doneRow({ status: "failed", errorCode: "encrypted", chars: 0, pageCount: null, pagesWithoutText: 0, extractedAt: null }));
    await seedExtraction(db, unsupported, doneRow({ status: "unsupported", errorCode: "unsupported_type", flavor: "ocr", chars: 0, pageCount: null, pagesWithoutText: 0 }));
    await seedExtraction(db, partial, doneRow({ status: "partial", truncatedReason: "max_pages", attempts: 1 }), twoPages);

    const res = await copy(app, src.id, u.id);
    expect(res.statusCode).toBe(201);
    const noteId = res.json().id as string;
    for (const [old, name] of [[failed, "failed.pdf"], [unsupported, "unsupported.pdf"], [partial, "partial.pdf"]] as const) {
      const fresh = await copiedUploadId(db, noteId, name);
      const source = (await extractionOf(db, old))!;
      expect(await extractionOf(db, fresh)).toEqual({ ...source, uploadId: fresh, attempts: 0 });
      expect(await segmentsOf(db, fresh)).toEqual(await segmentsOf(db, old));
    }
  });

  it("source rows of uploads not owned by the source note are untouched", async () => {
    const { app, db, uploadsDir } = await buildTestApp();
    const u = await seedUser(db);
    const src = await seedNote(db, { ownerId: u.id }, { title: "Src" });
    const other = await seedNote(db, { ownerId: u.id }, { title: "Other" });
    const own = await seedUpload(db, uploadsDir, src.id, u.id, undefined, { mime: PDF, fileName: "own.pdf" });
    // Pasted from the other note: the copy keeps its URL and does not copy the upload.
    const foreign = await seedUpload(db, uploadsDir, other.id, u.id, undefined, { mime: PDF, fileName: "foreign.pdf" });
    // The source's own attachment that the document no longer shows is not copied either.
    const unreferenced = await seedUpload(db, uploadsDir, src.id, u.id, undefined, { mime: PDF, fileName: "unreferenced.pdf" });
    await seedDoc(db, src.id, imageDoc([`/api/uploads/${own}`, `/api/uploads/${foreign}`]));
    await seedExtraction(db, own, doneRow(), twoPages);
    await seedExtraction(db, foreign, doneRow({ attempts: 2, claimedAt: T2 }), twoPages);
    await seedExtraction(db, unreferenced, doneRow(), twoPages);
    const [foreignBefore, unreferencedBefore] = [await extractionOf(db, foreign), await extractionOf(db, unreferenced)];
    const [rowsBefore, segmentsBefore] = [await extractionCount(db), await segmentCount(db)];

    const res = await copy(app, src.id, u.id);
    expect(res.statusCode).toBe(201);
    const noteId = res.json().id as string;
    expect((await db.select({ id: uploads.id }).from(uploads).where(eq(uploads.noteId, noteId))).length).toBe(1);
    const newOwn = await copiedUploadId(db, noteId, "own.pdf");
    expect(await segmentsOf(db, newOwn)).toEqual(await segmentsOf(db, own));
    expect(await extractionCount(db)).toBe(rowsBefore + 1);
    expect(await segmentCount(db)).toBe(segmentsBefore + twoPages.length);
    expect(await extractionOf(db, foreign)).toEqual(foreignBefore);
    expect(await extractionOf(db, unreferenced)).toEqual(unreferencedBefore);
    expect(await segmentsOf(db, foreign)).toHaveLength(2);
  });

  it("copy waits for a claim's FOR UPDATE and both finish", async () => {
    const { app, db, uploadsDir } = await buildTestApp();
    const pool = db.$client;
    const u = await seedUser(db);
    const src = await seedNote(db, { ownerId: u.id }, { title: "Src" });
    const up = await seedUpload(db, uploadsDir, src.id, u.id, undefined, { mime: PDF, fileName: "a.pdf" });
    await seedDoc(db, src.id, imageDoc([`/api/uploads/${up}`]));
    await seedExtraction(db, up, doneRow({ extractorVersion: 1 }), twoPages);

    // Same lock shape as claiming the row for a re-extraction: the note KEY SHARE, then the row FOR UPDATE, then claimed_at.
    const claim = await pool.connect();
    let pending: Promise<Awaited<ReturnType<typeof copy>>> | undefined;
    try {
      const claimPid = await backendPid(claim);
      await claim.query("begin");
      await claim.query("select id from notes where id = $1 and deleted_at is null for key share", [src.id]);
      await claim.query("select upload_id from attachment_extractions where upload_id = $1 for update", [up]);
      await claim.query("update attachment_extractions set claimed_at = date_trunc('milliseconds', now()) where upload_id = $1", [up]);

      pending = copy(app, src.id, u.id);
      expect(await blockedOrSettled(pool, pending, SOMEONE_WAITS_ON_PID, claimPid)).toBe("blocked");
      await claim.query("commit");
    } finally {
      await claim.query("rollback").catch(() => {});
      claim.release();
    }

    const res = await pending!;
    expect(res.statusCode).toBe(201);
    const newUp = await copiedUploadId(db, res.json().id as string, "a.pdf");
    expect(await extractionOf(db, newUp)).toMatchObject({ status: "done", claimedAt: null, attempts: 0 });
    expect(await segmentsOf(db, newUp)).toEqual(await segmentsOf(db, up));
    expect((await extractionOf(db, up))!.claimedAt).not.toBeNull();
  });

  it("a result write waits for the copy; the copy carries the rows and segments as they were before the write", async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    let reached!: () => void;
    const atSpaceLock = new Promise<void>(r => { reached = r; });
    const holder: { noteId?: string } = {};
    const { app, db, uploadsDir } = await buildTestApp({
      groupTestHook: async (point, ctx) => {
        if (point !== "storage-space-locked" || ctx.noteId !== holder.noteId) return;
        reached();
        await gate;
      },
    });
    const pool = db.$client;
    const u = await seedUser(db);
    const src = await seedNote(db, { ownerId: u.id }, { title: "Src" });
    holder.noteId = src.id;
    const up = await seedUpload(db, uploadsDir, src.id, u.id, undefined, { mime: PDF, fileName: "a.pdf" });
    await seedDoc(db, src.id, imageDoc([`/api/uploads/${up}`]));
    await seedExtraction(db, up, doneRow({ claimedAt: T2 }), twoPages);

    const pending = copy(app, src.id, u.id);
    await atSpaceLock;

    // Same lock shape as writing a result: the note KEY SHARE, then the row FOR UPDATE, then segments and row.
    const writer = await pool.connect();
    try {
      const writerPid = await backendPid(writer);
      await writer.query("begin");
      await writer.query("select id from notes where id = $1 for key share", [src.id]);
      const rowLock = writer.query("select upload_id from attachment_extractions where upload_id = $1 for update", [up]);
      expect(await blockedOrSettled(pool, rowLock, PID_WAITS, writerPid)).toBe("blocked");
      release();
      expect((await pending).statusCode).toBe(201);
      await rowLock;
      await writer.query("delete from attachment_segments where upload_id = $1", [up]);
      await writer.query(
        "insert into attachment_segments (upload_id, ord, kind, number, label, format, source, text) values ($1, 0, 'page', 1, '', 'text', 'ocr', 'rewritten')",
        [up],
      );
      await writer.query("update attachment_extractions set chars = 9, page_count = 1, pages_without_text = 0, claimed_at = null where upload_id = $1", [up]);
      await writer.query("commit");
    } finally {
      release();
      await writer.query("rollback").catch(() => {});
      writer.release();
    }

    const res = await pending;
    const newUp = await copiedUploadId(db, res.json().id as string, "a.pdf");
    expect(await extractionOf(db, newUp)).toMatchObject({ chars: 5, pageCount: 2, pagesWithoutText: 1, claimedAt: null });
    expect((await segmentsOf(db, newUp)).map(s => s.text)).toEqual(["hello", ""]);
    expect((await segmentsOf(db, up)).map(s => s.text)).toEqual(["rewritten"]);
  });
});
