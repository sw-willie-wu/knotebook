/**
 * Lock order: notes KEY SHARE → note_search_state row (`lockNoteSearchStateInTx`, the note index write's prefix) → attachment_extractions row FOR
 * UPDATE → attachment_segments rows → this upload's note_search_sections rows. A note delete takes notes FOR UPDATE first (`delete-notes.ts`), so it
 * queues on the note row. Trashing also takes notes FOR UPDATE, so a trash and a result write only queue, and a trashed note's result is still written.
 * Every kind of result takes the state row, creating it if missing: the attachment index sync relies on no result for the note being in flight while
 * it holds that row; otherwise it could read `pending` and clear dirty before this commits, and the upload would never be indexed.
 * Every settlement clears `attempts`, `reextract_requested_at` and `claimed_at` and records the version it was settled against, so the row stops
 * being a candidate (`candidates.ts`).
 */
import { and, eq, ne, sql } from "drizzle-orm";
import type { Tx } from "../../db/tx.js";
import { attachmentExtractions as ae, attachmentSegments, noteSearchSections, noteSearchState, notes } from "../../db/schema.js";
import { ATTACHMENT_SOURCE } from "../../notes/search-source.js";
import { sanitizeForIndex } from "../../notes/search-text.js";
import { lockNoteSearchStateInTx, type LockedSearchState } from "../../notes/tx/search-index.js";
import type { ExtractSuccess, Flavor } from "../contract.js";
import type { Claim } from "./claim.js";

export interface VersionInput { extractorVersion: number; flavor: Flavor | null; toolRelease: string | null }
export type ResultInput =
  | { kind: "success"; claim: Claim; body: ExtractSuccess }
  | { kind: "final_failure"; claim: Claim; status: "failed" | "unsupported"; errorCode: string; version: VersionInput }
  | { kind: "attempt_failed"; claim: Claim; version: VersionInput }
  | { kind: "release"; claim: Claim };
export type WriteOutcome = "replaced" | "kept" | "failed_kept" | "failed" | "attempt_counted" | "released" | "stale_claim" | "note_gone";
export interface ExtractionTxHooks {
  afterClaimNotesLocked?(uploadId: string): Promise<void>;
  afterResultNotesLocked?(uploadId: string): Promise<void>;
  afterResultStateLocked?(uploadId: string): Promise<void>;
}

const MAX_ATTEMPTS = 3;
const INSERT_BATCH = 500;

const settled = { attempts: 0, reextractRequestedAt: null, claimedAt: null, updatedAt: sql`now()` } as const;

type LockedRow = { status: string; extractorVersion: number | null };

export async function writeExtractionResultInTx(tx: Tx, input: ResultInput, hooks?: ExtractionTxHooks): Promise<WriteOutcome> {
  const { claim } = input;
  const note = await tx.select({ id: notes.id }).from(notes).where(eq(notes.id, claim.noteId)).for("key share");
  if (note.length === 0) return "note_gone";
  await hooks?.afterResultNotesLocked?.(claim.uploadId);
  const state = await lockNoteSearchStateInTx(tx, claim.noteId);
  await hooks?.afterResultStateLocked?.(claim.uploadId);

  const [row] = await tx
    .select({
      status: ae.status, extractorVersion: ae.extractorVersion, attempts: ae.attempts,
      claimMatches: sql<boolean>`coalesce(${ae.claimedAt} = ${claim.claimedAt.toISOString()}::timestamptz, false)`,
    })
    .from(ae)
    .where(eq(ae.uploadId, claim.uploadId))
    .for("update");
  // The row only disappears through the cascade from its upload, which goes with the note.
  if (!row) return "note_gone";
  if (!row.claimMatches) return "stale_claim";
  const where = eq(ae.uploadId, claim.uploadId);

  switch (input.kind) {
    case "release":
      await tx.update(ae).set({ claimedAt: null }).where(where);
      return "released";
    case "attempt_failed":
      if (row.attempts + 1 >= MAX_ATTEMPTS) return settleFailure(tx, claim.uploadId, row, "failed", "sidecar_error", input.version);
      await tx.update(ae).set({ attempts: row.attempts + 1, claimedAt: null, updatedAt: sql`now()` }).where(where);
      return "attempt_counted";
    case "final_failure":
      return settleFailure(tx, claim.uploadId, row, input.status, input.errorCode, input.version);
    case "success": {
      const outcome = await settleSuccess(tx, claim.uploadId, row, input.body);
      if (outcome === "replaced") await dropReplacedAttachmentRows(tx, claim, state);
      return outcome;
    }
  }
}

/** The sync writes the new segments' rows; an upload the document doesn't link has no rows and gets none. */
async function dropReplacedAttachmentRows(tx: Tx, claim: Claim, state: LockedSearchState): Promise<void> {
  if (!state.uploadIds.includes(claim.uploadId)) return;
  await tx
    .delete(noteSearchSections)
    .where(and(eq(noteSearchSections.noteId, claim.noteId), eq(noteSearchSections.sourceKind, ATTACHMENT_SOURCE), eq(noteSearchSections.sourceId, claim.uploadId)));
  await tx.update(noteSearchState).set({ attachmentsDirty: true }).where(eq(noteSearchState.noteId, claim.noteId));
}

const hasResult = (row: LockedRow) => row.status === "done" || row.status === "partial";

async function settleFailure(
  tx: Tx, uploadId: string, row: LockedRow, status: "failed" | "unsupported", errorCode: string, version: VersionInput,
): Promise<WriteOutcome> {
  const kept = hasResult(row);
  await tx
    .update(ae)
    .set({
      ...(kept ? {} : { status }),
      errorCode, extractorVersion: version.extractorVersion, flavor: version.flavor, toolRelease: version.toolRelease, ...settled,
    })
    .where(eq(ae.uploadId, uploadId));
  return kept ? "failed_kept" : "failed";
}

const segmentKey = (kind: string, number: number) => `${kind}:${number}`;

/** The `at` segment is cut part-way (or not returned at all), so it can't count as having its text. */
async function worseThanStored(tx: Tx, uploadId: string, body: ExtractSuccess): Promise<boolean> {
  const at = body.truncated ? segmentKey(body.truncated.at.kind, body.truncated.at.number) : null;
  const fresh = new Set(body.segments.filter(s => s.source !== "none").map(s => segmentKey(s.kind, s.number)).filter(k => k !== at));
  const old = await tx
    .select({ kind: attachmentSegments.kind, number: attachmentSegments.number })
    .from(attachmentSegments)
    .where(and(eq(attachmentSegments.uploadId, uploadId), ne(attachmentSegments.source, "none")));
  return old.some(s => !fresh.has(segmentKey(s.kind, s.number)));
}

async function settleSuccess(tx: Tx, uploadId: string, row: LockedRow, body: ExtractSuccess): Promise<WriteOutcome> {
  if (hasResult(row) && row.extractorVersion === body.tool.extractor_version && (await worseThanStored(tx, uploadId, body))) {
    await tx.update(ae).set(settled).where(eq(ae.uploadId, uploadId));
    return "kept";
  }
  await tx.delete(attachmentSegments).where(eq(attachmentSegments.uploadId, uploadId));
  const rows = body.segments.map((s, ord) => ({
    uploadId, ord, kind: s.kind, number: s.number, label: sanitizeForIndex(s.label), format: s.format, source: s.source, text: sanitizeForIndex(s.text),
  }));
  for (let i = 0; i < rows.length; i += INSERT_BATCH) await tx.insert(attachmentSegments).values(rows.slice(i, i + INSERT_BATCH));
  await tx
    .update(ae)
    .set({
      status: body.status,
      extractorVersion: body.tool.extractor_version,
      flavor: body.tool.flavor,
      toolRelease: body.tool.release,
      errorCode: null,
      chars: rows.reduce((n, r) => n + r.text.length, 0),
      pageCount: body.page_count,
      pagesWithoutText: body.pages_without_text.length,
      truncatedReason: body.truncated?.reason ?? null,
      extractedAt: sql`now()`,
      ...settled,
    })
    .where(eq(ae.uploadId, uploadId));
  return "replaced";
}
