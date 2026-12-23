import { sql, type SQL } from "drizzle-orm";
import { attachmentExtractions as ae, notes, uploads } from "../db/schema.js";

export interface CandidateParams { formats: readonly string[]; extractorVersion: number; abandonAfterMs: number }

const mimeEssence = sql`lower(btrim(split_part(${uploads.mime}, ';', 1)))`;

/**
 * Over `uploads`, `notes` and `attachment_extractions` joined under their own names; with the row left-joined, a missing row reads as all NULLs.
 * Claiming re-evaluates this same predicate on the row it has locked, so a pick made without locks is re-checked by the same rules.
 */
export function candidateConditionSql(p: CandidateParams): SQL {
  const formats = [...new Set(p.formats.map(f => f.toLowerCase()))];
  return sql`${notes.deletedAt} is null
    and ${mimeEssence} = any(${sql.param(formats)}::text[])
    and (${mimeEssence} not like 'text/%' or lower(btrim(split_part(${uploads.mime}, ';', 2))) = 'charset=utf-8')
    and (${ae.claimedAt} is null or ${ae.claimedAt} < now() - ${p.abandonAfterMs}::float8 * interval '1 millisecond')
    and (${ae.uploadId} is null or ${ae.status} = 'pending' or ${ae.extractorVersion} <> ${p.extractorVersion}::int or ${ae.reextractRequestedAt} is not null)`;
}

export function candidateUploadsSql(p: CandidateParams): SQL {
  return sql`select ${uploads.id} as upload_id, ${uploads.noteId} as note_id, ${uploads.mime} as mime, ${uploads.size} as size, ${uploads.createdAt} as created_at
    from ${uploads}
    join ${notes} on ${notes.id} = ${uploads.noteId}
    left join ${ae} on ${ae.uploadId} = ${uploads.id}
    where ${candidateConditionSql(p)}`;
}
