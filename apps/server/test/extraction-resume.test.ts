import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ExtractorHealth, ExtractSegment, ExtractSuccess } from "../src/extraction/contract.js";
import { copyExtractionsInTx } from "../src/extraction/tx/copy.js";
import { uploadFilePath } from "../src/uploads/service.js";
import {
  candidateParams, claimNext, extractionRow, extractionScene, insertLibraryFile, insertUpload, itemExtractionRow, itemSegmentsOf, itemSnapshot, pdfOfSize, seedExtraction,
  seedItemExtraction, seg, segmentsOf, snapshot, successBody, writeResult, type ExtractionSceneOptions, type SeedRow,
} from "./extraction-helpers.js";
import { loadExample } from "./helpers/fake-extractor.js";

type Source = "item" | "upload";
type Page = { layer: string } | { scan: string };
interface Go {
  /** How many scanned pages this go has time for. */
  pages?: number;
  /** Scanned pages whose recognition fails. */
  failing?: readonly number[];
  /** The worker is stopped for memory after its last page. */
  stopped?: boolean;
  /** The worker is stopped before it has looked at this page: it and the ones after it are missing from the answer. */
  stoppedBefore?: number;
  extractorVersion?: number;
  flavor?: "standard" | "ocr";
  /** Answers with every page, whatever `from_page` says. */
  ignoresFromPage?: boolean;
}

/** Answers as the interface describes it: text layers of all pages asked for first, then recognition page by page, all within one text limit. */
function answerFor(doc: readonly Page[], query: URLSearchParams, go: Go): ExtractSuccess {
  const from = go.ignoresFromPage ? 1 : Number(query.get("from_page") ?? 1);
  const maxPages = Number(query.get("max_pages"));
  let left = Number(query.get("max_chars"));
  let time = go.pages ?? Infinity;
  const segments: ExtractSegment[] = [];
  let truncated: ExtractSuccess["truncated"] = doc.length > maxPages ? { reason: "max_pages", at: { kind: "page", number: maxPages + 1 } } : null;
  const cutAt = (reason: "max_chars" | "time", number: number) => { truncated = { reason, at: { kind: "page", number } }; };
  let partial = false;
  const take = (s: ExtractSegment, source: ExtractSegment["source"], text: string): boolean => {
    s.source = source;
    s.text = text.slice(0, left);
    const cut = text.length > left;
    left -= s.text.length;
    if (cut) cutAt("max_chars", s.number);
    return cut;
  };
  let stop = false;
  for (let n = from; n <= Math.min(doc.length, maxPages) && !stop; n++) {
    if (n === go.stoppedBefore) {
      partial = true;
      break;
    }
    const page = doc[n - 1]!;
    const s = seg(n, "none");
    segments.push(s);
    if ("layer" in page) stop = take(s, "text_layer", page.layer);
  }
  if (query.get("ocr") === "auto") {
    for (const s of segments) {
      if (stop || s.source !== "none") continue;
      if (left <= 0 || time <= 0) {
        if (go.stopped) {
          partial = true;
          truncated = null;
        } else cutAt(left <= 0 ? "max_chars" : "time", s.number);
        break;
      }
      time--;
      if (go.failing?.includes(s.number)) partial = true;
      else stop = take(s, "ocr", (doc[s.number - 1] as { scan: string }).scan);
    }
  }
  return successBody(segments, {
    status: partial || truncated !== null ? "partial" : "done",
    page_count: doc.length,
    truncated,
    pages_without_text: segments.filter(s => "scan" in doc[s.number - 1]!).map(s => s.number),
    extractorVersion: go.extractorVersion,
    flavor: go.flavor ?? "ocr",
  });
}

const SCAN: Page[] = Array.from({ length: 10 }, (_, i) => ({ scan: `scanned ${i + 1}` }));
const SCAN14: Page[] = Array.from({ length: 14 }, (_, i) => ({ scan: `scanned ${i + 1}` }));
const MIXED: Page[] = SCAN.map((p, i) => ([1, 5, 8].includes(i) ? { layer: `layer ${i + 1}` } : p));

async function scene(source: Source, doc: readonly Page[] = SCAN, opts: ExtractionSceneOptions = {}) {
  const s = await extractionScene({ health: loadExample("health.ocr") as ExtractorHealth, ...opts });
  await s.service.health()!.checkNow();
  const bytes = pdfOfSize(1_234);
  const file = async (row?: SeedRow) => {
    const id = source === "item" ? await insertLibraryFile(s.db, { ownerId: s.alice.id }) : await insertUpload(s.db, s.note.id, s.alice.id);
    writeFileSync(uploadFilePath(s.uploadsDir, id), bytes);
    if (row) await (source === "item" ? seedItemExtraction : seedExtraction)(s.db, id, row);
    return id;
  };
  const rowOf = (id: string) => (source === "item" ? itemExtractionRow : extractionRow)(s.pool, id);
  const segs = (id: string) => (source === "item" ? itemSegmentsOf : segmentsOf)(s.pool, id);
  const snap = (id: string) => (source === "item" ? itemSnapshot : snapshot)(s.pool, [id]);
  const text = async (id: string) => (await segs(id)).map(x => [x.ord, x.number, x.source, x.text]);
  const read = async (go: Go, times = 1) => {
    const before = s.extractRequests().length;
    for (let i = 0; i < times; i++) s.fake.enqueue({ answer: q => answerFor(doc, q, go) });
    const summary = await s.service.runRound();
    const query = s.extractRequests()[before]?.query;
    return { summary, sent: s.extractRequests().length - before, fromPage: query?.get("from_page") ?? null, maxChars: Number(query?.get("max_chars")) };
  };
  const retry = async (id: string) => {
    const url = source === "item" ? `/api/space-items/${id}/text-retry` : `/api/uploads/${id}/text-retry`;
    const res = await s.app.inject({ method: "POST", url, cookies: s.cookies });
    expect(res.statusCode, res.body).toBe(200);
  };
  const again = async (id: string, go: Go) => {
    await retry(id);
    return read(go);
  };
  const limit = (patch: Parameters<typeof s.siteLimits.update>[1]) => s.siteLimits.update(s.alice.id, patch);
  return { ...s, file, rowOf, segs, snap, text, read, retry, again, limit };
}

/** What two reads of one file must agree on; the times differ. */
const RESULT = ["status", "extractor_version", "flavor", "error_code", "chars", "page_count", "pages_without_text", "truncated_reason"] as const;
const resultOf = (row: Record<string, unknown> | undefined) => Object.fromEntries(RESULT.map(k => [k, row?.[k]]));

describe.each(["item", "upload"] as const)("going on with a scan that was cut short, %s", source => {
  it.each([["a scan", SCAN], ["a scan with text layers in between", MIXED]])("%s read in three goes equals one read at once", async (_name, doc) => {
    const s = await scene(source, doc);
    const whole = await s.file();
    expect(await s.read({})).toMatchObject({ sent: 1, fromPage: null });
    const id = await s.file();
    expect(await s.read({ pages: 3 })).toMatchObject({ sent: 1, fromPage: null });
    expect(await s.rowOf(id)).toMatchObject({ status: "partial", truncated_reason: "time" });
    const pagesRead = async () => (await s.segs(id)).filter(x => x.source === "ocr").length;

    const seen: Array<string | null> = [];
    for (const read of [3, 6]) {
      expect(await pagesRead()).toBe(read);
      seen.push((await s.again(id, { pages: read === 3 ? 3 : 9 })).fromPage);
    }
    const scans = doc.flatMap((p, i) => ("scan" in p ? [String(i + 1)] : []));
    expect(seen).toEqual([scans[3], scans[6]]);
    expect(await s.text(id)).toEqual(await s.text(whole));
    expect(resultOf(await s.rowOf(id))).toEqual(resultOf(await s.rowOf(whole)));
    expect(await s.rowOf(id)).toMatchObject({ status: "done", claimed_at: null, reextract_requested_at: null });
  });

  it("the pages before the first one asked for aren't touched, also when the answer has them", async () => {
    const s = await scene(source);
    const id = await s.file({
      status: "partial", truncatedReason: "time", pageCount: 10, pagesWithoutText: 10, flavor: "ocr",
      segments: SCAN.map((_, i) => (i < 3 ? { number: i + 1, source: "ocr", text: `stored 😀 ${i + 1}` } : { number: i + 1, source: "none" })),
    });
    const before = (await s.segs(id)).slice(0, 3);
    const limit = (await s.again(id, { ignoresFromPage: true })).maxChars;
    expect(limit).toBe(s.siteLimits.get("extractTextMaxChars") - 3 * "stored 😀 1".length);
    const after = await s.segs(id);
    expect(after.slice(0, 3)).toEqual(before);
    expect(after.map(x => x.ord)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(after.slice(3).map(x => x.text)).toEqual(SCAN.slice(3).map(p => (p as { scan: string }).scan));
    expect(await s.rowOf(id)).toMatchObject({ status: "done", pages_without_text: 10, chars: after.reduce((n, x) => n + x.text.length, 0) });
  });

  it("cut by the page limit: goes on after the last stored page once the limit is raised", async () => {
    const s = await scene(source, SCAN14);
    await s.limit({ extractMaxPages: 10 });
    const id = await s.file();
    await s.read({ pages: 9 });
    expect((await s.again(id, {})).fromPage).toBe("10");
    expect(await s.rowOf(id)).toMatchObject({ status: "partial", truncated_reason: "max_pages" });
    await s.limit({ extractMaxPages: 1_000 });
    expect((await s.again(id, {})).fromPage).toBe("11");
    expect((await s.text(id)).map(x => x[3])).toEqual(SCAN14.map(p => (p as { scan: string }).scan));
    expect(await s.rowOf(id)).toMatchObject({ status: "done", truncated_reason: null });
  });

  it("cut by the text limit: the page that was cut is read again, with what is left of the limit", async () => {
    const LONG: Page[] = SCAN.map((_, i) => ({ scan: String(i).repeat(20_000) }));
    const s = await scene(source, LONG);
    await s.limit({ extractTextMaxChars: 70_000 });
    const id = await s.file();
    await s.read({});
    expect(await s.rowOf(id)).toMatchObject({ status: "partial", truncated_reason: "max_chars", chars: 70_000 });
    expect((await s.segs(id))[3]!.text).toHaveLength(10_000);
    const cut = await s.snap(id);

    // Under the same limit nothing can be gained, and nothing may be lost.
    expect(await s.again(id, {})).toMatchObject({ fromPage: "4", maxChars: 10_000 });
    expect(await s.segs(id)).toEqual(JSON.parse(cut)[0].segments);

    await s.limit({ extractTextMaxChars: 130_000 });
    expect(await s.again(id, {})).toMatchObject({ fromPage: "4", maxChars: 70_000 });
    expect((await s.segs(id)).map(x => x.text.length)).toEqual([20_000, 20_000, 20_000, 20_000, 20_000, 20_000, 10_000, 0, 0, 0]);
    expect(await s.rowOf(id)).toMatchObject({ truncated_reason: "max_chars", chars: 130_000 });

    // The stored text alone fills a limit lowered since, so the file is read as a whole, and the shorter result isn't taken.
    const full = await s.segs(id);
    await s.limit({ extractTextMaxChars: 120_000 });
    expect(await s.again(id, {})).toMatchObject({ fromPage: null, maxChars: 120_000 });
    expect(await s.segs(id)).toEqual(full);
    expect(await s.rowOf(id)).toMatchObject({ status: "partial", truncated_reason: "max_chars", chars: 130_000, reextract_requested_at: null });
  });

  it("page limit lowered below the next page: read from page 1, and the stored text stays", async () => {
    const s = await scene(source, SCAN14);
    const id = await s.file();
    await s.read({ pages: 12 });
    const before = await s.segs(id);
    await s.limit({ extractMaxPages: 10 });
    expect((await s.again(id, {})).fromPage).toBeNull();
    expect(await s.segs(id)).toEqual(before);
    expect(await s.rowOf(id)).toMatchObject({ status: "partial", truncated_reason: "time" });
  });

  it("read from page 1: not offered, no recognition, another version, no page recognised yet", async () => {
    const s = await scene(source);
    const capabilities = s.fake.health.capabilities;
    const check = () => s.service.health()!.checkNow();
    const cases: Array<[string, () => Promise<unknown>, () => Promise<unknown>]> = [
      ["not offered", async () => { s.fake.health.capabilities = { ...capabilities, resume: undefined }; await check(); }, async () => { s.fake.health.capabilities = capabilities; await check(); }],
      ["offered as false", async () => { s.fake.health.capabilities = { ...capabilities, resume: false }; await check(); }, async () => { s.fake.health.capabilities = capabilities; await check(); }],
      ["the image without recognition", async () => { s.fake.health.capabilities = { ...capabilities, ocr: false }; await check(); }, async () => { s.fake.health.capabilities = capabilities; await check(); }],
      ["recognition turned off", () => s.pool.query(`update site_settings set attachment_ocr_mode = 'off'`), () => s.pool.query(`update site_settings set attachment_ocr_mode = 'sidecar'`)],
    ];
    for (const [name, change, undo] of cases) {
      const id = await s.file();
      await s.read({ pages: 4 });
      const before = await s.segs(id);
      await change();
      expect((await s.again(id, { pages: 2 })).fromPage, name).toBeNull();
      expect(await s.segs(id), name).toEqual(before);
      await undo();
    }

    const unrecognised = await s.file();
    await s.read({ pages: 0 });
    expect(await s.rowOf(unrecognised)).toMatchObject({ status: "partial", truncated_reason: "time" });
    expect((await s.again(unrecognised, { pages: 2 })).fromPage).toBeNull();

    s.fake.health.tool.extractor_version = 2;
    await check();
    const old = s.extractRequests().length;
    await s.read({ extractorVersion: 2 }, 10);
    expect(s.extractRequests().slice(old).map(r => r.query.get("from_page"))).toEqual(Array(5).fill(null));
  });

  it("a page that failed before the cut: read in part, one page not recognised, and the next retry starts from page 1", async () => {
    const s = await scene(source);
    const id = await s.file();
    await s.read({ pages: 6, failing: [5] });
    expect((await s.again(id, {})).fromPage).toBe("7");
    expect(await s.rowOf(id)).toMatchObject({ status: "partial", truncated_reason: null, pages_without_text: 10 });
    expect((await s.segs(id)).filter(x => x.source === "none").map(x => x.number)).toEqual([5]);
    const url = source === "item" ? "/api/spaces/me/items?kind=file" : `/api/notes/${s.note.id}/file-text-states?ids=${id}`;
    const body = (await s.app.inject({ method: "GET", url, cookies: s.cookies })).json();
    expect((body.items ?? body.files)[0].textState).toEqual({ state: "partial", reason: "unrecognized", readPages: 10, pageCount: 10, unrecognizedPages: 1 });
    expect((await s.again(id, {})).fromPage).toBeNull();
    expect(await s.rowOf(id)).toMatchObject({ status: "done" });
  });

  it("Recognise scanned pages again goes on too", async () => {
    const s = await scene(source);
    const id = await s.file();
    await s.read({ pages: 4 });
    await s.pool.query(`update users set is_admin = true where id = $1`, [s.alice.id]);
    const res = await s.app.inject({ method: "POST", url: "/api/admin/extraction/rerecognize", cookies: s.cookies });
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(await s.read({})).toMatchObject({ sent: 1, fromPage: "5" });
    expect(await s.rowOf(id)).toMatchObject({ status: "done" });
  });

  it("a worker stopped during recognition: the pages it read are kept, and the next retry goes on and finishes", async () => {
    const s = await scene(source, MIXED);
    const whole = await s.file();
    await s.read({});
    const id = await s.file();
    await s.read({ pages: 3 });
    expect((await s.again(id, { pages: 2, stopped: true })).fromPage).toBe("5");
    expect(await s.rowOf(id)).toMatchObject({ status: "partial", truncated_reason: null });
    expect((await s.segs(id)).map(x => x.source)).toEqual(["ocr", "text_layer", "ocr", "ocr", "ocr", "text_layer", "ocr", "none", "text_layer", "none"]);

    expect((await s.again(id, {})).fromPage).toBe("8");
    expect(await s.text(id)).toEqual(await s.text(whole));
    expect(resultOf(await s.rowOf(id))).toEqual(resultOf(await s.rowOf(whole)));
  });

  it("read to its end, the last pages failed: a retry reads only those", async () => {
    const s = await scene(source);
    const id = await s.file();
    await s.read({ failing: [9, 10] });
    expect(await s.rowOf(id)).toMatchObject({ status: "partial", truncated_reason: null });
    expect((await s.again(id, { failing: [10] })).fromPage).toBe("9");
    expect(await s.rowOf(id)).toMatchObject({ status: "partial", truncated_reason: null });
    expect((await s.again(id, {})).fromPage).toBe("10");
    expect(await s.rowOf(id)).toMatchObject({ status: "done" });
    expect((await s.text(id)).map(x => x[3])).toEqual(SCAN.map(p => (p as { scan: string }).scan));
  });

  it("read to its end, the last page blank and an earlier one failed: every retry reads the earlier one again", async () => {
    const s = await scene(source, [...SCAN.slice(0, 9), { scan: "" }]);
    const id = await s.file();
    await s.read({ failing: [5] });
    expect((await s.segs(id)).at(-1)).toMatchObject({ number: 10, source: "ocr", text: "" });
    expect((await s.again(id, { failing: [5] })).fromPage).toBeNull();
    expect((await s.segs(id))[4]).toMatchObject({ number: 5, source: "none" });
    expect((await s.again(id, {})).fromPage).toBeNull();
    expect((await s.segs(id))[4]).toMatchObject({ number: 5, source: "ocr", text: "scanned 5" });
    expect(await s.rowOf(id)).toMatchObject({ status: "done" });
  });

  it("a worker stopped with pages left out: the next retry goes on after them and finishes", async () => {
    const s = await scene(source, MIXED);
    const whole = await s.file();
    await s.read({});
    const id = await s.file();
    await s.read({ stoppedBefore: 5 });
    expect(await s.rowOf(id)).toMatchObject({ status: "partial", truncated_reason: null, page_count: 10 });
    expect(await s.segs(id)).toHaveLength(4);
    expect((await s.again(id, {})).fromPage).toBe("5");
    expect(await s.text(id)).toEqual(await s.text(whole));
    expect(resultOf(await s.rowOf(id))).toEqual(resultOf(await s.rowOf(whole)));
  });

  it("stopped again at the same page: everything stored stays, and it is read again only when asked", async () => {
    const s = await scene(source);
    const id = await s.file();
    await s.read({ stoppedBefore: 5 });
    const before = await s.segs(id);
    const killed = { json: { status: 422, body: { ...(loadExample("error.422") as object), tool: s.fake.health.tool, error: { code: "worker_killed", message: "fake" } } } };
    for (const behavior of [{ answer: (q: URLSearchParams) => answerFor(SCAN, q, { stoppedBefore: 5 }) }, killed]) {
      await s.retry(id);
      s.fake.enqueue(behavior);
      expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "empty" });
      expect(s.extractRequests().at(-1)!.query.get("from_page")).toBe("5");
      expect(await s.segs(id)).toEqual(before);
      expect(await s.rowOf(id)).toMatchObject({ status: "partial", truncated_reason: null, chars: 4 * "scanned 1".length, reextract_requested_at: null, claimed_at: null });
      expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });
    }
    expect(s.extractRequests()).toHaveLength(3);
    expect((await s.again(id, {})).fromPage).toBe("5");
    expect(await s.rowOf(id)).toMatchObject({ status: "done", error_code: null });
  });

  it("an answer that lost a page with text from the first one asked for on leaves everything as it was", async () => {
    const s = await scene(source, MIXED);
    const id = await s.file();
    await s.read({ pages: 3 });
    const before = await s.segs(id);
    await s.retry(id);
    s.fake.enqueue({
      json: { status: 200, body: successBody([seg(5, "ocr"), seg(6, "text_layer")], { flavor: "ocr", status: "partial", page_count: 10, truncated: { reason: "time", at: { kind: "page", number: 7 } } }) },
    });
    await s.service.runRound();
    expect(await s.segs(id)).toEqual(before);
    expect(await s.rowOf(id)).toMatchObject({ status: "partial", truncated_reason: "time", reextract_requested_at: null });
    expect((await s.again(id, {})).fromPage).toBe("5");
  });

  it("failures in the second go keep the text, and the next retry still goes on", async () => {
    const s = await scene(source);
    const id = await s.file();
    await s.read({ pages: 4 });
    const before = await s.segs(id);
    await s.retry(id);
    for (let i = 0; i < 3; i++) {
      s.fake.enqueue({ destroyAfterBody: true });
      await s.service.runRound();
      await s.service.health()!.checkNow();
    }
    expect(s.extractRequests().slice(1).map(r => r.query.get("from_page"))).toEqual(["5", "5", "5"]);
    expect(await s.segs(id)).toEqual(before);
    expect(await s.rowOf(id)).toMatchObject({ status: "partial", truncated_reason: "time", error_code: "sidecar_error" });

    await s.retry(id);
    s.fake.enqueue({ json: { status: 422, body: { ...(loadExample("error.422") as object), tool: s.fake.health.tool } } });
    await s.service.runRound();
    expect(await s.segs(id)).toEqual(before);
    expect((await s.again(id, {})).fromPage).toBe("5");
    expect(await s.rowOf(id)).toMatchObject({ status: "done", error_code: null });
  });

  it("the extractor changed between the health answer and the result: nothing is joined, the file is tried again", async () => {
    for (const changed of [{ extractorVersion: 2 }, { flavor: "standard" }] as const) {
      const s = await scene(source);
      const id = await s.file();
      await s.read({ pages: 4 });
      const before = await s.segs(id);
      const go = await s.again(id, changed);
      expect(go).toMatchObject({ fromPage: "5", summary: { endedBy: "tool_changed" } });
      expect(await s.segs(id)).toEqual(before);
      expect(await s.rowOf(id)).toMatchObject({ status: "partial", extractor_version: 1, truncated_reason: "time", attempts: 1, claimed_at: null });
      expect((await s.rowOf(id))!.reextract_requested_at).not.toBeNull();
    }
  });

  it("a new extractor version that gets less far in one go doesn't take the place of a scan read in several", async () => {
    const s = await scene(source);
    const done = await s.file();
    await s.read({ pages: 4 });
    await s.again(done, {});
    const cut = await s.file();
    await s.read({ pages: 4 });
    await s.again(cut, { pages: 4 });
    const before = [await s.segs(done), await s.segs(cut)];
    s.fake.health.tool.extractor_version = 2;
    await s.service.health()!.checkNow();
    expect((await s.read({ pages: 4, extractorVersion: 2 }, 2)).sent).toBe(2);
    expect([await s.segs(done), await s.segs(cut)]).toEqual(before);
    expect(await s.rowOf(done)).toMatchObject({ status: "done", extractor_version: 2, claimed_at: null });
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });
    expect((await s.again(cut, { extractorVersion: 2 })).fromPage).toBe("9");
    expect(await s.rowOf(cut)).toMatchObject({ status: "done" });
  });

  it("a claim taken over meanwhile: the late result writes nothing", async () => {
    const s = await scene(source);
    const id = await s.file();
    await s.read({ pages: 4 });
    await s.retry(id);
    const claim = (await claimNext(s.db))!;
    expect(claim.resume).toEqual({ fromPage: 5, charsBefore: 4 * "scanned 1".length });
    const newer = (await claimNext(s.db, candidateParams({ abandonAfterMs: -1_000 })))!;
    const before = await s.snap(id);
    const body = successBody([5, 6, 7, 8, 9, 10].map(n => seg(n, "ocr")), { flavor: "ocr", page_count: 10 });
    expect(await writeResult(s.db, { kind: "success", claim, body, fromPage: 5 })).toBe("stale_claim");
    expect(await s.snap(id)).toBe(before);
    expect(await writeResult(s.db, { kind: "success", claim: newer, body, fromPage: 5 })).toBe("replaced");
    expect(await s.segs(id)).toHaveLength(10);
  });
});

it("a copy of a partly read attachment goes on by itself, and the source stays as it is", async () => {
  const s = await scene("upload");
  const id = await s.file();
  await s.read({ pages: 4 });
  const source = await s.snap(id);
  const copy = await s.file();
  await s.db.transaction(tx => copyExtractionsInTx(tx, new Map([[id, copy]])));
  expect(await s.segs(copy)).toEqual(await s.segs(id));
  expect((await s.again(copy, {})).fromPage).toBe("5");
  expect(await s.rowOf(copy)).toMatchObject({ status: "done" });
  expect(await s.segs(copy)).toHaveLength(10);
  expect(await s.snap(id)).toBe(source);
});
