import { sql, type SQL } from "drizzle-orm";
import type { ExtractionStatusDto } from "@knotebook/shared";
import type { DbOrTx } from "../db/tx.js";
import {
  attachmentExtractions as ae, attachmentSegments as segments, notes, spaceItemExtractions as sie, spaceItemSegments as itemSegments, spaceItems, uploads,
} from "../db/schema.js";
import { inScopeSql, itemInScopeSql, unclaimedSql } from "./candidates.js";

const notInTrash = sql`${notes.deletedAt} is null`;

/** Over `attachment_extractions` joined to its upload and note. */
export function rerecognizeEligibleSql(abandonAfterMs: number): SQL {
  return sql`${notInTrash}
    and ${ae.status} <> 'pending'
    and ${unclaimedSql(abandonAfterMs)}
    and ${ae.reextractRequestedAt} is null
    and exists (select 1 from ${segments} where ${segments.uploadId} = ${ae.uploadId} and ${segments.source} = 'none')`;
}

/** Over `space_item_extractions` alone: library files have no trash. */
export function rerecognizeEligibleItemSql(abandonAfterMs: number): SQL {
  return sql`${sie.status} <> 'pending'
    and ${unclaimedSql(abandonAfterMs, sie.claimedAt)}
    and ${sie.reextractRequestedAt} is null
    and exists (select 1 from ${itemSegments} where ${itemSegments.itemId} = ${sie.itemId} and ${itemSegments.source} = 'none')`;
}

const rowsFrom = sql`from ${ae} join ${uploads} on ${uploads.id} = ${ae.uploadId} join ${notes} on ${notes.id} = ${uploads.noteId}`;

/** `formats` null (no health check has succeeded yet) leaves out files that have no row. */
export async function extractionCounts(db: DbOrTx, formats: readonly string[] | null): Promise<ExtractionStatusDto["counts"]> {
  const counts: ExtractionStatusDto["counts"] = { pending: 0, done: 0, partial: 0, failed: 0, unsupported: 0 };
  const byStatus = await db.execute<{ status: keyof typeof counts; n: number }>(
    sql`select ${ae.status} as status, count(*)::int as n ${rowsFrom} where ${notInTrash} group by ${ae.status}`,
  );
  for (const r of byStatus.rows) counts[r.status] = r.n;
  const itemsByStatus = await db.execute<{ status: keyof typeof counts; n: number }>(
    sql`select ${sie.status} as status, count(*)::int as n from ${sie} group by ${sie.status}`,
  );
  for (const r of itemsByStatus.rows) counts[r.status] += r.n;
  if (formats !== null) {
    const rowless = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from ${uploads} join ${notes} on ${notes.id} = ${uploads.noteId}
        where ${inScopeSql(formats)} and not exists (select 1 from ${ae} where ${ae.uploadId} = ${uploads.id})`,
    );
    const rowlessItems = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from ${spaceItems}
        where ${itemInScopeSql(formats)} and not exists (select 1 from ${sie} where ${sie.itemId} = ${spaceItems.id})`,
    );
    counts.pending += rowless.rows[0]!.n + rowlessItems.rows[0]!.n;
  }
  return counts;
}

export async function rerecognizeCounts(db: DbOrTx, abandonAfterMs: number): Promise<ExtractionStatusDto["rerecognize"]> {
  const { rows } = await db.execute<ExtractionStatusDto["rerecognize"]>(
    sql`select count(*) filter (where ${rerecognizeEligibleSql(abandonAfterMs)})::int as eligible,
        count(*) filter (where ${ae.reextractRequestedAt} is not null)::int as queued
      ${rowsFrom} where ${notInTrash}`,
  );
  const { rows: items } = await db.execute<ExtractionStatusDto["rerecognize"]>(
    sql`select count(*) filter (where ${rerecognizeEligibleItemSql(abandonAfterMs)})::int as eligible,
        count(*) filter (where ${sie.reextractRequestedAt} is not null)::int as queued
      from ${sie}`,
  );
  return { eligible: rows[0]!.eligible + items[0]!.eligible, queued: rows[0]!.queued + items[0]!.queued };
}
