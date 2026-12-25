import { sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { attachmentExtractions as ae, notes, spaceItemExtractions as sie, spaceItems, uploads } from "../db/schema.js";

export interface CandidateParams { formats: readonly string[]; extractorVersion: number; abandonAfterMs: number }

export function mimeInFormatsSql(mime: AnyPgColumn, formats: readonly string[]): SQL {
  const essences = [...new Set(formats.map(f => f.toLowerCase()))];
  const essence = sql`lower(btrim(split_part(${mime}, ';', 1)))`;
  return sql`(${essence} = any(${sql.param(essences)}::text[])
    and (${essence} not like 'text/%' or lower(btrim(split_part(${mime}, ';', 2))) = 'charset=utf-8'))`;
}

/** Over `uploads` joined to `notes`: an attachment the extractor would take, whatever its row says. */
export function inScopeSql(formats: readonly string[]): SQL {
  return sql`${notes.deletedAt} is null
    and ${mimeInFormatsSql(uploads.mime, formats)}`;
}

/** Over `space_items`: a library file the extractor would take, whatever its row says. No note takes part, so files no note references count too. */
export function itemInScopeSql(formats: readonly string[]): SQL {
  return sql`(${spaceItems.kind} = 'file'
    and ${mimeInFormatsSql(spaceItems.mime, formats)})`;
}

/** No claim, or one old enough to belong to a process that died. */
export function unclaimedSql(abandonAfterMs: number, claimedAt: AnyPgColumn = ae.claimedAt): SQL {
  return sql`(${claimedAt} is null or ${claimedAt} < now() - ${abandonAfterMs}::float8 * interval '1 millisecond')`;
}

/**
 * Over `uploads`, `notes` and `attachment_extractions` joined under their own names; with the row left-joined, a missing row reads as all NULLs.
 * Claiming re-evaluates this same predicate on the row it has locked, so a pick made without locks is re-checked by the same rules.
 */
export function candidateConditionSql(p: CandidateParams): SQL {
  return sql`${inScopeSql(p.formats)}
    and ${unclaimedSql(p.abandonAfterMs)}
    and (${ae.uploadId} is null or ${ae.status} = 'pending' or ${ae.extractorVersion} <> ${p.extractorVersion}::int or ${ae.reextractRequestedAt} is not null)`;
}

/** The rules of `candidateConditionSql`, kept the same, over `space_items` and `space_item_extractions` joined under their own names. */
export function itemCandidateConditionSql(p: CandidateParams): SQL {
  return sql`${itemInScopeSql(p.formats)}
    and ${unclaimedSql(p.abandonAfterMs, sie.claimedAt)}
    and (${sie.itemId} is null or ${sie.status} = 'pending' or ${sie.extractorVersion} <> ${p.extractorVersion}::int or ${sie.reextractRequestedAt} is not null)`;
}

export function candidateUploadsSql(p: CandidateParams): SQL {
  return sql`select ${uploads.id} as upload_id, ${uploads.noteId} as note_id, ${uploads.mime} as mime, ${uploads.size} as size, ${uploads.createdAt} as created_at
    from ${uploads}
    join ${notes} on ${notes.id} = ${uploads.noteId}
    left join ${ae} on ${ae.uploadId} = ${uploads.id}
    where ${candidateConditionSql(p)}`;
}

export function candidateItemsSql(p: CandidateParams): SQL {
  return sql`select ${spaceItems.id} as item_id, ${spaceItems.mime} as mime, ${spaceItems.size} as size, ${spaceItems.createdAt} as created_at
    from ${spaceItems}
    left join ${sie} on ${sie.itemId} = ${spaceItems.id}
    where ${itemCandidateConditionSql(p)}`;
}

export function nextCandidateSql(p: CandidateParams): SQL {
  return sql`select c.source, c.id, c.note_id from (
      select 'upload' as source, u.upload_id as id, u.note_id, u.created_at from (${candidateUploadsSql(p)}) u
      union all
      select 'item', d.item_id, null::uuid, d.created_at from (${candidateItemsSql(p)}) d
    ) c
    order by c.created_at desc, c.id desc
    limit 1`;
}

const trimSpaces = (s: string): string => s.replace(/^ +| +$/g, "");

/** `mimeInFormatsSql`, evaluated in JavaScript; the two must stay the same rule (`mcp-read-attachment.test.ts` compares them). */
export function mimeInScope(mime: string, formats: readonly string[]): boolean {
  const parts = mime.split(";");
  const essence = trimSpaces(parts[0] ?? "").toLowerCase();
  if (!formats.some(f => f.toLowerCase() === essence)) return false;
  return !essence.startsWith("text/") || trimSpaces(parts[1] ?? "").toLowerCase() === "charset=utf-8";
}
