/**
 * Lock order: notes KEY SHARE → note_search_state row (`lockNoteSearchStateInTx`, the note index write's prefix) → attachment_extractions row FOR
 * UPDATE → attachment_segments rows → this upload's note_search_sections rows. A note delete takes notes FOR UPDATE first (`delete-notes.ts`), so it
 * queues on the note row. Trashing also takes notes FOR UPDATE, so a trash and a result write only queue, and a trashed note's result is still written.
 * Every kind of result takes the state row, creating it if missing: the attachment index sync relies on no result for the note being in flight while
 * it holds that row; otherwise it could read `pending` and clear dirty before this commits, and the upload would never be indexed.
 * A library file takes only its space_item_extractions row FOR UPDATE → space_item_segments rows: its segments are the searched text, with no copy
 * in a note's index. A file or group delete reaches that row only through the cascade, so it waits on this write or this write finds no row.
 * Every settlement clears `attempts`, `reextract_requested_at` and `claimed_at` and records the version it was settled against, so the row stops
 * being a candidate (`candidates.ts`).
 */
import { and, eq, ne, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import type { Tx } from "../../db/tx.js";
import {
  attachmentExtractions as ae, attachmentSegments, noteSearchSections, noteSearchState, notes, spaceItemExtractions as sie, spaceItemSegments,
} from "../../db/schema.js";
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
export type WriteOutcome = "replaced" | "kept" | "failed_kept" | "failed" | "attempt_counted" | "released" | "stale_claim" | "note_gone" | "item_gone";
export interface ExtractionTxHooks {
  afterClaimNotesLocked?(uploadId: string): Promise<void>;
  afterResultNotesLocked?(uploadId: string): Promise<void>;
  afterResultStateLocked?(uploadId: string): Promise<void>;
  afterClaimItemLocked?(itemId: string): Promise<void>;
  afterResultItemRowLocked?(itemId: string): Promise<void>;
}

const MAX_ATTEMPTS = 3;
const INSERT_BATCH = 500;

const settled = { attempts: 0, reextractRequestedAt: null, claimedAt: null, updatedAt: sql`now()` } as const;

type LockedRow = { status: string; extractorVersion: number | null; attempts: number; claimMatches: boolean };
type RowSet = Omit<PgUpdateSetSource<typeof ae>, "uploadId">;
type SegmentRow = Omit<typeof attachmentSegments.$inferInsert, "uploadId">;

/** One file's extraction row and segments; the two pairs of tables have the same columns apart from the key. */
interface ExtractionTarget {
  updateRow(tx: Tx, set: RowSet): Promise<void>;
  textSegmentKeys(tx: Tx): Promise<Array<{ kind: string; number: number }>>;
  replaceSegments(tx: Tx, rows: readonly SegmentRow[]): Promise<void>;
}

function uploadTarget(uploadId: string): ExtractionTarget {
  return {
    async updateRow(tx, set) {
      await tx.update(ae).set(set).where(eq(ae.uploadId, uploadId));
    },
    textSegmentKeys: tx =>
      tx
        .select({ kind: attachmentSegments.kind, number: attachmentSegments.number })
        .from(attachmentSegments)
        .where(and(eq(attachmentSegments.uploadId, uploadId), ne(attachmentSegments.source, "none"))),
    async replaceSegments(tx, rows) {
      await tx.delete(attachmentSegments).where(eq(attachmentSegments.uploadId, uploadId));
      for (let i = 0; i < rows.length; i += INSERT_BATCH) await tx.insert(attachmentSegments).values(rows.slice(i, i + INSERT_BATCH).map(r => ({ uploadId, ...r })));
    },
  };
}

function itemTarget(itemId: string): ExtractionTarget {
  return {
    async updateRow(tx, set) {
      await tx.update(sie).set(set).where(eq(sie.itemId, itemId));
    },
    textSegmentKeys: tx =>
      tx
        .select({ kind: spaceItemSegments.kind, number: spaceItemSegments.number })
        .from(spaceItemSegments)
        .where(and(eq(spaceItemSegments.itemId, itemId), ne(spaceItemSegments.source, "none"))),
    async replaceSegments(tx, rows) {
      await tx.delete(spaceItemSegments).where(eq(spaceItemSegments.itemId, itemId));
      for (let i = 0; i < rows.length; i += INSERT_BATCH) await tx.insert(spaceItemSegments).values(rows.slice(i, i + INSERT_BATCH).map(r => ({ itemId, ...r })));
    },
  };
}

const claimMatchesSql = (claimedAt: typeof ae.claimedAt | typeof sie.claimedAt, claim: Claim) =>
  sql<boolean>`coalesce(${claimedAt} = ${claim.claimedAt.toISOString()}::timestamptz, false)`;

export async function writeExtractionResultInTx(tx: Tx, input: ResultInput, hooks?: ExtractionTxHooks): Promise<WriteOutcome> {
  const { file } = input.claim;
  return file.kind === "item" ? writeItemResultInTx(tx, input, file.itemId, hooks) : writeUploadResultInTx(tx, input, file, hooks);
}

async function writeUploadResultInTx(tx: Tx, input: ResultInput, file: { uploadId: string; noteId: string }, hooks?: ExtractionTxHooks): Promise<WriteOutcome> {
  const note = await tx.select({ id: notes.id }).from(notes).where(eq(notes.id, file.noteId)).for("key share");
  if (note.length === 0) return "note_gone";
  await hooks?.afterResultNotesLocked?.(file.uploadId);
  const state = await lockNoteSearchStateInTx(tx, file.noteId);
  await hooks?.afterResultStateLocked?.(file.uploadId);

  const [row] = await tx
    .select({ status: ae.status, extractorVersion: ae.extractorVersion, attempts: ae.attempts, claimMatches: claimMatchesSql(ae.claimedAt, input.claim) })
    .from(ae)
    .where(eq(ae.uploadId, file.uploadId))
    .for("update");
  // The row only disappears through the cascade from its upload, which goes with the note.
  if (!row) return "note_gone";
  if (!row.claimMatches) return "stale_claim";
  const outcome = await settle(tx, uploadTarget(file.uploadId), input, row);
  if (outcome === "replaced") await dropReplacedAttachmentRows(tx, file, state);
  return outcome;
}

// One UPDATE of the row per path: updating it again in this transaction re-checks the FK to space_items, takes KEY SHARE there and deadlocks with a file delete waiting on this row.
async function writeItemResultInTx(tx: Tx, input: ResultInput, itemId: string, hooks?: ExtractionTxHooks): Promise<WriteOutcome> {
  const [row] = await tx
    .select({ status: sie.status, extractorVersion: sie.extractorVersion, attempts: sie.attempts, claimMatches: claimMatchesSql(sie.claimedAt, input.claim) })
    .from(sie)
    .where(eq(sie.itemId, itemId))
    .for("update");
  // The file was deleted and the cascade took its row.
  if (!row) return "item_gone";
  await hooks?.afterResultItemRowLocked?.(itemId);
  if (!row.claimMatches) return "stale_claim";
  return settle(tx, itemTarget(itemId), input, row);
}

// Each path updates the row exactly once; library files depend on it (writeItemResultInTx).
async function settle(tx: Tx, target: ExtractionTarget, input: ResultInput, row: LockedRow): Promise<WriteOutcome> {
  switch (input.kind) {
    case "release":
      await target.updateRow(tx, { claimedAt: null });
      return "released";
    case "attempt_failed":
      if (row.attempts + 1 >= MAX_ATTEMPTS) return settleFailure(tx, target, row, "failed", "sidecar_error", input.version);
      await target.updateRow(tx, { attempts: row.attempts + 1, claimedAt: null, updatedAt: sql`now()` });
      return "attempt_counted";
    case "final_failure":
      return settleFailure(tx, target, row, input.status, input.errorCode, input.version);
    case "success":
      return settleSuccess(tx, target, row, input.body);
  }
}

/** The sync writes the new segments' rows; an upload the document doesn't link has no rows and gets none. */
async function dropReplacedAttachmentRows(tx: Tx, file: { uploadId: string; noteId: string }, state: LockedSearchState): Promise<void> {
  if (!state.uploadIds.includes(file.uploadId)) return;
  await tx
    .delete(noteSearchSections)
    .where(and(eq(noteSearchSections.noteId, file.noteId), eq(noteSearchSections.sourceKind, ATTACHMENT_SOURCE), eq(noteSearchSections.sourceId, file.uploadId)));
  await tx.update(noteSearchState).set({ attachmentsDirty: true }).where(eq(noteSearchState.noteId, file.noteId));
}

const hasResult = (row: LockedRow) => row.status === "done" || row.status === "partial";

async function settleFailure(
  tx: Tx, target: ExtractionTarget, row: LockedRow, status: "failed" | "unsupported", errorCode: string, version: VersionInput,
): Promise<WriteOutcome> {
  const kept = hasResult(row);
  await target.updateRow(tx, {
    ...(kept ? {} : { status }),
    errorCode, extractorVersion: version.extractorVersion, flavor: version.flavor, toolRelease: version.toolRelease, ...settled,
  });
  return kept ? "failed_kept" : "failed";
}

const segmentKey = (kind: string, number: number) => `${kind}:${number}`;

/** The `at` segment is cut part-way (or not returned at all), so it can't count as having its text. */
async function worseThanStored(tx: Tx, target: ExtractionTarget, body: ExtractSuccess): Promise<boolean> {
  const at = body.truncated ? segmentKey(body.truncated.at.kind, body.truncated.at.number) : null;
  const fresh = new Set(body.segments.filter(s => s.source !== "none").map(s => segmentKey(s.kind, s.number)).filter(k => k !== at));
  const old = await target.textSegmentKeys(tx);
  return old.some(s => !fresh.has(segmentKey(s.kind, s.number)));
}

async function settleSuccess(tx: Tx, target: ExtractionTarget, row: LockedRow, body: ExtractSuccess): Promise<WriteOutcome> {
  if (hasResult(row) && row.extractorVersion === body.tool.extractor_version && (await worseThanStored(tx, target, body))) {
    await target.updateRow(tx, settled);
    return "kept";
  }
  const rows = body.segments.map((s, ord) => ({
    ord, kind: s.kind, number: s.number, label: sanitizeForIndex(s.label), format: s.format, source: s.source, text: sanitizeForIndex(s.text),
  }));
  await target.replaceSegments(tx, rows);
  await target.updateRow(tx, {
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
  });
  return "replaced";
}
