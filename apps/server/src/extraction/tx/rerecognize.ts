import { sql } from "drizzle-orm";
import type { Tx } from "../../db/tx.js";
import { attachmentExtractions as ae, notes, spaceItemExtractions as sie, uploads } from "../../db/schema.js";
import { rerecognizeEligibleItemSql, rerecognizeEligibleSql } from "../admin-queries.js";

/**
 * Only flags rows, so pressing twice is harmless. Locks only the rows themselves and skips any row already locked, so it never waits on a
 * result write or a note copy; a skipped row is left for the next press.
 */
export async function queueRerecognizeInTx(tx: Tx, abandonAfterMs: number): Promise<number> {
  const { rows } = await tx.execute<{ upload_id: string }>(sql`update ${ae} set reextract_requested_at = now()
    where ${ae.uploadId} in (
      select ${ae.uploadId} from ${ae}
        join ${uploads} on ${uploads.id} = ${ae.uploadId}
        join ${notes} on ${notes.id} = ${uploads.noteId}
      where ${rerecognizeEligibleSql(abandonAfterMs)}
      order by ${ae.uploadId}
      for update of ${ae} skip locked
    )
    returning ${ae.uploadId}`);
  const { rows: items } = await tx.execute<{ item_id: string }>(sql`update ${sie} set reextract_requested_at = now()
    where ${sie.itemId} in (
      select ${sie.itemId} from ${sie}
      where ${rerecognizeEligibleItemSql(abandonAfterMs)}
      order by ${sie.itemId}
      for update of ${sie} skip locked
    )
    returning ${sie.itemId}`);
  return rows.length + items.length;
}
