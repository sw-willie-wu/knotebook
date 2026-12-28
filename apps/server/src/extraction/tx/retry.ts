/** Locks only the file's extraction row, so it can't deadlock with a claim, a result write or a delete: it waits for them, or they for it. */
import { eq, sql } from "drizzle-orm";
import type { Tx } from "../../db/tx.js";
import { attachmentExtractions as ae, spaceItemExtractions as sie, spaceItems, uploads } from "../../db/schema.js";
import { mimeInScope } from "../candidates.js";
import { textStateOf, type FileTextContext } from "../text-state.js";

export type RetrySource = "upload" | "item";
export type RetryOutcome = "queued" | "already_pending" | "too_large" | "unavailable" | "not_found";

const TABLES = {
  upload: { files: uploads, fileKey: uploads.id, rows: ae, rowKey: ae.uploadId },
  item: { files: spaceItems, fileKey: spaceItems.id, rows: sie, rowKey: sie.itemId },
} as const;

/** The caller has checked that the user may have this file read again. */
export async function queueRetryInTx(tx: Tx, source: RetrySource, id: string, ctx: FileTextContext): Promise<RetryOutcome> {
  const t = TABLES[source];
  // Before the file: this may wait for a delete, whose cascade takes the row, and only a later read sees that the file is gone too.
  const [row] = await tx
    .select({
      status: t.rows.status, extractorVersion: t.rows.extractorVersion, reextractRequested: sql<boolean>`${t.rows.reextractRequestedAt} is not null`,
      errorCode: t.rows.errorCode, truncatedReason: t.rows.truncatedReason, chars: t.rows.chars, pageCount: t.rows.pageCount,
    })
    .from(t.rows)
    .where(eq(t.rowKey, id))
    .for("update");
  const [file] = await tx.select({ mime: t.files.mime, size: t.files.size }).from(t.files).where(eq(t.fileKey, id));
  // A link in the library has neither.
  if (!file || file.mime === null || file.size === null) return "not_found";
  const { mime, size } = file;

  // `textStateOf` still describes a stored result in both cases, but the queue would never pick the file up.
  if (ctx.formats === null || !mimeInScope(mime, ctx.formats)) return "unavailable";
  // The segment counts only choose between the reasons of a partial result, all of which can be retried.
  const state = textStateOf({ mime, size, extraction: row === undefined ? null : { ...row, segments: 0, emptySegments: 0 } }, ctx);
  if (state?.state === "pending") return "already_pending";
  if (state === undefined || state.state === "done") return "unavailable";
  if (size > ctx.maxBytes) return "too_large";
  await tx.update(t.rows).set({ reextractRequestedAt: sql`now()` }).where(eq(t.rowKey, id));
  return "queued";
}
