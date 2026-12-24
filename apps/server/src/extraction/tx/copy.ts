import { sql } from "drizzle-orm";
import type { Tx } from "../../db/tx.js";

// Taken before the space lock, so waiting for a claim or result write on the rows that exist now doesn't hold the space lock.
export async function lockSourceExtractionsInTx(tx: Tx, uploadIds: readonly string[]): Promise<void> {
  if (uploadIds.length === 0) return;
  await tx.execute(sql`
    select upload_id from attachment_extractions
    where upload_id = any(${sql.param([...uploadIds])}::uuid[])
    order by upload_id
    for share`);
}

/**
 * `mapping` is source upload id -> new upload id; the new uploads rows must already exist (FK), and `lockSourceExtractionsInTx`
 * must have run before the space lock. A pending row is not copied: with no row the new upload is a candidate of its own,
 * while a copied pending row would carry the source's claim state.
 */
export async function copyExtractionsInTx(tx: Tx, mapping: ReadonlyMap<string, string>): Promise<void> {
  if (mapping.size === 0) return;
  const oldIds = [...mapping.keys()];
  const newIds = [...mapping.values()];
  // claimed_at and attempts belong to the source's attempt in flight, not to the bytes. `for share of e` also covers rows created
  // after the up-front lock, so no result write can change a copied row's segments before the next statement copies them.
  await tx.execute(sql`
    insert into attachment_extractions (upload_id, status, extractor_version, tool_release, flavor, error_code, chars, page_count,
      pages_without_text, truncated_reason, attempts, claimed_at, reextract_requested_at, extracted_at, updated_at)
    select m.new_id, e.status, e.extractor_version, e.tool_release, e.flavor, e.error_code, e.chars, e.page_count,
      e.pages_without_text, e.truncated_reason, 0, null, e.reextract_requested_at, e.extracted_at, e.updated_at
    from attachment_extractions e
    join unnest(${sql.param(oldIds)}::uuid[], ${sql.param(newIds)}::uuid[]) as m(old_id, new_id) on m.old_id = e.upload_id
    where e.status <> 'pending'
    for share of e`);
  await tx.execute(sql`
    insert into attachment_segments (upload_id, ord, kind, number, label, format, source, text)
    select m.new_id, s.ord, s.kind, s.number, s.label, s.format, s.source, s.text
    from attachment_segments s
    join unnest(${sql.param(oldIds)}::uuid[], ${sql.param(newIds)}::uuid[]) as m(old_id, new_id) on m.old_id = s.upload_id
    join attachment_extractions copied on copied.upload_id = m.new_id`);
}
