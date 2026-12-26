import type { Pool } from "pg";
import { onTestFinished } from "vitest";
import type { BuildAppOptions } from "../src/app.js";
import type { AppConfig } from "../src/config.js";
import type { Db } from "../src/db/index.js";
import { attachmentExtractions, attachmentSegments, spaceItemExtractions, spaceItemSegments, spaceItems, uploads } from "../src/db/schema.js";
import type { ExtractorClient } from "../src/extraction/client.js";
import type { ExtractorHealth, ExtractSegment, ExtractSuccess, Flavor } from "../src/extraction/contract.js";
import type { CandidateParams } from "../src/extraction/candidates.js";
import { seedTokenForUser } from "./editing-helpers.js";
import { cookieOf, seedNote, seedUser } from "./group-helpers.js";
import { buildTestApp, freshDb, testConfig } from "./helpers.js";
import { startFakeExtractor } from "./helpers/fake-extractor.js";
import { issueDirect } from "./transfer-helpers.js";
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

export async function insertLibraryFile(
  db: Db,
  space: { ownerId: string } | { groupId: string },
  opts: { mime?: string; size?: number; ageSeconds?: number; fileName?: string | null } = {},
): Promise<string> {
  const [i] = await db
    .insert(spaceItems)
    .values({
      ...space, kind: "file", mime: opts.mime ?? PDF, size: opts.size ?? 1234, fileName: opts.fileName === undefined ? "report.pdf" : opts.fileName,
      ...(opts.ageSeconds !== undefined ? { createdAt: new Date(Date.now() - opts.ageSeconds * 1000) } : {}),
    })
    .returning({ id: spaceItems.id });
  return i!.id;
}

export interface SeedSegment { kind?: ExtractSegment["kind"]; number: number; source: ExtractSegment["source"]; text?: string; label?: string }

const seedText = (s: SeedSegment) => s.text ?? (s.source === "none" ? "" : `page ${s.number}`);

export interface SeedRow {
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
}

function seededState(row: SeedRow) {
  const segs = row.segments ?? [];
  return {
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
  } as const;
}

function seededSegments(row: SeedRow) {
  return (row.segments ?? []).map((s, ord) => ({ ord, kind: s.kind ?? "page", number: s.number, label: s.label ?? "", format: "text" as const, source: s.source, text: seedText(s) }));
}

/** A settled row as an earlier extraction would have left it. */
export async function seedExtraction(db: Db, uploadId: string, row: SeedRow): Promise<void> {
  await db.insert(attachmentExtractions).values({ uploadId, ...seededState(row) });
  const segs = seededSegments(row);
  for (let i = 0; i < segs.length; i += 500) await db.insert(attachmentSegments).values(segs.slice(i, i + 500).map(s => ({ uploadId, ...s })));
}

export async function seedItemExtraction(db: Db, itemId: string, row: SeedRow): Promise<void> {
  await db.insert(spaceItemExtractions).values({ itemId, ...seededState(row) });
  const segs = seededSegments(row);
  for (let i = 0; i < segs.length; i += 500) await db.insert(spaceItemSegments).values(segs.slice(i, i + 500).map(s => ({ itemId, ...s })));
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

const UPLOAD_TABLES = { rows: "attachment_extractions", segments: "attachment_segments", key: "upload_id" } as const;
const ITEM_TABLES = { rows: "space_item_extractions", segments: "space_item_segments", key: "item_id" } as const;
type Tables = typeof UPLOAD_TABLES | typeof ITEM_TABLES;
type StoredSegment = { ord: number; kind: string; number: number; label: string; format: string; source: string; text: string };

/** Timestamps as ISO text so microseconds survive and comparisons don't depend on the JS clock. */
async function rowIn(pool: Pool, t: Tables, id: string): Promise<Record<string, unknown> | undefined> {
  const { rows } = await pool.query(
    `select status, extractor_version, tool_release, flavor, error_code, chars, page_count, pages_without_text, truncated_reason, attempts,
            to_json(claimed_at)#>>'{}' as claimed_at, to_json(reextract_requested_at)#>>'{}' as reextract_requested_at,
            to_json(extracted_at)#>>'{}' as extracted_at, to_json(updated_at)#>>'{}' as updated_at
       from ${t.rows} where ${t.key} = $1`,
    [id],
  );
  return rows[0];
}

async function segmentsIn(pool: Pool, t: Tables, id: string): Promise<StoredSegment[]> {
  const { rows } = await pool.query(`select ord, kind, number, label, format, source, text from ${t.segments} where ${t.key} = $1 order by ord`, [id]);
  return rows;
}

async function snapshotIn(pool: Pool, t: Tables, ids: readonly string[]): Promise<string> {
  const rows = await Promise.all(ids.map(async id => ({ id, row: await rowIn(pool, t, id), segments: await segmentsIn(pool, t, id) })));
  return JSON.stringify(rows);
}

export function extractionRow(pool: Pool, uploadId: string): Promise<Record<string, unknown> | undefined> {
  return rowIn(pool, UPLOAD_TABLES, uploadId);
}

export function itemExtractionRow(pool: Pool, itemId: string): Promise<Record<string, unknown> | undefined> {
  return rowIn(pool, ITEM_TABLES, itemId);
}

export function segmentsOf(pool: Pool, uploadId: string): Promise<StoredSegment[]> {
  return segmentsIn(pool, UPLOAD_TABLES, uploadId);
}

export function itemSegmentsOf(pool: Pool, itemId: string): Promise<StoredSegment[]> {
  return segmentsIn(pool, ITEM_TABLES, itemId);
}

export async function dbNow(pool: Pool): Promise<string> {
  return (await pool.query(`select to_json(clock_timestamp())#>>'{}' as t`)).rows[0].t as string;
}

/** `a > b` for two ISO timestamps, compared in the database at full precision. */
export async function isLater(pool: Pool, a: unknown, b: unknown): Promise<boolean> {
  return (await pool.query(`select $1::timestamptz > $2::timestamptz as later`, [a, b])).rows[0].later as boolean;
}

/** Rows and segments of uploads a write must not touch. */
export function snapshot(pool: Pool, uploadIds: readonly string[]): Promise<string> {
  return snapshotIn(pool, UPLOAD_TABLES, uploadIds);
}

export function itemSnapshot(pool: Pool, itemIds: readonly string[]): Promise<string> {
  return snapshotIn(pool, ITEM_TABLES, itemIds);
}

/** Timers that only fire when a test advances them; also what the health monitor and the extraction service get. */
export class FakeTimers {
  private clock = 0;
  private seq = 0;
  private readonly pending = new Map<number, { at: number; ms: number; fn: () => void }>();
  /** The delay of every setTimeout call, in call order. */
  readonly calls: number[] = [];

  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.pending.set(id, { at: this.clock + ms, ms, fn });
    this.calls.push(ms);
    return id;
  }

  clearTimeout(h: unknown): void {
    this.pending.delete(h as number);
  }

  now(): Date {
    return new Date(Date.UTC(2030, 0, 1) + this.clock);
  }

  /** Delays of the timers still pending, measured from now. */
  pendingDelays(): number[] {
    return [...this.pending.values()].map(p => p.at - this.clock).sort((a, b) => a - b);
  }

  advance(ms: number): void {
    const end = this.clock + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | undefined;
      for (const entry of this.pending) if (entry[1].at <= end && (next === undefined || entry[1].at < next[1].at)) next = entry;
      if (next === undefined) break;
      this.pending.delete(next[0]);
      this.clock = next[1].at;
      next[1].fn();
    }
    this.clock = end;
  }
}

const MULTIPART_BOUNDARY = "extractionTestBoundary";

function multipartFile(data: Uint8Array, filename: string, contentType: string): Buffer {
  return Buffer.concat([
    Buffer.from(`--${MULTIPART_BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`, "utf8"),
    Buffer.from(data),
    Buffer.from(`\r\n--${MULTIPART_BOUNDARY}--\r\n`, "utf8"),
  ]);
}

/** A PDF of exactly `size` bytes (the detector only reads the head). */
export function pdfOfSize(size: number): Buffer {
  const head = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n", "latin1");
  if (size < head.length) throw new Error("pdfOfSize: too small");
  return Buffer.concat([head, Buffer.alloc(size - head.length, 0x20)]);
}

export interface ExtractionSceneOptions {
  /** `false` builds the app with no extractor configured (the fake still runs, to count requests). */
  configured?: boolean;
  health?: ExtractorHealth;
  client?: (cfg: { url: URL; secret: string }) => ExtractorClient;
  txHooks?: ExtractionTxHooks;
  logger?: BuildAppOptions["logger"];
  startExtraction?: boolean;
}

/** An app wired to a fake extractor with fake timers; unless `startExtraction` is set and the app listens, nothing runs unless the test asks. */
export async function extractionScene(opts: ExtractionSceneOptions = {}) {
  const fresh = await freshDb();
  const fake = await startFakeExtractor({ health: opts.health });
  const timers = new FakeTimers();
  const cfg = { url: fake.url, secret: fake.secret };
  const config: AppConfig = { ...testConfig, extractor: opts.configured === false ? null : cfg };
  const built = await buildTestApp(
    {
      db: fresh.db, config, extractionTimers: timers, extractionTxHooks: opts.txHooks, startExtraction: opts.startExtraction,
      ...(opts.client ? { extractionClient: opts.client(cfg) } : {}),
    },
    opts.logger === undefined ? {} : { logger: opts.logger },
  );
  onTestFinished(async () => {
    await built.app.close();
    await fake.close();
  });
  const alice = await seedUser(fresh.db);
  const note = await seedNote(fresh.db, { ownerId: alice.id });
  const cookies = await cookieOf(alice.id);
  const service = built.app.extraction;

  async function upload(data: Uint8Array, o: { filename?: string; contentType?: string; noteId?: string } = {}): Promise<string> {
    const res = await built.app.inject({
      method: "POST",
      url: `/api/notes/${o.noteId ?? note.id}/uploads`,
      payload: multipartFile(data, o.filename ?? "report.pdf", o.contentType ?? PDF),
      headers: { "content-type": `multipart/form-data; boundary=${MULTIPART_BOUNDARY}` },
      cookies,
    });
    if (res.statusCode !== 201) throw new Error(`upload failed: ${res.statusCode} ${res.body}`);
    return (res.json() as { id: string }).id;
  }

  async function postFile(
    url: string, data: Uint8Array, o: { filename?: string; contentType?: string }, auth: { cookies: Record<string, string> } | { bearer: string },
  ): Promise<string> {
    const res = await built.app.inject({
      method: "POST",
      url,
      payload: multipartFile(data, o.filename ?? "report.pdf", o.contentType ?? PDF),
      headers: {
        "content-type": `multipart/form-data; boundary=${MULTIPART_BOUNDARY}`,
        ...("bearer" in auth ? { authorization: `Bearer ${auth.bearer}` } : {}),
      },
      ...("cookies" in auth ? { cookies: auth.cookies } : {}),
    });
    if (res.statusCode !== 201) throw new Error(`file upload failed: ${res.statusCode} ${res.body}`);
    return (res.json() as { item: { id: string } }).item.id;
  }

  function uploadReference(data: Uint8Array, o: { filename?: string; contentType?: string; noteId?: string } = {}): Promise<string> {
    return postFile(`/api/notes/${o.noteId ?? note.id}/references/files`, data, o, { cookies });
  }

  function uploadToLibrary(data: Uint8Array, o: { filename?: string; contentType?: string; groupId?: string } = {}): Promise<string> {
    const base = o.groupId === undefined ? "/api/spaces/me/items" : `/api/spaces/groups/${o.groupId}/items`;
    return postFile(`${base}/files`, data, o, { cookies });
  }

  async function uploadWithTransferToken(data: Uint8Array, o: { filename?: string; contentType?: string } = {}): Promise<string> {
    const { tokenId } = await seedTokenForUser(fresh.db, alice.id);
    const t = await issueDirect(fresh.db, tokenId, note.id, "space_file_upload");
    return postFile(`/api/notes/${note.id}/references/files`, data, o, { bearer: t.token });
  }

  /** Extract requests only; health checks don't take part in the queue. */
  const extractRequests = () => fake.requests.filter(r => r.path === "/v1/extract");

  return { ...fresh, ...built, fake, timers, alice, note, cookies, service, upload, uploadReference, uploadToLibrary, uploadWithTransferToken, extractRequests };
}
