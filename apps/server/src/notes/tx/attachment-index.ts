/**
 * Lock order: notes KEY SHARE → note_search_state row FOR UPDATE → this note's note_search_sections rows; the note index write and the extraction
 * result write take the same prefix, so the three queue on the state row. `upload_ids` and dirty come from the locked row, never from the caller's
 * candidate scan: either writer may have changed them while this waited.
 * Extraction rows and segments are read without locks, because no writer can change them under this transaction:
 * - every result write holds the note's state row before it changes an upload's status or segments, so it waits for this one;
 * - deletes need notes FOR UPDATE, which this transaction's KEY SHARE excludes (without the KEY SHARE the sync would deadlock with note delete);
 * - the claim only adds `pending` rows, which the status filter drops.
 * Locking them would only make the claim and re-recognise skip them.
 */
import { and, asc, eq, gt, ne, sql } from "drizzle-orm";
import type { Tx } from "../../db/tx.js";
import { attachmentExtractions as ae, attachmentSegments, noteSearchSections, noteSearchState, notes, uploads } from "../../db/schema.js";
import { truncateCodeUnits } from "../../mcp/limits.js";
import { ATTACHMENT_SOURCE } from "../search-source.js";
import { SEARCH_HEADING_MAX } from "../search-text.js";

export const SEARCH_INDEX_ATTACHMENTS_NOTE_MAX = 4_194_304;
export const SEARCH_INDEX_ATTACHMENT_ROWS_MAX = 10_000;

const BATCH = 500;
const SECTION_PREFIX: Record<string, string> = { page: "p", slide: "s", sheet: "sh", section: "sec" };

export interface AttachmentIndexHooks {
  afterSyncStateLocked?(noteId: string): Promise<void>;
  afterSyncReadForTest?(noteId: string): Promise<void>;
  afterSyncWriteForTest?(noteId: string): Promise<void>;
}

export interface AttachmentIndexTxResult {
  outcome: "synced" | "clean" | "gone";
  rows: number;
}

export async function syncNoteAttachmentIndexInTx(tx: Tx, noteId: string, hooks?: AttachmentIndexHooks): Promise<AttachmentIndexTxResult> {
  const [note] = await tx.select({ id: notes.id }).from(notes).where(eq(notes.id, noteId)).for("key share");
  if (!note) return { outcome: "gone", rows: 0 };
  const [state] = await tx
    .select({ uploadIds: noteSearchState.uploadIds, attachmentsDirty: noteSearchState.attachmentsDirty })
    .from(noteSearchState)
    .where(eq(noteSearchState.noteId, noteId))
    .for("update");
  await hooks?.afterSyncStateLocked?.(noteId);
  if (!state?.attachmentsDirty) return { outcome: "clean", rows: 0 };

  const files = await tx
    .select({ id: uploads.id })
    .from(uploads)
    .innerJoin(ae, eq(ae.uploadId, uploads.id))
    .where(and(eq(uploads.noteId, noteId), sql`${uploads.id} = any(${sql.param(state.uploadIds)}::uuid[])`, sql`${ae.status} in ('done', 'partial')`))
    .orderBy(asc(uploads.createdAt), asc(uploads.id));
  await hooks?.afterSyncReadForTest?.(noteId);

  await tx.delete(noteSearchSections).where(and(eq(noteSearchSections.noteId, noteId), eq(noteSearchSections.sourceKind, ATTACHMENT_SOURCE)));
  let units = 0;
  let rows = 0;
  let capped = false;
  uploadLoop: for (const { id: uploadId } of files) {
    let after = -1;
    for (;;) {
      const page = await tx
        .select({ ord: attachmentSegments.ord, kind: attachmentSegments.kind, number: attachmentSegments.number, label: attachmentSegments.label, text: attachmentSegments.text })
        .from(attachmentSegments)
        .where(and(eq(attachmentSegments.uploadId, uploadId), gt(attachmentSegments.ord, after), ne(attachmentSegments.source, "none"), ne(attachmentSegments.text, "")))
        .orderBy(asc(attachmentSegments.ord))
        .limit(BATCH);
      if (page.length === 0) break;
      after = page[page.length - 1]!.ord;
      const values: Array<typeof noteSearchSections.$inferInsert> = [];
      for (const s of page) {
        if (rows + values.length >= SEARCH_INDEX_ATTACHMENT_ROWS_MAX || units >= SEARCH_INDEX_ATTACHMENTS_NOTE_MAX) {
          capped = true;
          break;
        }
        const body = truncateCodeUnits(s.text, SEARCH_INDEX_ATTACHMENTS_NOTE_MAX - units);
        if (body.text !== "") {
          values.push({
            noteId, sourceKind: ATTACHMENT_SOURCE, sourceId: uploadId, sectionId: `${SECTION_PREFIX[s.kind]}${s.number}`, ord: s.ord,
            heading: truncateCodeUnits(s.label, SEARCH_HEADING_MAX).text, body: body.text,
          });
          units += body.text.length;
        }
        if (body.truncated) {
          capped = true;
          break;
        }
      }
      if (values.length > 0) await tx.insert(noteSearchSections).values(values);
      rows += values.length;
      if (capped) break uploadLoop;
    }
  }
  await tx.update(noteSearchState).set({ attachmentUnits: units, attachmentCapped: capped, attachmentsDirty: false }).where(eq(noteSearchState.noteId, noteId));
  await hooks?.afterSyncWriteForTest?.(noteId);
  return { outcome: "synced", rows };
}
