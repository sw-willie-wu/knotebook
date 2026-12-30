import { and, asc, eq, gt, sql } from "drizzle-orm";
import { uploadServedName } from "@knotebook/shared";
import { attachmentExtractions, attachmentSegments, spaceItemExtractions, spaceItemSegments, uploads } from "../db/schema.js";
import type { DbOrTx } from "../db/tx.js";
import { canReadReferencedSpaceItem, canReadSpaceItem, loadSpaceItem } from "../references/access.js";
import { UUID_RE, resolveRole } from "../notes/service.js";
import { mimeInScope } from "./candidates.js";

export interface ReadPartOpts { sectionId?: string }
export type PartKind = "page" | "slide" | "sheet" | "section";
export interface ExtractedPart { ord: number; kind: PartKind; number: number; label: string; format: "text" | "markdown"; source: string; text: string }
export type ReadPartResult =
  | { kind: "not_found" }
  | { kind: "not_extracted"; status: "pending" | "failed" | "unsupported"; errorCode: string | null }
  | { kind: "section_not_found"; requested: boolean }
  | {
      kind: "ok";
      file: { id: string; name: string; mime: string };
      status: "done" | "partial";
      truncatedReason: string | null;
      parts: number;
      part: ExtractedPart;
      nextSectionId: string | null;
    };

export const SECTION_ID_RE = /^(p|s|sh|sec)([1-9][0-9]{0,5})$/;
const KIND_BY_PREFIX = { p: "page", s: "slide", sh: "sheet", sec: "section" } as const;
// Search matches carry the same ids (the section id expression in notes/search-sql.ts), and agents pass them back as `section_id`.
const PREFIX_BY_KIND = { page: "p", slide: "s", sheet: "sh", section: "sec" } as const;
export const partId = (kind: string, number: number) => `${PREFIX_BY_KIND[kind as PartKind]}${number}`;
export function partOfId(id: string): { kind: PartKind; number: number } | null {
  const m = SECTION_ID_RE.exec(id);
  return m === null ? null : { kind: KIND_BY_PREFIX[m[1] as keyof typeof KIND_BY_PREFIX], number: Number(m[2]) };
}

const NOT_FOUND = { kind: "not_found" } as const;

const TABLES = {
  upload: { rows: attachmentExtractions, rowKey: attachmentExtractions.uploadId, segs: attachmentSegments, segKey: attachmentSegments.uploadId },
  item: { rows: spaceItemExtractions, rowKey: spaceItemExtractions.itemId, segs: spaceItemSegments, segKey: spaceItemSegments.itemId },
} as const;

/** Callers have already decided the file may be read; this module exports no way to reach it without that check. */
async function readPart(
  db: DbOrTx,
  source: keyof typeof TABLES,
  file: { id: string; mime: string; fileName: string | null },
  opts: ReadPartOpts,
  formats: readonly string[],
): Promise<ReadPartResult> {
  const t = TABLES[source];
  const [extraction] = await db
    .select({ status: t.rows.status, errorCode: t.rows.errorCode, truncatedReason: t.rows.truncatedReason })
    .from(t.rows)
    .where(eq(t.rowKey, file.id));
  if (!extraction) {
    if (!mimeInScope(file.mime, formats)) return NOT_FOUND;
    return { kind: "not_extracted", status: "pending", errorCode: null };
  }
  if (extraction.status === "pending" || extraction.status === "unsupported") return { kind: "not_extracted", status: extraction.status, errorCode: null };
  if (extraction.status === "failed") return { kind: "not_extracted", status: "failed", errorCode: extraction.errorCode };
  const status = extraction.status as "done" | "partial";

  const wanted = opts.sectionId === undefined ? null : SECTION_ID_RE.exec(opts.sectionId);
  if (opts.sectionId !== undefined && wanted === null) return { kind: "section_not_found", requested: true };
  const partWhere = wanted
    ? and(eq(t.segKey, file.id), eq(t.segs.kind, KIND_BY_PREFIX[wanted[1] as keyof typeof KIND_BY_PREFIX]), eq(t.segs.number, Number(wanted[2])))
    : eq(t.segKey, file.id);
  const [part] = await db
    .select({ ord: t.segs.ord, kind: t.segs.kind, number: t.segs.number, label: t.segs.label, format: t.segs.format, source: t.segs.source, text: t.segs.text })
    .from(t.segs)
    .where(partWhere)
    .orderBy(asc(t.segs.ord))
    .limit(1);
  if (!part) return { kind: "section_not_found", requested: opts.sectionId !== undefined };

  const [counted] = await db.select({ n: sql<number>`count(*)::int` }).from(t.segs).where(eq(t.segKey, file.id));
  const [next] = await db
    .select({ kind: t.segs.kind, number: t.segs.number })
    .from(t.segs)
    .where(and(eq(t.segKey, file.id), gt(t.segs.ord, part.ord)))
    .orderBy(asc(t.segs.ord))
    .limit(1);
  return {
    kind: "ok",
    file: { id: file.id, name: uploadServedName(file.fileName, file.mime, file.id), mime: file.mime },
    status,
    truncatedReason: extraction.truncatedReason,
    parts: counted?.n ?? 0,
    part: { ...part, kind: part.kind as PartKind, format: part.format as "text" | "markdown" },
    nextSectionId: next === undefined ? null : partId(next.kind, next.number),
  };
}

/** `noteId` and `uploadId` lower-cased by the caller. */
export async function readUploadPart(
  db: DbOrTx,
  who: { userId: string; noteId: string; uploadId: string },
  opts: ReadPartOpts,
  formats: readonly string[],
): Promise<ReadPartResult> {
  if ((await resolveRole(db, who.userId, who.noteId)) === "none") return NOT_FOUND;
  if (!UUID_RE.test(who.uploadId)) return NOT_FOUND;
  const [upload] = await db
    .select({ id: uploads.id, noteId: uploads.noteId, mime: uploads.mime, fileName: uploads.fileName })
    .from(uploads)
    .where(eq(uploads.id, who.uploadId));
  if (!upload) return NOT_FOUND;
  // An upload of another note also needs read access to that note, and is judged before anything about its extraction.
  if (upload.noteId !== who.noteId && (await resolveRole(db, who.userId, upload.noteId)) === "none") return NOT_FOUND;
  return readPart(db, "upload", upload, opts, formats);
}

/**
 * `via: { noteId }` is the rule for opening the file through that note: the note references the item and is readable, and the item is in
 * the note's space unless the caller is a member of the item's library. `"member"` is library members only, with no note.
 */
export async function readSpaceItemPart(
  db: DbOrTx,
  who: { userId: string; itemId: string; via: { noteId: string } | "member" },
  opts: ReadPartOpts,
  formats: readonly string[],
): Promise<ReadPartResult> {
  const access = who.via === "member"
    ? await canReadSpaceItem(db, who.userId, who.itemId, null)
    : await canReadReferencedSpaceItem(db, who.userId, who.itemId, who.via.noteId);
  if (access !== "ok") return NOT_FOUND;
  const item = await loadSpaceItem(db, who.itemId);
  if (item?.kind !== "file" || item.mime === null) return NOT_FOUND;
  return readPart(db, "item", { id: item.id, mime: item.mime, fileName: item.fileName }, opts, formats);
}
