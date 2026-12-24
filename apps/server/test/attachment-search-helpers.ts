import { and, asc, eq } from "drizzle-orm";
import type { Db } from "../src/db/index.js";
import { noteSearchSections } from "../src/db/schema.js";
import { ATTACHMENT_SOURCE } from "../src/notes/search-source.js";
import type { Blk } from "./search-doc.js";

export { insertUpload, seedExtraction, type SeedSegment } from "./extraction-helpers.js";

export const uploadUrl = (uploadId: string): string => `/api/uploads/${uploadId}`;

/** A file block whose `url` points at the upload, as the editor stores it. */
export const uploadBlock = (id: string, uploadId: string): Blk => ({ id, type: "file", attrs: { url: uploadUrl(uploadId) } });

export interface AttachmentIndexRow {
  sectionId: string;
  ord: number;
  heading?: string;
  body: string;
}

/** Writes attachment rows directly, standing in for a sync that has already run. */
export async function insertAttachmentIndexRows(db: Db, noteId: string, uploadId: string, rows: readonly AttachmentIndexRow[]): Promise<void> {
  if (rows.length === 0) return;
  await db.insert(noteSearchSections).values(rows.map(r => ({
    noteId, sourceKind: ATTACHMENT_SOURCE, sourceId: uploadId, sectionId: r.sectionId, ord: r.ord, heading: r.heading ?? "", body: r.body,
  })));
}

export async function attachmentIndexRows(db: Db, noteId: string): Promise<Array<{ sourceId: string | null; sectionId: string; ord: number; heading: string; body: string }>> {
  return db
    .select({ sourceId: noteSearchSections.sourceId, sectionId: noteSearchSections.sectionId, ord: noteSearchSections.ord, heading: noteSearchSections.heading, body: noteSearchSections.body })
    .from(noteSearchSections)
    .where(and(eq(noteSearchSections.noteId, noteId), eq(noteSearchSections.sourceKind, ATTACHMENT_SOURCE)))
    .orderBy(asc(noteSearchSections.sourceId), asc(noteSearchSections.ord));
}
