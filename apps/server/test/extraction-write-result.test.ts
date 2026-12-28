import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Pool } from "pg";
import type { Db } from "../src/db/index.js";
import { noteSearchState } from "../src/db/schema.js";
import type { ExtractSegment, ExtractSuccess } from "../src/extraction/contract.js";
import type { Claim } from "../src/extraction/tx/claim.js";
import type { ResultInput, VersionInput, WriteOutcome } from "../src/extraction/tx/write-result.js";
import { syncNoteAttachmentIndexInTx } from "../src/notes/attachment-index.js";
import { backfillSearchIndex, bumpSearchIndexVersion, writeSearchIndex } from "../src/notes/search-index.js";
import { searchNotesForUser } from "../src/notes/search-query.js";
import { SEARCH_EXTRACTOR_VERSION } from "../src/notes/search-text.js";
import { lockNoteSearchStateInTx } from "../src/notes/tx/search-index.js";
import { freshDb } from "./helpers.js";
import { seedNote, seedUser, waitForBlockedOrSettled } from "./group-helpers.js";
import {
  candidateParams, claimNext, dbNow, extractionRow, insertLibraryFile, insertUpload, isLater, itemExtractionRow, itemSegmentsOf, itemSnapshot,
  seedExtraction, seedItemExtraction, seg, segmentsOf, snapshot, successBody, writeResult, type SeedSegment,
} from "./extraction-helpers.js";
import { searchDoc, type Blk } from "./search-doc.js";
import { captureLog, extractOf, makeGate, seedIndexedNote, seedNoteState, setNoteState, stateRow } from "./search-helpers.js";
import { attachmentIndexRows, insertAttachmentIndexRows, uploadBlock } from "./attachment-search-helpers.js";

type Seeded = Parameters<typeof seedExtraction>[2];

/**
 * One target upload plus two settled bystanders that are never candidates: another attachment of the same note and one of another note.
 * `prior` seeds the target's row before it is claimed; a settled prior needs the reextract flag or another version to be claimable.
 */
async function scene(opts: { prior?: Seeded; extractorVersion?: number } = {}) {
  const fresh = await freshDb();
  const { db, pool } = fresh;
  const alice = await seedUser(db);
  const note = await seedNote(db, { ownerId: alice.id });
  const other = await seedNote(db, { ownerId: alice.id });
  const target = await insertUpload(db, note.id, alice.id, { ageSeconds: 10 });
  const sameNote = await insertUpload(db, note.id, alice.id, { ageSeconds: 20 });
  const otherNote = await insertUpload(db, other.id, alice.id, { ageSeconds: 30 });
  const version = opts.extractorVersion ?? 1;
  for (const id of [sameNote, otherNote]) {
    await seedExtraction(db, id, { status: "done", extractorVersion: version, pageCount: 2, pagesWithoutText: 1, segments: [{ number: 1, source: "text_layer", text: `kept ${id}` }, { number: 2, source: "none" }] });
  }
  if (opts.prior) await seedExtraction(db, target, opts.prior);
  const p = candidateParams({ extractorVersion: version });
  const before = await dbNow(pool);
  const claim = await claimNext(db, p);
  expect(claim?.file).toMatchObject({ uploadId: target });
  const bystanders = [sameNote, otherNote];
  const untouched = await snapshot(pool, bystanders);
  const expectBystandersUntouched = async () => expect(await snapshot(pool, bystanders)).toBe(untouched);
  const expectNotCandidate = async () => expect(await claimNext(db, p)).toBeNull();
  return { ...fresh, alice, note, target, claim: claim!, before, p, expectBystandersUntouched, expectNotCandidate };
}

const v = (extractorVersion: number, flavor: VersionInput["flavor"] = "standard", toolRelease = "0.22.0"): VersionInput => ({ extractorVersion, flavor, toolRelease });

const stored = (s: ExtractSegment, ord: number) => ({ ord, kind: s.kind, number: s.number, label: s.label, format: s.format, source: s.source, text: s.text });

describe("writeExtractionResultInTx: success", () => {
  it("pending → done: segments in order, status, version, flavor, release, chars, page_count, pages_without_text, flags cleared", async () => {
    const s = await scene();
    const segments = [seg(1, "text_layer", "first page"), seg(2, "ocr", "second"), seg(3, "none")];
    const body = successBody(segments, { flavor: "ocr", release: "0.22.1", page_count: 3 });
    expect(await writeResult(s.db, { kind: "success", claim: s.claim, body })).toBe("replaced");

    const row = await extractionRow(s.pool, s.target);
    expect(row).toMatchObject({
      status: "done", extractor_version: 1, flavor: "ocr", tool_release: "0.22.1", error_code: null, chars: "first page".length + "second".length,
      page_count: 3, pages_without_text: 2, truncated_reason: null, attempts: 0, claimed_at: null, reextract_requested_at: null,
    });
    expect(await isLater(s.pool, row!.extracted_at, s.before)).toBe(true);
    expect(await isLater(s.pool, row!.updated_at, s.before)).toBe(true);
    expect(row!.extracted_at).toBe(row!.updated_at);
    expect(await segmentsOf(s.pool, s.target)).toEqual(segments.map(stored));
    await s.expectBystandersUntouched();
    await s.expectNotCandidate();
  });

  it("stores more segments than one insert batch", async () => {
    const s = await scene();
    const segments = Array.from({ length: 6_000 }, (_, i) => seg(i + 1, "text_layer", `s${i + 1}`, "section"));
    expect(await writeResult(s.db, { kind: "success", claim: s.claim, body: successBody(segments, { page_count: null }) })).toBe("replaced");
    const { rows } = await s.pool.query(`select count(*)::int as n, min(ord) as lo, max(ord) as hi, bool_and(text = 's' || number) as aligned from attachment_segments where upload_id = $1`, [s.target]);
    expect(rows[0]).toEqual({ n: 6_000, lo: 0, hi: 5_999, aligned: true });
    expect(await s.pool.query(`select bool_and(ord = number - 1) as ordered from attachment_segments where upload_id = $1`, [s.target]).then(r => r.rows[0].ordered)).toBe(true);
    await s.expectBystandersUntouched();
  });

  it("partial keeps truncated_reason", async () => {
    const s = await scene();
    const body = successBody([seg(1, "text_layer"), seg(2, "text_layer", "cut")], { status: "partial", truncated: { reason: "max_chars", at: { kind: "page", number: 2 } } });
    expect(await writeResult(s.db, { kind: "success", claim: s.claim, body })).toBe("replaced");
    expect(await extractionRow(s.pool, s.target)).toMatchObject({ status: "partial", truncated_reason: "max_chars" });
    await s.expectNotCandidate();
  });

  it("segments with lone surrogates and NUL are stored as U+FFFD", async () => {
    const s = await scene();
    const body = successBody([{ ...seg(1, "text_layer", "a\uD800b\u0000c 😀"), label: "\uDC00x\u0000" }]);
    expect(await writeResult(s.db, { kind: "success", claim: s.claim, body })).toBe("replaced");
    const [only] = await segmentsOf(s.pool, s.target);
    expect(only).toMatchObject({ text: "a\uFFFDb\uFFFDc 😀", label: "\uFFFDx\uFFFD" });
    expect((await extractionRow(s.pool, s.target))?.chars).toBe("a\uD800b\u0000c 😀".length);
  });

  it("success after counted attempts resets attempts", async () => {
    const s = await scene({ prior: { status: "pending", attempts: 2 } });
    expect(s.claim.attempts).toBe(2);
    expect(await writeResult(s.db, { kind: "success", claim: s.claim, body: successBody([seg(1, "text_layer")]) })).toBe("replaced");
    expect((await extractionRow(s.pool, s.target))?.attempts).toBe(0);
  });
});

describe("writeExtractionResultInTx: claim and note checks", () => {
  it("stale claim writes nothing", async () => {
    const s = await scene({ prior: { status: "pending", attempts: 1 } });
    const stale: Claim = { ...s.claim, claimedAt: new Date(s.claim.claimedAt.getTime() - 1) };
    const before = await snapshot(s.pool, [s.target]);
    const inputs = [
      { kind: "success", claim: stale, body: successBody([seg(1, "text_layer")]) },
      { kind: "final_failure", claim: stale, status: "failed", errorCode: "unreadable", version: v(1) },
      { kind: "attempt_failed", claim: stale, version: v(1) },
      { kind: "release", claim: stale },
    ] as const;
    for (const input of inputs) expect(await writeResult(s.db, input)).toBe("stale_claim");
    expect(await snapshot(s.pool, [s.target])).toBe(before);

    expect(await writeResult(s.db, { kind: "release", claim: s.claim })).toBe("released");
    expect(await writeResult(s.db, { kind: "release", claim: s.claim })).toBe("stale_claim");
    await s.expectBystandersUntouched();
  });

  it("note deleted → nothing written", async () => {
    const s = await scene();
    await s.pool.query(`delete from notes where id = $1`, [s.note.id]);
    expect(await writeResult(s.db, { kind: "success", claim: s.claim, body: successBody([seg(1, "text_layer")]) })).toBe("note_gone");
    expect(await extractionRow(s.pool, s.target)).toBeUndefined();
    expect(await segmentsOf(s.pool, s.target)).toEqual([]);
  });

  it("note in trash → written", async () => {
    const s = await scene();
    await s.pool.query(`update notes set deleted_at = now() where id = $1`, [s.note.id]);
    expect(await writeResult(s.db, { kind: "success", claim: s.claim, body: successBody([seg(1, "text_layer")]) })).toBe("replaced");
    expect(await extractionRow(s.pool, s.target)).toMatchObject({ status: "done", claimed_at: null });
    expect(await segmentsOf(s.pool, s.target)).toHaveLength(1);
  });
});

describe("writeExtractionResultInTx: failures", () => {
  for (const status of ["failed", "unsupported"] as const) {
    it(`final failure on a pending row → ${status} with the given version and error code`, async () => {
      const s = await scene({ prior: { status: "pending", attempts: 2 } });
      const code = status === "failed" ? "unreadable" : "unsupported_type";
      expect(await writeResult(s.db, { kind: "final_failure", claim: s.claim, status, errorCode: code, version: v(1, "ocr", "0.22.3") })).toBe("failed");
      const row = await extractionRow(s.pool, s.target);
      expect(row).toMatchObject({
        status, error_code: code, extractor_version: 1, flavor: "ocr", tool_release: "0.22.3", chars: 0, page_count: null,
        pages_without_text: 0, truncated_reason: null, attempts: 0, claimed_at: null, reextract_requested_at: null, extracted_at: null,
      });
      expect(await isLater(s.pool, row!.updated_at, s.before)).toBe(true);
      expect(await segmentsOf(s.pool, s.target)).toEqual([]);
      await s.expectBystandersUntouched();
      await s.expectNotCandidate();
    });
  }

  it("failure on a done row keeps old segments, status and pages_without_text, updates version, flavor, release, error_code, clears flags", async () => {
    const old: SeedSegment[] = [{ number: 1, source: "text_layer", text: "old text" }, { number: 2, source: "none" }];
    const s = await scene({
      extractorVersion: 2,
      prior: { status: "partial", extractorVersion: 1, flavor: "standard", pageCount: 2, pagesWithoutText: 1, truncatedReason: "time", attempts: 2, reextract: true, segments: old },
    });
    const oldRow = await extractionRow(s.pool, s.target);
    const oldSegments = await segmentsOf(s.pool, s.target);
    expect(await writeResult(s.db, { kind: "final_failure", claim: s.claim, status: "failed", errorCode: "worker_killed", version: v(2, "ocr", "0.23.0") })).toBe("failed_kept");

    const row = await extractionRow(s.pool, s.target);
    expect(row).toMatchObject({
      status: "partial", chars: "old text".length, page_count: 2, pages_without_text: 1, truncated_reason: "time", extracted_at: oldRow!.extracted_at,
      extractor_version: 2, flavor: "ocr", tool_release: "0.23.0", error_code: "worker_killed", attempts: 0, claimed_at: null, reextract_requested_at: null,
    });
    expect(await isLater(s.pool, row!.updated_at, s.before)).toBe(true);
    expect(await segmentsOf(s.pool, s.target)).toEqual(oldSegments);
    await s.expectBystandersUntouched();
    await s.expectNotCandidate();
  });

  it("attempt_failed counts up and the third becomes failed / sidecar_error with the given version", async () => {
    const s = await scene({ prior: { status: "done", extractorVersion: 1, reextract: true, segments: [{ number: 1, source: "none" }] } });
    let claim = s.claim;
    for (const n of [1, 2]) {
      const before = await dbNow(s.pool);
      expect(await writeResult(s.db, { kind: "attempt_failed", claim, version: v(1) })).toBe("attempt_counted");
      const row = await extractionRow(s.pool, s.target);
      expect(row).toMatchObject({ status: "done", attempts: n, claimed_at: null, error_code: null });
      expect(row!.reextract_requested_at).not.toBeNull();
      expect(await isLater(s.pool, row!.updated_at, before)).toBe(true);
      await s.expectBystandersUntouched();
      const next = await claimNext(s.db, s.p);
      expect(next).toMatchObject({ file: { uploadId: s.target }, attempts: n });
      claim = next!;
    }
    expect(await writeResult(s.db, { kind: "attempt_failed", claim, version: v(1, "ocr", "0.22.9") })).toBe("failed_kept");
    expect(await extractionRow(s.pool, s.target)).toMatchObject({
      status: "done", error_code: "sidecar_error", extractor_version: 1, flavor: "ocr", tool_release: "0.22.9", attempts: 0, claimed_at: null, reextract_requested_at: null,
    });
    expect(await segmentsOf(s.pool, s.target)).toHaveLength(1);
    await s.expectNotCandidate();
  });

  it("three counted attempts on a pending row settle it as failed / sidecar_error", async () => {
    const s = await scene({ prior: { status: "pending", attempts: 2 } });
    expect(await writeResult(s.db, { kind: "attempt_failed", claim: s.claim, version: v(1, "standard", "0.22.4") })).toBe("failed");
    expect(await extractionRow(s.pool, s.target)).toMatchObject({
      status: "failed", error_code: "sidecar_error", extractor_version: 1, flavor: "standard", tool_release: "0.22.4", attempts: 0, claimed_at: null,
    });
    await s.expectBystandersUntouched();
    await s.expectNotCandidate();
  });

  it("release clears only claimed_at", async () => {
    const s = await scene({ prior: { status: "done", extractorVersion: 1, attempts: 1, reextract: true, pageCount: 1, segments: [{ number: 1, source: "none" }] } });
    const before = { ...(await extractionRow(s.pool, s.target)), claimed_at: null };
    expect(await writeResult(s.db, { kind: "release", claim: s.claim })).toBe("released");
    expect(await extractionRow(s.pool, s.target)).toEqual(before);
    await s.expectBystandersUntouched();
  });
});

describe("writeExtractionResultInTx: replace the whole result or keep the old one", () => {
  async function rerun(old: SeedSegment[], body: ExtractSuccess, prior: Partial<Seeded> = {}, extractorVersion = 1) {
    const s = await scene({
      extractorVersion,
      prior: { status: "done", extractorVersion: 1, flavor: "ocr", pageCount: old.length, pagesWithoutText: old.filter(o => o.source !== "text_layer").length, reextract: true, attempts: 1, segments: old, ...prior },
    });
    const oldRow = await extractionRow(s.pool, s.target);
    const oldSegments = await segmentsOf(s.pool, s.target);
    const outcome = await writeResult(s.db, { kind: "success", claim: s.claim, body });
    const row = await extractionRow(s.pool, s.target);
    expect(row).toMatchObject({ attempts: 0, claimed_at: null, reextract_requested_at: null });
    await s.expectBystandersUntouched();
    await s.expectNotCandidate();
    return { s, outcome, oldRow: oldRow!, oldSegments, row: row!, segments: await segmentsOf(s.pool, s.target) };
  }

  const keptAsBefore = async (r: Awaited<ReturnType<typeof rerun>>) => {
    expect(r.outcome).toBe("kept");
    expect(r.segments).toEqual(r.oldSegments);
    const { attempts: _a, claimed_at: _c, reextract_requested_at: _r, updated_at: _u, ...rest } = r.oldRow;
    expect(r.row).toMatchObject(rest);
    expect(await isLater(r.s.pool, r.row.updated_at, r.s.before)).toBe(true);
  };

  it("old ocr segment, new result has the page as none (back on the standard image) → kept", async () => {
    const r = await rerun(
      [{ number: 1, source: "text_layer" }, { number: 2, source: "ocr", text: "recognised" }],
      successBody([seg(1, "text_layer"), seg(2, "none")], { flavor: "standard" }),
    );
    await keptAsBefore(r);
    expect(r.segments[1]).toMatchObject({ source: "ocr", text: "recognised" });
    expect(r.row.flavor).toBe("ocr");
  });

  it("new partial / time result that still covers every old text segment → replaced", async () => {
    const r = await rerun(
      [{ number: 1, source: "text_layer" }, { number: 2, source: "text_layer" }, { number: 3, source: "none" }],
      successBody([seg(1, "text_layer"), seg(2, "text_layer")], { status: "partial", page_count: 3, truncated: { reason: "time", at: { kind: "page", number: 3 } } }),
    );
    expect(r.outcome).toBe("replaced");
    expect(r.row).toMatchObject({ status: "partial", truncated_reason: "time" });
    expect(r.segments.map(x => x.number)).toEqual([1, 2]);
  });

  it("old 100 pages (50 text, 50 scanned), lowered page limit gives 60 pages (30 text, 30 ocr) → kept, page count unchanged", async () => {
    const old: SeedSegment[] = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, source: i % 2 === 0 ? "text_layer" : "none" }));
    const fresh = Array.from({ length: 60 }, (_, i) => seg(i + 1, i % 2 === 0 ? "text_layer" : "ocr"));
    const r = await rerun(old, successBody(fresh, { status: "partial", page_count: 100, truncated: { reason: "max_pages", at: { kind: "page", number: 61 } } }), { pagesWithoutText: 50 });
    await keptAsBefore(r);
    expect(r.row).toMatchObject({ page_count: 100, pages_without_text: 50, status: "done" });
  });

  it("truncation point on the old result's last text segment does not count → kept", async () => {
    const r = await rerun(
      [{ number: 1, source: "text_layer" }, { number: 2, source: "text_layer" }, { number: 3, source: "text_layer", text: "the whole third page" }],
      successBody([seg(1, "text_layer"), seg(2, "text_layer"), seg(3, "text_layer", "the who")], { status: "partial", truncated: { reason: "max_chars", at: { kind: "page", number: 3 } } }),
    );
    await keptAsBefore(r);
    expect(r.segments[2]?.text).toBe("the whole third page");
  });

  it("several reasons: reason max_pages with `at` on the page max_chars cut → that page does not count → kept", async () => {
    const r = await rerun(
      [{ number: 1, source: "text_layer" }, { number: 2, source: "text_layer" }, { number: 3, source: "text_layer" }],
      successBody([seg(1, "text_layer"), seg(2, "text_layer"), seg(3, "text_layer", "pa")], { status: "partial", page_count: 2_000, truncated: { reason: "max_pages", at: { kind: "page", number: 3 } } }),
    );
    await keptAsBefore(r);
  });

  it("interleaved PDF rerun for scanned pages, still cut at the same page with OCR not started → kept, the cut page keeps its text", async () => {
    const old: SeedSegment[] = Array.from({ length: 600 }, (_, i) => ({ number: i + 1, source: i === 1 ? "none" : "text_layer", text: i === 1 ? "" : i === 599 ? "old partial page" : `p${i + 1}` }));
    const fresh = Array.from({ length: 600 }, (_, i) => seg(i + 1, i === 1 ? "none" : "text_layer", i === 1 ? "" : i === 599 ? "old" : `p${i + 1}`));
    const r = await rerun(
      old,
      successBody(fresh, { status: "partial", page_count: 900, truncated: { reason: "max_chars", at: { kind: "page", number: 600 } } }),
      { status: "partial", truncatedReason: "max_chars", pageCount: 900, pagesWithoutText: 1 },
    );
    await keptAsBefore(r);
    expect(r.segments[599]).toMatchObject({ number: 600, text: "old partial page" });
    expect(r.row).toMatchObject({ status: "partial", truncated_reason: "max_chars" });
  });

  it("new result covers the old one and recognises more scanned pages → replaced", async () => {
    const r = await rerun(
      [{ number: 1, source: "text_layer" }, { number: 2, source: "none" }, { number: 3, source: "ocr" }],
      successBody([seg(1, "text_layer"), seg(2, "ocr", "now recognised"), seg(3, "ocr")], { flavor: "ocr", release: "0.22.7" }),
    );
    expect(r.outcome).toBe("replaced");
    expect(r.segments.map(x => x.source)).toEqual(["text_layer", "ocr", "ocr"]);
    expect(r.row).toMatchObject({ pages_without_text: 2, tool_release: "0.22.7", chars: "page 1".length + "now recognised".length + "page 3".length });
    expect(await isLater(r.s.pool, r.row.extracted_at, r.s.before)).toBe(true);
  });

  it("row version differs from the response version, the response is complete → always replaced", async () => {
    const r = await rerun(
      [{ number: 1, source: "text_layer" }, { number: 2, source: "ocr" }],
      successBody([seg(1, "text_layer"), seg(2, "none")], { extractorVersion: 2 }),
      { reextract: false },
      2,
    );
    expect(r.outcome).toBe("replaced");
    expect(r.row).toMatchObject({ extractor_version: 2, flavor: "standard" });
    expect(r.segments.map(x => x.source)).toEqual(["text_layer", "none"]);
  });

  describe("a partial answer of a new version", () => {
    const partial = { status: "partial", truncatedReason: "max_chars", pageCount: 9, reextract: false } as const;
    const cutAt = (number: number, segments: ExtractSegment[]) =>
      successBody(segments, {
        status: "partial", page_count: 9, truncated: { reason: "max_chars", at: { kind: segments[0]!.kind, number } }, extractorVersion: 2, flavor: "ocr",
      });
    const page = (number: number, source: SeedSegment["source"], text?: string): SeedSegment => ({ number, source, text });

    it.each<[why: string, old: SeedSegment[], fresh: ExtractSegment[], at: number]>([
      [
        "a spreadsheet cut in the same sheet",
        [{ kind: "sheet", number: 1, source: "text_layer" }, { kind: "sheet", number: 2, source: "text_layer", text: "old pa" }],
        [seg(1, "text_layer", "better", "sheet"), seg(2, "text_layer", "new p", "sheet")], 2,
      ],
      ["a PDF with text, cut earlier than before", [page(1, "text_layer"), page(2, "text_layer"), page(3, "text_layer")], [seg(1, "text_layer", "longer"), seg(2, "text_layer", "cu")], 2],
      ["a scan cut in the middle of a recognised page", [page(1, "ocr"), page(2, "ocr")], [seg(1, "ocr", "better"), seg(2, "ocr", "new p")], 2],
      ["a mixed PDF without some pages that have a text layer", [page(1, "ocr"), page(2, "text_layer"), page(3, "text_layer")], [seg(1, "ocr", "better")], 2],
      ["a recognised page that has a text layer now", [page(1, "ocr"), page(2, "text_layer")], [seg(1, "text_layer", "layer")], 2],
      ["a recognised page that was blank", [page(1, "ocr"), page(2, "ocr", "")], [seg(1, "ocr", "better")], 2],
    ])("%s → replaced", async (_why, old, fresh, at) => {
      const r = await rerun(old, cutAt(at, fresh), partial, 2);
      expect(r.outcome).toBe("replaced");
      expect(r.segments.map(x => x.text)).toEqual(fresh.map(x => x.text));
      expect(r.row).toMatchObject({ status: "partial", extractor_version: 2 });
    });

    it.each<[why: string, fresh: ExtractSegment[]]>([
      ["not returned", [seg(1, "ocr", "better")]],
      ["returned as a page without text", [seg(1, "ocr", "better"), seg(2, "none")]],
      ["returned empty", [seg(1, "ocr", "better"), seg(2, "ocr", "")]],
    ])("a recognised page %s → kept, with the new version", async (_why, fresh) => {
      const r = await rerun([page(1, "ocr"), page(2, "ocr")], cutAt(2, fresh), partial, 2);
      expect(r.outcome).toBe("kept");
      expect(r.segments).toEqual(r.oldSegments);
      expect(r.row).toMatchObject({ status: "partial", truncated_reason: "max_chars", extractor_version: 2 });
    });
  });

  it("a failed row is replaced by any success", async () => {
    const s = await scene({ extractorVersion: 2, prior: { status: "failed", extractorVersion: 1, errorCode: "timeout" } });
    expect(await writeResult(s.db, { kind: "success", claim: s.claim, body: successBody([seg(1, "none")], { extractorVersion: 2 }) })).toBe("replaced");
    expect(await extractionRow(s.pool, s.target)).toMatchObject({ status: "done", error_code: null, extractor_version: 2 });
  });
});

const setDirty = (db: Db, noteId: string, dirty: boolean) =>
  db.update(noteSearchState).set({ attachmentsDirty: dirty }).where(eq(noteSearchState.noteId, noteId));

const rowsOf = async (db: Db, noteId: string) => (await attachmentIndexRows(db, noteId)).map(r => [r.sourceId, r.body]);

/**
 * A note indexed once whose document links `other` and, unless `linkTarget` is false, `target`; attachment rows written directly stand in for a sync
 * that has already run, and dirty is cleared. Only `target` is a candidate.
 */
async function indexedScene(opts: { linkTarget?: boolean; targetRows?: boolean; prior?: Seeded } = {}) {
  const fresh = await freshDb();
  const { db } = fresh;
  const alice = await seedUser(db);
  const note = await seedNote(db, { ownerId: alice.id });
  const target = await insertUpload(db, note.id, alice.id);
  const other = await insertUpload(db, note.id, alice.id);
  await seedExtraction(db, other, { status: "done", segments: [{ number: 1, source: "text_layer", text: "other file" }] });
  if (opts.prior) await seedExtraction(db, target, opts.prior);
  const linkTarget = opts.linkTarget ?? true;
  const blocks: Blk[] = [{ id: "p", text: "intro" }, ...(linkTarget ? [uploadBlock("f1", target)] : []), uploadBlock("f2", other)];
  await seedNoteState(db, note.id, searchDoc(blocks), 1);
  expect(await writeSearchIndex(db, note.id, 1, extractOf(blocks))).toBe("written");
  if (linkTarget && (opts.targetRows ?? true)) await insertAttachmentIndexRows(db, note.id, target, [{ sectionId: "p1", ord: 0, body: "target file" }]);
  await insertAttachmentIndexRows(db, note.id, other, [{ sectionId: "p1", ord: 0, body: "other file" }]);
  await setDirty(db, note.id, false);
  const claim = await claimNext(db);
  expect(claim?.file).toMatchObject({ uploadId: target });
  return { ...fresh, alice, note, target, other, blocks, claim: claim! };
}

const reextractPrior: Seeded = { status: "done", reextract: true, pageCount: 2, segments: [{ number: 1, source: "text_layer", text: "old text" }, { number: 2, source: "ocr", text: "recognised" }] };

describe("writeExtractionResultInTx: the note's attachment search rows", () => {
  it("replaced result drops the upload's rows and marks the note dirty", async () => {
    const s = await indexedScene({ prior: reextractPrior });
    const before = await stateRow(s.db, s.note.id);
    const body = successBody([seg(1, "text_layer", "new text"), seg(2, "ocr", "recognised again")]);
    expect(await writeResult(s.db, { kind: "success", claim: s.claim, body })).toBe("replaced");
    expect(await rowsOf(s.db, s.note.id)).toEqual([[s.other, "other file"]]);
    expect(await stateRow(s.db, s.note.id)).toEqual({ ...before, attachmentsDirty: true });
  });

  it("a result from a later page on drops only the rows of the pages it replaces", async () => {
    const s = await indexedScene({
      targetRows: false,
      prior: {
        status: "partial", truncatedReason: "time", pageCount: 12, reextract: true,
        segments: [{ number: 1, source: "ocr", text: "first" }, { number: 2, source: "ocr", text: "second" }, ...Array.from({ length: 9 }, (_, i) => ({ number: i + 3, source: "none" as const })), { number: 12, source: "text_layer", text: "last" }],
      },
    });
    await insertAttachmentIndexRows(s.db, s.note.id, s.target, [{ sectionId: "p1", ord: 0, body: "first" }, { sectionId: "p2", ord: 1, body: "second" }, { sectionId: "p12", ord: 11, body: "last" }]);
    const body = successBody([seg(2, "ocr", "second in full"), seg(3, "ocr", "third"), ...Array.from({ length: 8 }, (_, i) => seg(i + 4, "none")), seg(12, "text_layer", "last")], { page_count: 12, flavor: "ocr" });
    expect(await writeResult(s.db, { kind: "success", claim: s.claim, body, fromPage: 2 })).toBe("replaced");
    const rows = await rowsOf(s.db, s.note.id);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([[s.target, "first"], [s.other, "other file"]]));
    expect(await stateRow(s.db, s.note.id)).toMatchObject({ attachmentsDirty: true });

    expect(await s.db.transaction(tx => syncNoteAttachmentIndexInTx(tx, s.note.id))).toMatchObject({ outcome: "synced" });
    expect((await attachmentIndexRows(s.db, s.note.id)).filter(r => r.sourceId === s.target).map(r => [r.sectionId, r.ord, r.body])).toEqual([
      ["p1", 0, "first"], ["p2", 1, "second in full"], ["p3", 2, "third"], ["p12", 11, "last"],
    ]);
  });

  it("first success marks the note dirty when the upload is linked", async () => {
    const s = await indexedScene({ targetRows: false });
    expect(s.claim.priorStatus).toBe("pending");
    expect(await writeResult(s.db, { kind: "success", claim: s.claim, body: successBody([seg(1, "text_layer")]) })).toBe("replaced");
    expect(await rowsOf(s.db, s.note.id)).toEqual([[s.other, "other file"]]);
    expect(await stateRow(s.db, s.note.id)).toMatchObject({ uploadIds: [s.target, s.other].sort(), attachmentsDirty: true });
  });

  it("success for an upload the document no longer links sets nothing", async () => {
    const s = await indexedScene({ linkTarget: false, prior: reextractPrior });
    const rows = await rowsOf(s.db, s.note.id);
    const state = await stateRow(s.db, s.note.id);
    expect(state).toMatchObject({ uploadIds: [s.other], attachmentsDirty: false });
    expect(await writeResult(s.db, { kind: "success", claim: s.claim, body: successBody([seg(1, "text_layer", "new text"), seg(2, "ocr")]) })).toBe("replaced");
    expect(await rowsOf(s.db, s.note.id)).toEqual(rows);
    expect(await stateRow(s.db, s.note.id)).toEqual(state);
  });

  it("kept result leaves the index alone", async () => {
    const s = await indexedScene({ prior: reextractPrior });
    const rows = await rowsOf(s.db, s.note.id);
    const state = await stateRow(s.db, s.note.id);
    expect(await writeResult(s.db, { kind: "success", claim: s.claim, body: successBody([seg(1, "text_layer"), seg(2, "none")]) })).toBe("kept");
    expect(await rowsOf(s.db, s.note.id)).toEqual(rows);
    expect(await stateRow(s.db, s.note.id)).toEqual(state);
  });

  const nonSuccess: Array<{ name: string; input: (claim: Claim) => ResultInput; outcome: WriteOutcome }> = [
    { name: "failed re-extraction", input: claim => ({ kind: "final_failure", claim, status: "failed", errorCode: "unreadable", version: v(1) }), outcome: "failed_kept" },
    { name: "counted failed attempt", input: claim => ({ kind: "attempt_failed", claim, version: v(1) }), outcome: "attempt_counted" },
    { name: "released claim", input: claim => ({ kind: "release", claim }), outcome: "released" },
  ];
  for (const c of nonSuccess) {
    it(`${c.name} leaves the index alone`, async () => {
      const s = await indexedScene({ prior: reextractPrior });
      const rows = await rowsOf(s.db, s.note.id);
      const state = await stateRow(s.db, s.note.id);
      expect(await writeResult(s.db, c.input(s.claim))).toBe(c.outcome);
      expect(await rowsOf(s.db, s.note.id)).toEqual(rows);
      expect(await stateRow(s.db, s.note.id)).toEqual(state);
    });
  }
});

/** A note with one claimed upload and no search state row yet. */
async function unindexedScene() {
  const fresh = await freshDb();
  const alice = await seedUser(fresh.db);
  const note = await seedNote(fresh.db, { ownerId: alice.id });
  const target = await insertUpload(fresh.db, note.id, alice.id);
  const claim = await claimNext(fresh.db);
  expect(claim?.file).toMatchObject({ uploadId: target });
  expect(await stateRow(fresh.db, note.id)).toBeUndefined();
  return { ...fresh, alice, note, target, claim: claim! };
}

const withoutKey = (row: Awaited<ReturnType<typeof stateRow>>) => {
  const { noteId: _n, indexedAt: _i, ...rest } = row!;
  return rest;
};

describe("writeExtractionResultInTx: a note without a search state row", () => {
  it("a result on a note without a state row creates the placeholder", async () => {
    const s = await unindexedScene();
    expect(await writeResult(s.db, { kind: "success", claim: s.claim, body: successBody([seg(1, "text_layer")]) })).toBe("replaced");
    const placeholder = await stateRow(s.db, s.note.id);
    expect(withoutKey(placeholder)).toEqual({
      extractorVersion: 0, sourceVersion: -1, contentHash: "", indexedUnits: 0, capped: false,
      uploadIds: [], attachmentUnits: 0, attachmentCapped: false, attachmentsDirty: false,
    });
    const bystander = await seedNote(s.db, { ownerId: s.alice.id });
    await s.db.transaction(tx => lockNoteSearchStateInTx(tx, bystander.id));
    expect(withoutKey(placeholder)).toEqual(withoutKey(await stateRow(s.db, bystander.id)));
    expect(await extractionRow(s.pool, s.target)).toMatchObject({ status: "done" });

    const blocks = [{ id: "p", text: "intro" }, uploadBlock("f1", s.target)];
    await seedNoteState(s.db, s.note.id, searchDoc(blocks), 1);
    expect(await writeSearchIndex(s.db, s.note.id, 1, extractOf(blocks))).toBe("written");
    expect(await stateRow(s.db, s.note.id)).toMatchObject({ extractorVersion: SEARCH_EXTRACTOR_VERSION, sourceVersion: 1, uploadIds: [s.target], attachmentsDirty: true });
  });

  it("backfill completes a placeholder left by a result write", async () => {
    const s = await unindexedScene();
    await seedNoteState(s.db, s.note.id, searchDoc([{ id: "p", text: "intro" }, uploadBlock("f1", s.target)]), 3);
    expect(await writeResult(s.db, { kind: "success", claim: s.claim, body: successBody([seg(1, "text_layer")]) })).toBe("replaced");
    expect(await stateRow(s.db, s.note.id)).toMatchObject({ extractorVersion: 0, sourceVersion: -1 });
    const result = await backfillSearchIndex(s.db, captureLog().log);
    expect(result).toMatchObject({ candidates: 1, done: 1, failed: 0 });
    expect(await stateRow(s.db, s.note.id)).toMatchObject({ extractorVersion: SEARCH_EXTRACTOR_VERSION, sourceVersion: 3, uploadIds: [s.target], attachmentsDirty: true });
  });

  it("bumpSearchIndexVersion ignores a placeholder", async () => {
    const s = await unindexedScene();
    expect(await writeResult(s.db, { kind: "release", claim: s.claim })).toBe("released");
    const placeholder = await stateRow(s.db, s.note.id);
    expect(placeholder?.contentHash).toBe("");
    expect(await bumpSearchIndexVersion(s.db, s.note.id, 5, "")).toBe(0);
    expect(await stateRow(s.db, s.note.id)).toEqual(placeholder);
  });

  it("search is unaffected by a placeholder", async () => {
    const { db } = await freshDb();
    const alice = await seedUser(db);
    const titled = await seedNote(db, { ownerId: alice.id }, { title: "kappa ledger" });
    const target = await insertUpload(db, titled.id, alice.id);
    await seedIndexedNote(db, { ownerId: alice.id }, "body holder", [{ id: "p", text: "kappa ledger in the body" }]);
    const searchAll = () => Promise.all(["kappa", "ledger", "body"].map(t => searchNotesForUser(db, { userId: alice.id, terms: [t], mode: "all", limit: 20, includeAttachments: true })));
    const before = await searchAll();
    expect(before[0]!.rows).toHaveLength(2);
    expect(await stateRow(db, titled.id)).toBeUndefined();

    const claim = await claimNext(db);
    expect(claim?.file).toMatchObject({ uploadId: target });
    expect(await writeResult(db, { kind: "success", claim: claim!, body: successBody([seg(1, "text_layer", "kappa ledger body")]) })).toBe("replaced");
    expect(await stateRow(db, titled.id)).toMatchObject({ extractorVersion: 0, contentHash: "" });
    expect(await searchAll()).toEqual(before);
  });
});

/** Takes the attachment row the way a second writer would, without waiting: false when someone already holds it. */
async function extractionRowIsFree(pool: Pool, uploadId: string): Promise<boolean> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query(`select upload_id from attachment_extractions where upload_id = $1 for update nowait`, [uploadId]);
    return true;
  } catch (e) {
    if ((e as { code?: string }).code === "55P03") return false;
    throw e;
  } finally {
    await c.query("rollback");
    c.release();
  }
}

type StateHolder = (s: Awaited<ReturnType<typeof indexedScene>>) => Promise<{ release: () => Promise<void> }>;

const holders: Array<{ name: string; hold: StateHolder }> = [
  {
    // It has rewritten the state row, so even the placeholder insert waits on it.
    name: "a note index write held after its write",
    hold: async s => {
      const blocks = [...s.blocks, { id: "q", text: "edited" }];
      await setNoteState(s.db, s.note.id, searchDoc(blocks), 2);
      const gate = makeGate();
      const write = writeSearchIndex(s.db, s.note.id, 2, extractOf(blocks), { hooks: { afterWriteForTest: gate.wait } });
      await gate.reached;
      return { release: async () => { gate.open(); expect(await write).toBe("written"); } };
    },
  },
  {
    // A lock without a write: only the result write's own FOR UPDATE on the state row can make it wait here.
    name: "a plain row lock on the state row",
    hold: async s => {
      const c = await s.pool.connect();
      await c.query("begin");
      await c.query(`select note_id from note_search_state where note_id = $1 for update`, [s.note.id]);
      return { release: async () => { await c.query("commit"); c.release(); } };
    },
  },
];

const everyKind: Array<{ kind: ResultInput["kind"]; input: (claim: Claim) => ResultInput; outcome: WriteOutcome }> = [
  { kind: "success", input: claim => ({ kind: "success", claim, body: successBody([seg(1, "text_layer")]) }), outcome: "replaced" },
  { kind: "final_failure", input: claim => ({ kind: "final_failure", claim, status: "failed", errorCode: "unreadable", version: v(1) }), outcome: "failed" },
  { kind: "attempt_failed", input: claim => ({ kind: "attempt_failed", claim, version: v(1) }), outcome: "attempt_counted" },
  { kind: "release", input: claim => ({ kind: "release", claim }), outcome: "released" },
];

describe("every kind of result write takes the state row first", () => {
  for (const h of holders) {
    for (const k of everyKind) {
      it(`${k.kind} waits on ${h.name} before it locks the extraction row`, async () => {
        const s = await indexedScene({ targetRows: false });
        const held = await h.hold(s);
        let settled = false;
        const write = writeResult(s.db, k.input(s.claim)).finally(() => { settled = true; });
        try {
          expect(await waitForBlockedOrSettled(s.pool, write)).toBe("blocked");
          expect(await extractionRowIsFree(s.pool, s.target)).toBe(true);
          expect(settled).toBe(false);
        } finally {
          await held.release();
        }
        expect(await write).toBe(k.outcome);
      });
    }
  }
});

/** The newest library file is the target; a done attachment and a done library file are bystanders that are never candidates. */
async function itemScene(prior?: Parameters<typeof seedItemExtraction>[2]) {
  const fresh = await freshDb();
  const alice = await seedUser(fresh.db);
  const note = await seedNote(fresh.db, { ownerId: alice.id });
  const otherUpload = await insertUpload(fresh.db, note.id, alice.id, { ageSeconds: 60 });
  await seedExtraction(fresh.db, otherUpload, { status: "done", segments: [{ number: 1, source: "text_layer" }] });
  const otherItem = await insertLibraryFile(fresh.db, { ownerId: alice.id }, { ageSeconds: 60 });
  await seedItemExtraction(fresh.db, otherItem, { status: "done", segments: [{ number: 1, source: "text_layer" }] });
  const target = await insertLibraryFile(fresh.db, { ownerId: alice.id });
  if (prior) await seedItemExtraction(fresh.db, target, { reextract: prior.status !== "pending", ...prior });
  const claim = await claimNext(fresh.db);
  expect(claim?.file).toEqual({ kind: "item", itemId: target });
  const searchRows = async () => (await fresh.pool.query(`select (select count(*) from note_search_sections)::int as s, (select count(*) from note_search_state)::int as t`)).rows[0];
  const before = { upload: await snapshot(fresh.pool, [otherUpload]), item: await itemSnapshot(fresh.pool, [otherItem]), search: await searchRows() };
  const expectBystandersUntouched = async () => {
    expect(await snapshot(fresh.pool, [otherUpload])).toBe(before.upload);
    expect(await itemSnapshot(fresh.pool, [otherItem])).toBe(before.item);
    expect(await searchRows()).toEqual(before.search);
  };
  const expectNotCandidate = async () => expect(await claimNext(fresh.db)).toBeNull();
  return { ...fresh, alice, target, claim: claim!, expectBystandersUntouched, expectNotCandidate };
}

describe("writeExtractionResultInTx: library files", () => {
  it("pending → done: segments in order, version, chars in UTF-16 code units, flags cleared; no search rows", async () => {
    const s = await itemScene();
    const body = successBody([seg(1, "text_layer", "Ledger 😀"), seg(2, "none"), seg(3, "ocr", "總帳")], { flavor: "ocr", release: "0.22.3" });
    expect(await writeResult(s.db, { kind: "success", claim: s.claim, body })).toBe("replaced");
    expect(await itemExtractionRow(s.pool, s.target)).toMatchObject({
      status: "done", extractor_version: 1, flavor: "ocr", tool_release: "0.22.3", error_code: null, chars: 11, page_count: 3,
      pages_without_text: 2, attempts: 0, claimed_at: null, reextract_requested_at: null,
    });
    expect((await itemSegmentsOf(s.pool, s.target)).map(x => [x.ord, x.number, x.source, x.text])).toEqual([
      [0, 1, "text_layer", "Ledger 😀"], [1, 2, "none", ""], [2, 3, "ocr", "總帳"],
    ]);
    await s.expectBystandersUntouched();
    await s.expectNotCandidate();
  });

  it("the file deleted after the claim: every kind of result returns item_gone and writes nothing", async () => {
    const inputs: Array<(c: Claim) => ResultInput> = [
      c => ({ kind: "success", claim: c, body: successBody([seg(1, "text_layer")]) }),
      c => ({ kind: "final_failure", claim: c, status: "failed", errorCode: "unreadable", version: v(1) }),
      c => ({ kind: "attempt_failed", claim: c, version: v(1) }),
      c => ({ kind: "release", claim: c }),
    ];
    for (const make of inputs) {
      const s = await itemScene();
      await s.pool.query(`delete from space_items where id = $1`, [s.target]);
      expect(await writeResult(s.db, make(s.claim))).toBe("item_gone");
      expect(await itemExtractionRow(s.pool, s.target)).toBeUndefined();
      expect(await itemSegmentsOf(s.pool, s.target)).toEqual([]);
      await s.expectBystandersUntouched();
      await s.expectNotCandidate();
    }
  });

  it("stale claim writes nothing", async () => {
    const s = await itemScene({ status: "pending", attempts: 1 });
    const stale: Claim = { ...s.claim, claimedAt: new Date(s.claim.claimedAt.getTime() - 1) };
    const before = await itemSnapshot(s.pool, [s.target]);
    const inputs = [
      { kind: "success", claim: stale, body: successBody([seg(1, "text_layer")]) },
      { kind: "final_failure", claim: stale, status: "failed", errorCode: "unreadable", version: v(1) },
      { kind: "attempt_failed", claim: stale, version: v(1) },
      { kind: "release", claim: stale },
    ] as const;
    for (const input of inputs) expect(await writeResult(s.db, input)).toBe("stale_claim");
    expect(await itemSnapshot(s.pool, [s.target])).toBe(before);
    await s.expectBystandersUntouched();
    await s.expectNotCandidate();
  });

  it("a worse result keeps the stored segments", async () => {
    const s = await itemScene({ status: "done", pageCount: 2, segments: [{ number: 1, source: "text_layer" }, { number: 2, source: "ocr", text: "recognised" }] });
    const oldSegments = await itemSegmentsOf(s.pool, s.target);
    expect(await writeResult(s.db, { kind: "success", claim: s.claim, body: successBody([seg(1, "text_layer"), seg(2, "none")]) })).toBe("kept");
    expect(await itemSegmentsOf(s.pool, s.target)).toEqual(oldSegments);
    expect(await itemExtractionRow(s.pool, s.target)).toMatchObject({ status: "done", attempts: 0, claimed_at: null, reextract_requested_at: null });
    await s.expectBystandersUntouched();
    await s.expectNotCandidate();
  });

  it("a better result replaces the stored segments", async () => {
    const s = await itemScene({ status: "done", pageCount: 2, segments: [{ number: 1, source: "text_layer" }, { number: 2, source: "none" }] });
    const body = successBody([seg(1, "text_layer"), seg(2, "ocr", "now recognised")], { flavor: "ocr" });
    expect(await writeResult(s.db, { kind: "success", claim: s.claim, body })).toBe("replaced");
    expect((await itemSegmentsOf(s.pool, s.target)).map(x => [x.number, x.source, x.text])).toEqual([[1, "text_layer", "page 1"], [2, "ocr", "now recognised"]]);
    expect(await itemExtractionRow(s.pool, s.target)).toMatchObject({
      status: "done", flavor: "ocr", chars: "page 1".length + "now recognised".length, attempts: 0, claimed_at: null, reextract_requested_at: null,
    });
    await s.expectBystandersUntouched();
    await s.expectNotCandidate();
  });

  it("failure on a done row keeps the old segments and status, records the version and error code", async () => {
    const s = await itemScene({ status: "done", pageCount: 2, segments: [{ number: 1, source: "text_layer", text: "old text" }, { number: 2, source: "none" }] });
    const oldRow = await itemExtractionRow(s.pool, s.target);
    const oldSegments = await itemSegmentsOf(s.pool, s.target);
    expect(await writeResult(s.db, { kind: "final_failure", claim: s.claim, status: "failed", errorCode: "worker_killed", version: v(1, "ocr", "0.23.0") })).toBe("failed_kept");
    expect(await itemExtractionRow(s.pool, s.target)).toMatchObject({
      status: "done", chars: "old text".length, page_count: 2, extracted_at: oldRow!.extracted_at,
      extractor_version: 1, flavor: "ocr", tool_release: "0.23.0", error_code: "worker_killed", attempts: 0, claimed_at: null, reextract_requested_at: null,
    });
    expect(await itemSegmentsOf(s.pool, s.target)).toEqual(oldSegments);
    await s.expectBystandersUntouched();
    await s.expectNotCandidate();
  });

  it("attempt_failed counts up and the third becomes failed / sidecar_error", async () => {
    const s = await itemScene();
    let claim = s.claim;
    for (const n of [1, 2]) {
      expect(await writeResult(s.db, { kind: "attempt_failed", claim, version: v(1) })).toBe("attempt_counted");
      expect(await itemExtractionRow(s.pool, s.target)).toMatchObject({ status: "pending", attempts: n, claimed_at: null, error_code: null });
      await s.expectBystandersUntouched();
      const next = await claimNext(s.db);
      expect(next).toMatchObject({ file: { kind: "item", itemId: s.target }, attempts: n });
      claim = next!;
    }
    expect(await writeResult(s.db, { kind: "attempt_failed", claim, version: v(1, "standard", "0.22.4") })).toBe("failed");
    expect(await itemExtractionRow(s.pool, s.target)).toMatchObject({
      status: "failed", error_code: "sidecar_error", extractor_version: 1, flavor: "standard", tool_release: "0.22.4", attempts: 0, claimed_at: null,
    });
    expect(await itemSegmentsOf(s.pool, s.target)).toEqual([]);
    await s.expectBystandersUntouched();
    await s.expectNotCandidate();
  });
});
