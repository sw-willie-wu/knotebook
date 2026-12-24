/**
 * Lock order: notes KEY SHARE → uploads KEY SHARE (the FK check of the placeholder insert) → attachment_extractions row. The result write takes no
 * uploads lock; it takes notes KEY SHARE, then the note's search state row, then attachment_extractions. The claim never takes the state row, so the
 * two can't cycle. Deleting a note takes notes FOR UPDATE before it reaches uploads
 * (`delete-notes.ts`), so it waits here instead of crossing these locks.
 */
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Tx } from "../../db/tx.js";
import { attachmentExtractions as ae, notes, uploads, type ExtractionRowStatus } from "../../db/schema.js";
import { candidateConditionSql, candidateUploadsSql, type CandidateParams } from "../candidates.js";
import type { ExtractionTxHooks } from "./write-result.js";

export interface Claim { uploadId: string; noteId: string; mime: string; size: number; claimedAt: Date; priorStatus: ExtractionRowStatus; attempts: number }

/** Returns null both when nothing is a candidate and when the first one was taken meanwhile: retrying would pick the same unlocked candidate again. */
export async function claimNextInTx(tx: Tx, p: CandidateParams, hooks?: ExtractionTxHooks): Promise<Claim | null> {
  const picked = await tx.execute<{ upload_id: string; note_id: string }>(
    sql`select c.upload_id, c.note_id from (${candidateUploadsSql(p)}) c order by c.created_at desc, c.upload_id desc limit 1`,
  );
  const first = picked.rows[0];
  if (!first) return null;
  const uploadId = first.upload_id;

  const locked = await tx.select({ id: notes.id }).from(notes).where(and(eq(notes.id, first.note_id), isNull(notes.deletedAt))).for("key share");
  if (locked.length === 0) return null;
  await hooks?.afterClaimNotesLocked?.(uploadId);

  await tx.insert(ae).values({ uploadId, status: "pending" }).onConflictDoNothing({ target: ae.uploadId });
  const [row] = await tx
    .select({ status: ae.status, attempts: ae.attempts, noteId: uploads.noteId, mime: uploads.mime, size: uploads.size })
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
    uploadId, noteId: row.noteId, mime: row.mime, size: row.size, claimedAt: new Date(claimed!.claimedAt), priorStatus: row.status, attempts: row.attempts,
  };
}
