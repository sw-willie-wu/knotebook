import type { FastifyBaseLogger } from "fastify";
import { sql } from "drizzle-orm";
import type { CopiedFileRef } from "@knotebook/shared";
import type { Db } from "../db/index.js";
import { errorSummaryFields } from "../lib/redact-db-error.js";

const BUDGET_MS = 10_000;

/**
 * Best effort, never throws: a new file without a row is an extraction candidate of its own, so whatever isn't copied here is extracted again. Not inside
 * the transaction that creates the files: segments carry a trigram index, and writing many would hold the space lock for long. One statement per file sees
 * one snapshot, so a result being written to the source can't mix with its older segments. A pending row isn't copied, as in `copyExtractionsInTx`, whose
 * columns these are.
 */
export async function copyItemTextsAfterCommit(
  deps: { db: Db; log: FastifyBaseLogger },
  files: ReadonlyArray<CopiedFileRef>,
  now: () => number = Date.now,
): Promise<void> {
  const deadline = now() + BUDGET_MS;
  for (const [i, f] of files.entries()) {
    if (now() >= deadline) {
      deps.log.warn({ copied: i, left: files.length - i }, "Out of time copying the extracted text of copied files; the rest is extracted again");
      return;
    }
    try {
      await deps.db.execute(sql`
        with copied as (
          insert into space_item_extractions (item_id, status, extractor_version, tool_release, flavor, error_code, chars, page_count,
            pages_without_text, truncated_reason, attempts, claimed_at, reextract_requested_at, extracted_at, updated_at)
          select ${f.toItemId}::uuid, e.status, e.extractor_version, e.tool_release, e.flavor, e.error_code, e.chars, e.page_count,
            e.pages_without_text, e.truncated_reason, 0, null, e.reextract_requested_at, e.extracted_at, e.updated_at
          from space_item_extractions e
          where e.item_id = ${f.fromItemId}::uuid and e.status <> 'pending'
          on conflict do nothing
          returning item_id)
        insert into space_item_segments (item_id, ord, kind, number, label, format, source, text)
        select copied.item_id, s.ord, s.kind, s.number, s.label, s.format, s.source, s.text
        from space_item_segments s, copied
        where s.item_id = ${f.fromItemId}::uuid`);
    } catch (err) {
      deps.log.warn({ ...errorSummaryFields(err), itemId: f.toItemId }, "Could not copy the extracted text of a copied file; it is extracted again");
    }
  }
}
