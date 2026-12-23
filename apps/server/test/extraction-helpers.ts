import type { Pool } from "pg";
import type { Db } from "../src/db/index.js";
import { attachmentExtractions, attachmentSegments, uploads } from "../src/db/schema.js";
import type { ExtractSegment, ExtractSuccess, Flavor } from "../src/extraction/contract.js";
import type { CandidateParams } from "../src/extraction/candidates.js";
import { claimNextInTx, type Claim } from "../src/extraction/tx/claim.js";
import { writeExtractionResultInTx, type ExtractionTxHooks, type ResultInput, type WriteOutcome } from "../src/extraction/tx/write-result.js";

export const PDF = "application/pdf";
export const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

export function candidateParams(over: Partial<CandidateParams> = {}): CandidateParams {
  return { formats: [PDF, DOCX, "text/plain", "text/csv", "text/markdown"], extractorVersion: 1, abandonAfterMs: 180_000, ...over };
}

export async function insertUpload(
  db: Db,
  noteId: string,
  uploaderId: string,
  opts: { mime?: string; size?: number; ageSeconds?: number } = {},
): Promise<string> {
  const [u] = await db
    .insert(uploads)
    .values({
      noteId, uploaderId, mime: opts.mime ?? PDF, size: opts.size ?? 1234,
      ...(opts.ageSeconds !== undefined ? { createdAt: new Date(Date.now() - opts.ageSeconds * 1000) } : {}),
    })
    .returning({ id: uploads.id });
  return u!.id;
}

export interface SeedSegment { kind?: ExtractSegment["kind"]; number: number; source: ExtractSegment["source"]; text?: string; label?: string }

const seedText = (s: SeedSegment) => s.text ?? (s.source === "none" ? "" : `page ${s.number}`);

/** A settled row as an earlier extraction would have left it. */
export async function seedExtraction(
  db: Db,
  uploadId: string,
  row: {
    status: "done" | "partial" | "failed" | "unsupported" | "pending";
    extractorVersion?: number | null;
    flavor?: Flavor | null;
    toolRelease?: string | null;
    errorCode?: string | null;
    pageCount?: number | null;
    pagesWithoutText?: number;
    truncatedReason?: "max_pages" | "max_chars" | "max_segments" | "time" | null;
    attempts?: number;
    reextract?: boolean;
    segments?: readonly SeedSegment[];
  },
): Promise<void> {
  const segs = row.segments ?? [];
  await db.insert(attachmentExtractions).values({
    uploadId,
    status: row.status,
    extractorVersion: row.extractorVersion === undefined ? (row.status === "pending" ? null : 1) : row.extractorVersion,
    flavor: row.flavor === undefined ? (row.status === "pending" ? null : "standard") : row.flavor,
    toolRelease: row.toolRelease === undefined ? (row.status === "pending" ? null : "0.22.0") : row.toolRelease,
    errorCode: row.errorCode ?? null,
    chars: segs.reduce((n, s) => n + seedText(s).length, 0),
    pageCount: row.pageCount ?? null,
    pagesWithoutText: row.pagesWithoutText ?? 0,
    truncatedReason: row.truncatedReason ?? null,
    attempts: row.attempts ?? 0,
    reextractRequestedAt: row.reextract ? new Date(Date.now() - 60_000) : null,
    extractedAt: row.status === "done" || row.status === "partial" ? new Date(Date.now() - 3_600_000) : null,
    updatedAt: new Date(Date.now() - 3_600_000),
  });
  for (let i = 0; i < segs.length; i += 500) {
    await db.insert(attachmentSegments).values(segs.slice(i, i + 500).map((s, j) => ({
      uploadId, ord: i + j, kind: s.kind ?? "page", number: s.number, label: s.label ?? "", format: "text", source: s.source, text: seedText(s),
    })));
  }
}

export function seg(number: number, source: ExtractSegment["source"], text = source === "none" ? "" : `page ${number}`, kind: ExtractSegment["kind"] = "page"): ExtractSegment {
  return { kind, number, label: "", format: "text", source, text };
}

export function successBody(
  segments: ExtractSegment[],
  over: Partial<Omit<ExtractSuccess, "tool">> & { extractorVersion?: number; flavor?: Flavor; release?: string } = {},
): ExtractSuccess {
  const { extractorVersion, flavor, release, ...rest } = over;
  return {
    schema_version: 1,
    tool: { name: "knotebook-extractor", release: release ?? "0.22.0", extractor_version: extractorVersion ?? 1, flavor: flavor ?? "standard" },
    status: "done",
    page_count: segments.filter(s => s.kind === "page").length || null,
    segments,
    pages_without_text: segments.filter(s => s.kind === "page" && s.source !== "text_layer").map(s => s.number),
    truncated: null,
    warnings: [],
    ...rest,
  };
}

export function claimNext(db: Db, p: CandidateParams = candidateParams(), hooks?: ExtractionTxHooks): Promise<Claim | null> {
  return db.transaction(tx => claimNextInTx(tx, p, hooks));
}

export function writeResult(db: Db, input: ResultInput, hooks?: ExtractionTxHooks): Promise<WriteOutcome> {
  return db.transaction(tx => writeExtractionResultInTx(tx, input, hooks));
}

/** Timestamps as ISO text so microseconds survive and comparisons don't depend on the JS clock. */
export async function extractionRow(pool: Pool, uploadId: string): Promise<Record<string, unknown> | undefined> {
  const { rows } = await pool.query(
    `select status, extractor_version, tool_release, flavor, error_code, chars, page_count, pages_without_text, truncated_reason, attempts,
            to_json(claimed_at)#>>'{}' as claimed_at, to_json(reextract_requested_at)#>>'{}' as reextract_requested_at,
            to_json(extracted_at)#>>'{}' as extracted_at, to_json(updated_at)#>>'{}' as updated_at
       from attachment_extractions where upload_id = $1`,
    [uploadId],
  );
  return rows[0];
}

export async function segmentsOf(pool: Pool, uploadId: string): Promise<Array<{ ord: number; kind: string; number: number; label: string; format: string; source: string; text: string }>> {
  const { rows } = await pool.query(
    `select ord, kind, number, label, format, source, text from attachment_segments where upload_id = $1 order by ord`,
    [uploadId],
  );
  return rows;
}

export async function dbNow(pool: Pool): Promise<string> {
  return (await pool.query(`select to_json(clock_timestamp())#>>'{}' as t`)).rows[0].t as string;
}

/** `a > b` for two ISO timestamps, compared in the database at full precision. */
export async function isLater(pool: Pool, a: unknown, b: unknown): Promise<boolean> {
  return (await pool.query(`select $1::timestamptz > $2::timestamptz as later`, [a, b])).rows[0].later as boolean;
}

/** Rows and segments of uploads a write must not touch. */
export async function snapshot(pool: Pool, uploadIds: readonly string[]): Promise<string> {
  const rows = await Promise.all(uploadIds.map(async id => ({ id, row: await extractionRow(pool, id), segments: await segmentsOf(pool, id) })));
  return JSON.stringify(rows);
}
