import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { FileTextStateDto, NoteFileTextStatesDto, NoteReferenceDto, SpaceItemDto } from "@knotebook/shared";
import type { Db } from "../db/index.js";
import {
  attachmentExtractions,
  attachmentSegments,
  spaceItemExtractions,
  spaceItems,
  spaceItemSegments,
  uploads,
  type ExtractionRowStatus,
} from "../db/schema.js";
import type { SiteLimits } from "../site-limits/store.js";
import { mimeInScope } from "./candidates.js";
import { effectiveMaxBytes } from "./effective-limit.js";
import type { ExtractionService } from "./sweep.js";

export interface FileTextRow {
  mime: string;
  size: number;
  /** null: the file has no extraction row. */
  extraction: {
    status: ExtractionRowStatus;
    extractorVersion: number | null;
    reextractRequested: boolean;
    errorCode: string | null;
    truncatedReason: string | null;
    chars: number;
    pageCount: number | null;
    /** The two segment counts are read for `partial` rows only, and are 0 otherwise. */
    segments: number;
    emptySegments: number;
  } | null;
}

/** `formats` and `extractorVersion` are null until the extractor has answered once since the server started. */
export interface FileTextContext { formats: readonly string[] | null; extractorVersion: number | null; maxBytes: number }

const FAILURE_REASONS = {
  encrypted: "encrypted",
  timeout: "timeout",
  limits_exceeded: "too_complex",
  worker_killed: "too_complex",
  unreadable: "unreadable",
  file_missing: "unreadable",
} as const;

function failedState(size: number, errorCode: string | null, maxBytes: number): FileTextStateDto {
  // Files aren't tried again when the limit changes, so naming today's limit is only true while the file is over it.
  if (errorCode === "too_large") return size > maxBytes ? { state: "failed", reason: "too_large", limitBytes: maxBytes } : { state: "failed", reason: "too_large_before" };
  const known = errorCode !== null && Object.hasOwn(FAILURE_REASONS, errorCode);
  return { state: "failed", reason: known ? FAILURE_REASONS[errorCode as keyof typeof FAILURE_REASONS] : "other" };
}

function partialReason(truncatedReason: string | null, pageCount: number | null): "pages" | "length" | "time" {
  if (truncatedReason === "time") return "time";
  if (truncatedReason === "max_pages" || (truncatedReason === "max_segments" && pageCount !== null)) return "pages";
  return "length";
}

/** undefined: nothing to say about this file. */
export function textStateOf({ mime, size, extraction: row }: FileTextRow, ctx: FileTextContext): FileTextStateDto | undefined {
  if (row?.status === "unsupported") return undefined;
  const inScope = ctx.formats !== null && mimeInScope(mime, ctx.formats);
  // The queue's own rule for a file in scope (`candidateConditionSql`).
  if (inScope && (row === null || row.status === "pending" || row.reextractRequested || row.extractorVersion !== ctx.extractorVersion)) return { state: "pending" };
  if (row === null) return undefined;
  if (row.status === "pending") return ctx.formats === null ? { state: "pending" } : undefined;
  // Only here: a failed retry of a file that kept its text also leaves an error code on the row.
  if (row.status === "failed") return failedState(size, row.errorCode, ctx.maxBytes);
  const counts = { readPages: row.segments, pageCount: row.pageCount, unrecognizedPages: row.emptySegments };
  // The extractor gives no reason when its worker was stopped (`worker_stopped` is only a warning); the missing pages are the one trace.
  if (row.status === "partial" && row.truncatedReason === null && row.pageCount !== null && row.segments < row.pageCount) return { state: "partial", reason: "stopped", ...counts };
  if (row.status === "partial" && row.truncatedReason === null && row.emptySegments > 0) return { state: "partial", reason: "unrecognized", ...counts };
  if (row.chars === 0) return { state: "failed", reason: "no_text" };
  if (row.status === "done") return { state: "done" };
  return { state: "partial", reason: partialReason(row.truncatedReason, row.pageCount), ...counts };
}

/**
 * Over `space_items`: the files `textStateOf` calls partial or failed. A file queued again still counts, so that it doesn't leave the list before it
 * has been read in full. Keep it in step with `textStateOf`.
 */
export function itemTextUnreadSql(): SQL {
  const e = spaceItemExtractions;
  return sql`exists (select 1 from ${e} where ${e.itemId} = ${spaceItems.id} and (${e.status} in ('failed', 'partial') or (${e.status} = 'done' and ${e.chars} = 0)))`;
}

const TABLES = {
  upload: { files: uploads, fileKey: uploads.id, rows: attachmentExtractions, rowKey: attachmentExtractions.uploadId, segs: attachmentSegments, segKey: attachmentSegments.uploadId },
  item: { files: spaceItems, fileKey: spaceItems.id, rows: spaceItemExtractions, rowKey: spaceItemExtractions.itemId, segs: spaceItemSegments, segKey: spaceItemSegments.itemId },
} as const;

export interface FileTextStates {
  /** null: no extractor is set up. */
  context(): FileTextContext | null;
  /** For library files the caller may already see: no access check here. */
  forItems(itemIds: readonly string[]): Promise<ReadonlyMap<string, FileTextStateDto>>;
  /**
   * The caller has checked that `noteId` may be read; ids are lower-cased. An id that isn't an upload of that note is left out without a
   * sign: a file removed from a note's text keeps its upload, and its unguessable id is all that keeps readers of the note from it.
   */
  forNote(noteId: string, uploadIds: readonly string[]): Promise<NoteFileTextStatesDto["files"]>;
}

export function createFileTextStates(deps: { db: Db; siteLimits: SiteLimits; extraction: Pick<ExtractionService, "configured" | "status"> }): FileTextStates {
  function context(): FileTextContext | null {
    if (!deps.extraction.configured) return null;
    const health = deps.extraction.status();
    return {
      formats: health.capabilities?.formats ?? null,
      extractorVersion: health.tool?.extractor_version ?? null,
      maxBytes: effectiveMaxBytes(deps.siteLimits, health),
    };
  }

  async function read(source: keyof typeof TABLES, ids: readonly string[], noteId?: string): Promise<Map<string, FileTextStateDto>> {
    const states = new Map<string, FileTextStateDto>();
    const ctx = context();
    if (ctx === null || ids.length === 0) return states;
    const t = TABLES[source];
    const countSegments = (where = sql``) =>
      sql<number>`case when ${t.rows.status} = 'partial' then (select count(*)::int from ${t.segs} where ${t.segKey} = ${t.fileKey}${where}) else 0 end`;
    const rows = await deps.db
      .select({
        id: t.fileKey, mime: t.files.mime, size: t.files.size,
        status: t.rows.status, extractorVersion: t.rows.extractorVersion, reextractRequested: sql<boolean>`${t.rows.reextractRequestedAt} is not null`,
        errorCode: t.rows.errorCode, truncatedReason: t.rows.truncatedReason, chars: t.rows.chars, pageCount: t.rows.pageCount,
        segments: countSegments(), emptySegments: countSegments(sql` and ${t.segs.source} = 'none'`),
      })
      .from(t.files)
      .leftJoin(t.rows, eq(t.rowKey, t.fileKey))
      .where(and(inArray(t.fileKey, [...ids]), noteId === undefined ? undefined : eq(uploads.noteId, noteId)));
    for (const { id, mime, size, status, chars, ...rest } of rows) {
      // A link in the library has neither.
      if (mime === null || size === null) continue;
      const state = textStateOf({ mime, size, extraction: status === null ? null : { ...rest, status, chars: chars ?? 0 } }, ctx);
      if (state !== undefined) states.set(id, state);
    }
    return states;
  }

  return {
    context,
    forItems: ids => read("item", ids),
    forNote: async (noteId, uploadIds) => Array.from(await read("upload", uploadIds, noteId), ([uploadId, textState]) => ({ uploadId, textState })),
  };
}

function itemIdOf(entry: NoteReferenceDto | SpaceItemDto): string | null {
  if (entry.kind !== "file") return null;
  if (!("accessible" in entry)) return entry.id;
  return entry.accessible ? entry.itemId : null;
}

export async function withTextStates<T extends NoteReferenceDto | SpaceItemDto>(states: Pick<FileTextStates, "forItems">, entries: readonly T[]): Promise<T[]> {
  const byId = await states.forItems(entries.flatMap(e => itemIdOf(e) ?? []));
  return entries.map(entry => {
    const textState = byId.get(itemIdOf(entry) ?? "");
    return textState === undefined ? entry : { ...entry, textState };
  });
}
