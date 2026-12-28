/**
 * Lock order: notes KEY SHARE → uploads KEY SHARE (the FK check of the placeholder insert) → attachment_extractions row. The result write takes no
 * uploads lock; it takes notes KEY SHARE, then the note's search state row, then attachment_extractions. The claim never takes the state row, so the
 * two can't cycle. Deleting a note takes notes FOR UPDATE before it reaches uploads
 * (`delete-notes.ts`), so it waits here instead of crossing these locks.
 * A library file: space_items KEY SHARE → space_item_extractions row, the order a file or group delete takes them in (the item row, then the cascade).
 */
import { and, eq, isNull, lt, sql } from "drizzle-orm";
import type { Tx } from "../../db/tx.js";
import {
  attachmentExtractions as ae, attachmentSegments, notes, spaceItemExtractions as sie, spaceItems, spaceItemSegments, uploads, type ExtractionRowStatus,
} from "../../db/schema.js";
import { candidateConditionSql, itemCandidateConditionSql, nextCandidateSql, type CandidateParams } from "../candidates.js";
import { mayResume, resumePageOf, type CutRow, type ResumePoint } from "../resume.js";
import type { ExtractionTxHooks } from "./write-result.js";

export type ClaimedFile = { kind: "upload"; uploadId: string; noteId: string } | { kind: "item"; itemId: string };
export interface Claim {
  file: ClaimedFile;
  mime: string;
  size: number;
  claimedAt: Date;
  priorStatus: ExtractionRowStatus;
  attempts: number;
  /** Holds for as long as the claim does: only a result write changes the segments, and it needs the claim. */
  resume: ResumePoint | null;
}

/** The stored file's name in the uploads directory. */
export function claimFileId(claim: Claim): string {
  return claim.file.kind === "upload" ? claim.file.uploadId : claim.file.itemId;
}

export function claimLogFields(claim: Claim): { uploadId: string } | { itemId: string } {
  return claim.file.kind === "upload" ? { uploadId: claim.file.uploadId } : { itemId: claim.file.itemId };
}

const SEGMENTS = {
  upload: { segs: attachmentSegments, segKey: attachmentSegments.uploadId },
  item: { segs: spaceItemSegments, segKey: spaceItemSegments.itemId },
} as const;

/** The caller holds the file's extraction row. */
async function resumePointInTx(tx: Tx, source: keyof typeof SEGMENTS, id: string, row: CutRow & { mime: string }, extractorVersion: number): Promise<ResumePoint | null> {
  if (!mayResume(row, row.mime, extractorVersion)) return null;
  const { segs, segKey } = SEGMENTS[source];
  const segments = await tx.select({ kind: segs.kind, number: segs.number, source: segs.source }).from(segs).where(eq(segKey, id));
  const fromPage = resumePageOf(row, segments);
  if (fromPage === null) return null;
  const before = await tx.select({ text: segs.text }).from(segs).where(and(eq(segKey, id), lt(segs.number, fromPage)));
  return { fromPage, charsBefore: before.reduce((n, s) => n + s.text.length, 0) };
}

/** Returns null both when nothing is a candidate and when the first one was taken meanwhile: retrying would pick the same unlocked candidate again. */
export async function claimNextInTx(tx: Tx, p: CandidateParams, hooks?: ExtractionTxHooks): Promise<Claim | null> {
  const picked = await tx.execute<{ source: "upload" | "item"; id: string; note_id: string | null }>(nextCandidateSql(p));
  const first = picked.rows[0];
  if (!first) return null;
  return first.source === "item" ? claimItemInTx(tx, p, first.id, hooks) : claimUploadInTx(tx, p, first.id, first.note_id!, hooks);
}

async function claimUploadInTx(tx: Tx, p: CandidateParams, uploadId: string, noteId: string, hooks?: ExtractionTxHooks): Promise<Claim | null> {
  const locked = await tx.select({ id: notes.id }).from(notes).where(and(eq(notes.id, noteId), isNull(notes.deletedAt))).for("key share");
  if (locked.length === 0) return null;
  await hooks?.afterClaimNotesLocked?.(uploadId);

  await tx.insert(ae).values({ uploadId, status: "pending" }).onConflictDoNothing({ target: ae.uploadId });
  const [row] = await tx
    .select({
      status: ae.status, attempts: ae.attempts, noteId: uploads.noteId, mime: uploads.mime, size: uploads.size,
      extractorVersion: ae.extractorVersion, truncatedReason: ae.truncatedReason, pageCount: ae.pageCount,
    })
    .from(ae)
    .innerJoin(uploads, eq(uploads.id, ae.uploadId))
    .innerJoin(notes, eq(notes.id, uploads.noteId))
    .where(and(eq(ae.uploadId, uploadId), candidateConditionSql(p)))
    // OF: without it the row lock would extend to the joined uploads and notes rows.
    .for("update", { of: ae, skipLocked: true });
  if (!row) return null;

  // clock_timestamp, not now(): a claim that waited on the note lock would otherwise look older and count as abandoned sooner by that wait.
  // Truncated to milliseconds so the JS Date handed back compares equal when the result write checks the claim; to_json gives ISO text whatever the session's DateStyle.
  const [claimed] = await tx
    .update(ae)
    .set({ claimedAt: sql`date_trunc('milliseconds', clock_timestamp())` })
    .where(eq(ae.uploadId, uploadId))
    .returning({ claimedAt: sql<string>`to_json(${ae.claimedAt})#>>'{}'` });
  return {
    file: { kind: "upload", uploadId, noteId: row.noteId }, mime: row.mime, size: row.size, claimedAt: new Date(claimed!.claimedAt),
    priorStatus: row.status, attempts: row.attempts, resume: await resumePointInTx(tx, "upload", uploadId, row, p.extractorVersion),
  };
}

async function claimItemInTx(tx: Tx, p: CandidateParams, itemId: string, hooks?: ExtractionTxHooks): Promise<Claim | null> {
  // Before the pending row: a delete committed in between would make its insert fail on the foreign key.
  const locked = await tx.select({ id: spaceItems.id }).from(spaceItems).where(and(eq(spaceItems.id, itemId), eq(spaceItems.kind, "file"))).for("key share");
  if (locked.length === 0) return null;
  await hooks?.afterClaimItemLocked?.(itemId);

  await tx.insert(sie).values({ itemId, status: "pending" }).onConflictDoNothing({ target: sie.itemId });
  const [row] = await tx
    .select({
      status: sie.status, attempts: sie.attempts, mime: spaceItems.mime, size: spaceItems.size,
      extractorVersion: sie.extractorVersion, truncatedReason: sie.truncatedReason, pageCount: sie.pageCount,
    })
    .from(sie)
    .innerJoin(spaceItems, eq(spaceItems.id, sie.itemId))
    .where(and(eq(sie.itemId, itemId), itemCandidateConditionSql(p)))
    // OF: without it the row lock would extend to the joined space_items row.
    .for("update", { of: sie, skipLocked: true });
  if (!row) return null;

  // clock_timestamp, not now(): a claim that waited on the space_items lock would otherwise look older; milliseconds and to_json as in an attachment's claim above.
  const [claimed] = await tx
    .update(sie)
    .set({ claimedAt: sql`date_trunc('milliseconds', clock_timestamp())` })
    .where(eq(sie.itemId, itemId))
    .returning({ claimedAt: sql<string>`to_json(${sie.claimedAt})#>>'{}'` });
  // Never null here: itemCandidateConditionSql requires kind = 'file', and space_items_file_chk requires both for files.
  const mime = row.mime!;
  return {
    file: { kind: "item", itemId }, mime, size: row.size!, claimedAt: new Date(claimed!.claimedAt), priorStatus: row.status, attempts: row.attempts,
    resume: await resumePointInTx(tx, "item", itemId, { ...row, mime }, p.extractorVersion),
  };
}
