import { sql, type SQL } from "drizzle-orm";
import type { ExtractionStatusDto } from "@knotebook/shared";
import type { DbOrTx } from "../db/tx.js";
import { attachmentExtractions as ae, attachmentSegments as segments, notes, uploads } from "../db/schema.js";
import { inScopeSql, unclaimedSql } from "./candidates.js";

const notInTrash = sql`${notes.deletedAt} is null`;

/** Over `attachment_extractions` joined to its upload and note. */
export function rerecognizeEligibleSql(abandonAfterMs: number): SQL {
  return sql`${notInTrash}
    and ${ae.status} <> 'pending'
    and ${unclaimedSql(abandonAfterMs)}
    and ${ae.reextractRequestedAt} is null
    and exists (select 1 from ${segments} where ${segments.uploadId} = ${ae.uploadId} and ${segments.source} = 'none')`;
}

const rowsFrom = sql`from ${ae} join ${uploads} on ${uploads.id} = ${ae.uploadId} join ${notes} on ${notes.id} = ${uploads.noteId}`;

/** `formats` null (no health check has succeeded yet) leaves out attachments that have no row. */
export async function extractionCounts(db: DbOrTx, formats: readonly string[] | null): Promise<ExtractionStatusDto["counts"]> {
  const counts: ExtractionStatusDto["counts"] = { pending: 0, done: 0, partial: 0, failed: 0, unsupported: 0 };
  const byStatus = await db.execute<{ status: keyof typeof counts; n: number }>(
    sql`select ${ae.status} as status, count(*)::int as n ${rowsFrom} where ${notInTrash} group by ${ae.status}`,
  );
  for (const r of byStatus.rows) counts[r.status] = r.n;
  if (formats !== null) {
    const rowless = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from ${uploads} join ${notes} on ${notes.id} = ${uploads.noteId}
        where ${inScopeSql(formats)} and not exists (select 1 from ${ae} where ${ae.uploadId} = ${uploads.id})`,
    );
    counts.pending += rowless.rows[0]!.n;
  }
  return counts;
}

export async function rerecognizeCounts(db: DbOrTx, abandonAfterMs: number): Promise<ExtractionStatusDto["rerecognize"]> {
  const { rows } = await db.execute<ExtractionStatusDto["rerecognize"]>(
    sql`select count(*) filter (where ${rerecognizeEligibleSql(abandonAfterMs)})::int as eligible,
        count(*) filter (where ${ae.reextractRequestedAt} is not null)::int as queued
      ${rowsFrom} where ${notInTrash}`,
  );
  return rows[0]!;
}
