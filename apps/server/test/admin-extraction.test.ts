import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it } from "vitest";
import type { ExtractionStatusDto } from "@knotebook/shared";
import * as schema from "../src/db/schema.js";
import type { ExtractorHealth } from "../src/extraction/contract.js";
import { queueRerecognizeInTx } from "../src/extraction/tx/rerecognize.js";
import {
  DOCX, extractionRow, extractionScene, insertLibraryFile, insertUpload, itemExtractionRow, itemSnapshot, pdfOfSize, PDF, seedExtraction, seedItemExtraction, seg,
  segmentsOf, snapshot, successBody, type ExtractionSceneOptions, type SeedSegment,
} from "./extraction-helpers.js";
import { captureLogs, expectAdminOnly } from "./helpers/admin-auth.js";
import { loadExample } from "./helpers/fake-extractor.js";
import { cookieOf, seedNote, seedUser } from "./group-helpers.js";

const URL_ = "/api/admin/extraction";
const RERECOGNIZE_URL = "/api/admin/extraction/rerecognize";
const ocrHealth = () => loadExample("health.ocr") as ExtractorHealth;
const standardHealth = () => loadExample("health.standard") as ExtractorHealth;
// Past the default extractTimeoutMs (600 s), the 60 s grace and the 12.8 s for sending 128 MiB.
const ABANDONED_SECONDS = 700;

async function scene(opts: ExtractionSceneOptions = {}) {
  const s = await extractionScene(opts);
  const admin = await seedUser(s.db, { isAdmin: true });
  const adminCookies = await cookieOf(admin.id);
  const get = async () => {
    const res = await s.app.inject({ method: "GET", url: URL_, cookies: adminCookies });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as ExtractionStatusDto;
  };
  const patch = (payload: unknown) => s.app.inject({ method: "PATCH", url: URL_, cookies: adminCookies, payload: payload as object });
  const rerecognize = () => s.app.inject({ method: "POST", url: RERECOGNIZE_URL, cookies: adminCookies });
  /** An upload with a settled row, without a stored file: enough for counts and flags. */
  const settled = async (noteId: string, segments: readonly SeedSegment[], row: Partial<Parameters<typeof seedExtraction>[2]> = {}) => {
    const id = await insertUpload(s.db, noteId, s.alice.id);
    await seedExtraction(s.db, id, { status: "done", segments, ...row });
    return id;
  };
  const claim = (uploadId: string, secondsAgo: number) =>
    s.pool.query(`update attachment_extractions set claimed_at = now() - $2::int * interval '1 second' where upload_id = $1`, [uploadId, secondsAgo]);
  const trash = (noteId: string) => s.pool.query(`update notes set deleted_at = now() where id = $1`, [noteId]);
  const restore = (noteId: string) => s.pool.query(`update notes set deleted_at = null where id = $1`, [noteId]);
  const flagged = async (uploadId: string) => (await extractionRow(s.pool, uploadId))!.reextract_requested_at !== null;
  return { ...s, admin, adminCookies, get, patch, rerecognize, settled, claim, trash, restore, flagged };
}

const SCANNED: SeedSegment[] = [{ number: 1, source: "text_layer" }, { number: 2, source: "none" }];

describe("admin extraction API: access", () => {
  it("non-admin gets 403 on all three routes", async () => {
    const s = await scene({ health: ocrHealth() });
    await s.service.health()!.checkNow();
    const id = await s.settled(s.note.id, SCANNED);
    await expectAdminOnly(s.app, s.db, "GET", URL_);
    await expectAdminOnly(s.app, s.db, "PATCH", URL_, { ocrMode: "off" });
    await expectAdminOnly(s.app, s.db, "POST", RERECOGNIZE_URL);
    expect(await s.flagged(id)).toBe(false);
    expect((await s.get()).ocrMode).toBe("sidecar");
  });
});

describe("admin extraction API: status", () => {
  it("not configured: GET returns not_configured, sidecar null", async () => {
    const s = await scene({ configured: false });
    await s.settled(s.note.id, SCANNED);
    await insertUpload(s.db, s.note.id, s.alice.id);
    expect(await s.get()).toEqual({
      status: "not_configured",
      checkedAt: null,
      sidecar: null,
      ocrMode: "sidecar",
      effectiveOcr: "off",
      counts: { pending: 0, done: 1, partial: 0, failed: 0, unsupported: 0 },
      rerecognize: { eligible: 1, queued: 0 },
    });
    const res = await s.rerecognize();
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.code).toBe("ocr_unavailable");
    expect(s.fake.requests).toHaveLength(0);
  });

  it("GET returns status, sidecar, ocrMode, effectiveOcr and counts; pending includes candidates without a row", async () => {
    const s = await scene({ health: ocrHealth() });
    await s.service.health()!.checkNow();
    const n = s.note.id;
    const u = (mime: string) => insertUpload(s.db, n, s.alice.id, { mime });
    await s.settled(n, SCANNED);
    await s.settled(n, [{ number: 1, source: "text_layer" }], { status: "partial", truncatedReason: "time" });
    await seedExtraction(s.db, await u(PDF), { status: "failed", errorCode: "encrypted" });
    await seedExtraction(s.db, await u(DOCX), { status: "unsupported", errorCode: "unsupported_type" });
    await seedExtraction(s.db, await u(PDF), { status: "pending" });
    // A pending row stays counted as pending even when the extractor no longer lists its format.
    await seedExtraction(s.db, await u("image/png"), { status: "pending" });
    await u(PDF);
    await u("text/plain; charset=utf-8");
    await u(DOCX);
    // Not in scope, so never counted while they have no row.
    await u("image/png");
    await u("text/plain");
    await u("application/msword");

    const body = await s.get();
    expect(body).toEqual({
      status: "connected",
      checkedAt: s.timers.now().toISOString(),
      sidecar: { release: "0.22.0", extractorVersion: 1, flavor: "ocr", ocr: true, render: true, formats: ocrHealth().capabilities.formats, maxBodyBytes: 4_294_967_296 },
      ocrMode: "sidecar",
      effectiveOcr: "sidecar",
      counts: { pending: 5, done: 1, partial: 1, failed: 1, unsupported: 1 },
      rerecognize: { eligible: 1, queued: 0 },
    });
  });

  it("the standard image reports effectiveOcr off; an unreachable extractor keeps the last sidecar details", async () => {
    const s = await scene({ health: standardHealth() });
    await s.service.health()!.checkNow();
    const connected = await s.get();
    expect(connected).toMatchObject({ status: "connected", effectiveOcr: "off", sidecar: { flavor: "standard", ocr: false } });

    await s.fake.close();
    await s.service.health()!.checkNow();
    const down = await s.get();
    expect(down.status).toBe("unreachable");
    expect(down.checkedAt).not.toBeNull();
    expect(down.sidecar).toEqual(connected.sidecar);
  });

  it("counts leave out notes in the trash", async () => {
    const s = await scene({ health: ocrHealth() });
    await s.service.health()!.checkNow();
    const binned = await seedNote(s.db, { ownerId: s.alice.id });
    const kept = s.note.id;
    for (const noteId of [binned.id, kept]) {
      await s.settled(noteId, [{ number: 1, source: "text_layer" }]);
      await s.settled(noteId, SCANNED);
      await s.settled(noteId, SCANNED, { reextract: true });
      await insertUpload(s.db, noteId, s.alice.id);
    }
    const both = { counts: { pending: 2, done: 6, partial: 0, failed: 0, unsupported: 0 }, rerecognize: { eligible: 2, queued: 2 } };
    const one = { counts: { pending: 1, done: 3, partial: 0, failed: 0, unsupported: 0 }, rerecognize: { eligible: 1, queued: 1 } };
    expect(await s.get()).toMatchObject(both);
    await s.trash(binned.id);
    expect(await s.get()).toMatchObject(one);
    await s.restore(binned.id);
    expect(await s.get()).toMatchObject(both);
  });

  it("before any health check: unreachable, checkedAt null, pending counts only existing rows", async () => {
    const s = await scene({ health: ocrHealth() });
    await seedExtraction(s.db, await insertUpload(s.db, s.note.id, s.alice.id), { status: "pending" });
    await insertUpload(s.db, s.note.id, s.alice.id);
    const body = await s.get();
    expect(body).toMatchObject({ status: "unreachable", checkedAt: null, sidecar: null, effectiveOcr: "off" });
    expect(body.counts.pending).toBe(1);
    expect((await s.rerecognize()).statusCode).toBe(409);
  });
});

describe("admin extraction API: OCR mode", () => {
  it("PATCH ocrMode persists; model and unknown values are 400 invalid_body", async () => {
    const s = await scene({ health: ocrHealth() });
    await s.service.health()!.checkNow();
    const stored = async () => (await s.pool.query(`select attachment_ocr_mode from site_settings`)).rows[0].attachment_ocr_mode as string;

    const off = await s.patch({ ocrMode: "off" });
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json()).toEqual({ ...(await s.get()), ocrMode: "off", effectiveOcr: "off" });
    expect(await stored()).toBe("off");

    for (const body of [{ ocrMode: "model" }, { ocrMode: "auto" }, { ocrMode: null }, {}, { ocrMode: "sidecar", extra: 1 }, { ocrMode: ["sidecar"] }]) {
      const res = await s.patch(body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json().error.code).toBe("invalid_body");
      expect(await stored()).toBe("off");
    }

    const on = await s.patch({ ocrMode: "sidecar" });
    expect(on.statusCode, on.body).toBe(200);
    expect(on.json()).toMatchObject({ ocrMode: "sidecar", effectiveOcr: "sidecar" });
    expect(await stored()).toBe("sidecar");
  });

  it("a stored model mode is reported as is and gives no OCR", async () => {
    const s = await scene({ health: ocrHealth() });
    await s.service.health()!.checkNow();
    await s.pool.query(`update site_settings set attachment_ocr_mode = 'model'`);
    expect(await s.get()).toMatchObject({ ocrMode: "model", effectiveOcr: "off" });
  });
});

describe("admin extraction API: recognise scanned pages again", () => {
  it("rerecognize queues only rows with unrecognised pages", async () => {
    const logs = captureLogs();
    const s = await scene({ health: ocrHealth(), logger: logs.options.logger });
    await s.service.health()!.checkNow();
    const binned = await seedNote(s.db, { ownerId: s.alice.id });
    const n = s.note.id;

    const doneScanned = await s.settled(n, SCANNED);
    const partialScanned = await s.settled(n, SCANNED, { status: "partial", truncatedReason: "time" });
    const abandoned = await s.settled(n, SCANNED);
    await s.claim(abandoned, ABANDONED_SECONDS);
    const bystanders = [
      await s.settled(n, [{ number: 1, source: "text_layer" }, { number: 2, source: "text_layer" }]),
      await s.settled(n, [{ number: 1, source: "text_layer" }, { number: 2, source: "ocr" }], { flavor: "ocr" }),
      await s.settled(n, SCANNED, { status: "pending" }),
      await s.settled(n, SCANNED),
      await s.settled(binned.id, SCANNED),
      await s.settled(n, SCANNED, { reextract: true }),
    ];
    const [, , pending, inProgress, inTrash, alreadyQueued] = bystanders;
    await s.claim(inProgress!, 10);
    await s.trash(binned.id);
    const before = await snapshot(s.pool, bystanders);
    expect((await s.get()).rerecognize).toEqual({ eligible: 3, queued: 1 });

    const res = await s.rerecognize();
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ queued: 3 });
    for (const id of [doneScanned, partialScanned, abandoned]) expect(await s.flagged(id), id).toBe(true);
    expect(await snapshot(s.pool, bystanders)).toBe(before);
    expect(await s.flagged(alreadyQueued!)).toBe(true);
    expect(await s.flagged(pending!)).toBe(false);
    expect(await s.flagged(inTrash!)).toBe(false);
    expect((await s.get()).rerecognize).toEqual({ eligible: 0, queued: 4 });
    expect(logs.lines.find(l => l.msg?.includes("recognise"))?.obj).toEqual({ userId: s.admin.id, queued: 3 });

    await s.restore(binned.id);
    expect((await s.get()).rerecognize).toEqual({ eligible: 1, queued: 4 });
  });

  it("a claim counts as abandoned only after the time limit plus the grace", async () => {
    const s = await scene({ health: ocrHealth() });
    await s.service.health()!.checkNow();
    const withinGrace = await s.settled(s.note.id, SCANNED);
    const pastGrace = await s.settled(s.note.id, SCANNED);
    // The default extractTimeoutMs is 600 s and the default size limit 128 MiB, so a claim is abandoned after 672.8 s.
    await s.claim(withinGrace, 630);
    await s.claim(pastGrace, 690);
    expect((await s.get()).rerecognize).toEqual({ eligible: 1, queued: 0 });
    expect((await s.rerecognize()).json()).toEqual({ queued: 1 });
    expect(await s.flagged(withinGrace)).toBe(false);
    expect(await s.flagged(pastGrace)).toBe(true);
  });

  it("a claim is given the time to send the largest file allowed, which the extractor's own limit can lower", async () => {
    const s = await scene({ health: ocrHealth() });
    await s.siteLimits.update(s.admin.id, { extractFileMaxMib: 4_096 });
    await s.service.health()!.checkNow();
    await s.claim(await s.settled(s.note.id, SCANNED), 1_040);
    // 600 s + 60 s + 409.6 s for 4 GiB.
    expect((await s.get()).rerecognize).toEqual({ eligible: 0, queued: 0 });
    expect((await s.rerecognize()).json()).toEqual({ queued: 0 });
    s.fake.health.limits.max_body_bytes = 16_777_216;
    await s.service.health()!.checkNow();
    expect((await s.get()).sidecar!.maxBodyBytes).toBe(16_777_216);
    expect((await s.get()).rerecognize).toEqual({ eligible: 1, queued: 0 });
    expect((await s.rerecognize()).json()).toEqual({ queued: 1 });
  });

  it("rerecognize returns 409 ocr_unavailable when OCR is off or the image has none, and queues nothing", async () => {
    const s = await scene({ health: standardHealth() });
    await s.service.health()!.checkNow();
    const id = await s.settled(s.note.id, SCANNED);
    const expect409 = async () => {
      const res = await s.rerecognize();
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error.code).toBe("ocr_unavailable");
      expect(await s.flagged(id)).toBe(false);
    };
    await expect409();

    s.fake.health = ocrHealth();
    await s.service.health()!.checkNow();
    await s.patch({ ocrMode: "off" });
    await expect409();
    await s.pool.query(`update site_settings set attachment_ocr_mode = 'model'`);
    await expect409();

    await s.patch({ ocrMode: "sidecar" });
    expect((await s.rerecognize()).json()).toEqual({ queued: 1 });
  });

  it("pressing twice queues 0 the second time", async () => {
    const s = await scene({ health: ocrHealth() });
    await s.service.health()!.checkNow();
    await s.settled(s.note.id, SCANNED);
    expect((await s.get()).rerecognize).toEqual({ eligible: 1, queued: 0 });
    expect((await s.rerecognize()).json()).toEqual({ queued: 1 });
    expect((await s.get()).rerecognize).toEqual({ eligible: 0, queued: 1 });
    expect((await s.rerecognize()).json()).toEqual({ queued: 0 });
    expect((await s.get()).rerecognize).toEqual({ eligible: 0, queued: 1 });
  });

  it("queuing starts a round soon instead of waiting for the schedule", async () => {
    const s = await scene({ health: ocrHealth() });
    await s.service.health()!.checkNow();
    await s.settled(s.note.id, [{ number: 1, source: "text_layer" }]);
    expect((await s.rerecognize()).json()).toEqual({ queued: 0 });
    expect(s.timers.pendingDelays()).toEqual([]);
    await s.settled(s.note.id, SCANNED);
    expect((await s.rerecognize()).json()).toEqual({ queued: 1 });
    expect(s.timers.pendingDelays()).toEqual([2_000]);
  });

  it("rows another transaction holds are skipped instead of waited for", async () => {
    const s = await scene({ health: ocrHealth() });
    await s.service.health()!.checkNow();
    const shared = await s.settled(s.note.id, SCANNED);
    const updating = await s.settled(s.note.id, SCANNED);
    const free = await s.settled(s.note.id, SCANNED);
    const holder = await s.pool.connect();
    try {
      await holder.query("begin");
      await holder.query(`select 1 from attachment_extractions where upload_id = $1 for share`, [shared]);
      await holder.query(`select 1 from attachment_extractions where upload_id = $1 for update`, [updating]);
      const res = await Promise.race([
        s.rerecognize(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("rerecognize waited on a locked row")), 5_000)),
      ]);
      expect(res.json()).toEqual({ queued: 1 });
      expect(await s.flagged(free)).toBe(true);
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
    }
    expect(await s.flagged(shared)).toBe(false);
    expect((await s.rerecognize()).json()).toEqual({ queued: 2 });
  });

  it("rows are locked in upload_id order, the order copying a note locks them in", async () => {
    const s = await scene();
    const queries: string[] = [];
    const logged = drizzle(s.pool, { schema, logger: { logQuery: q => { queries.push(q); } } });
    await logged.transaction(tx => queueRerecognizeInTx(tx, 660_000));
    const update = queries.find(q => /^\s*update\b/i.test(q));
    expect(update).toMatch(/order by "attachment_extractions"\."upload_id"\s+for update of "attachment_extractions" skip locked/i);
  });
});

describe("admin extraction API: queued rows through the pipeline", () => {
  /** A stored PDF whose row says an earlier extraction left page 2 unrecognised. */
  async function scannedUpload(s: Awaited<ReturnType<typeof scene>>, segments: readonly SeedSegment[] = SCANNED, size = 7_101) {
    const id = await s.upload(pdfOfSize(size));
    await seedExtraction(s.db, id, { status: "done", segments, pageCount: segments.length, pagesWithoutText: segments.filter(x => x.source === "none").length });
    return id;
  }

  it("a queued row is re-extracted, the flag is cleared and it is not picked again", async () => {
    const s = await scene({ health: ocrHealth() });
    await s.service.health()!.checkNow();
    const id = await scannedUpload(s);
    const other = await scannedUpload(s, [{ number: 1, source: "text_layer" }], 7_102);
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });

    expect((await s.rerecognize()).json()).toEqual({ queued: 1 });
    s.fake.enqueue({ json: { status: 200, body: successBody([seg(1, "text_layer"), seg(2, "ocr", "recognised")], { flavor: "ocr" }) } });
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "empty" });
    expect(s.extractRequests()).toHaveLength(1);
    expect(s.extractRequests()[0]!.query.get("ocr")).toBe("auto");
    expect(await extractionRow(s.pool, id)).toMatchObject({ status: "done", reextract_requested_at: null, claimed_at: null, pages_without_text: 1 });
    expect((await segmentsOf(s.pool, id)).map(x => [x.source, x.text])).toEqual([["text_layer", "page 1"], ["ocr", "recognised"]]);
    expect(await extractionRow(s.pool, other)).toMatchObject({ reextract_requested_at: null });

    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });
    expect((await s.get()).rerecognize).toEqual({ eligible: 0, queued: 0 });
    expect((await s.rerecognize()).json()).toEqual({ queued: 0 });
  });

  it.each([
    ["422 worker_killed", "worker_killed"],
    ["422 timeout", "timeout"],
  ])("%s clears the flag, keeps the old segments and status, and is not picked again", async (_n, code) => {
    const s = await scene({ health: ocrHealth() });
    await s.service.health()!.checkNow();
    const id = await scannedUpload(s);
    const segmentsBefore = await segmentsOf(s.pool, id);
    expect((await s.rerecognize()).json()).toEqual({ queued: 1 });
    const tool = { name: "knotebook-extractor", release: "0.22.0", extractor_version: 1, flavor: "ocr" };
    s.fake.enqueue({ json: { status: 422, body: { schema_version: 1, tool, error: { code, message: "fake" } } } });
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "empty" });
    expect(await extractionRow(s.pool, id)).toMatchObject({ status: "done", error_code: code, reextract_requested_at: null, attempts: 0, pages_without_text: 1 });
    expect(await segmentsOf(s.pool, id)).toEqual(segmentsBefore);
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });
    expect(s.extractRequests()).toHaveLength(1);
  });

  it("three dropped connections settle as sidecar_error: flag cleared, old segments and status kept, not picked again", async () => {
    const s = await scene({ health: ocrHealth() });
    await s.service.health()!.checkNow();
    const id = await scannedUpload(s);
    const segmentsBefore = await segmentsOf(s.pool, id);
    expect((await s.rerecognize()).json()).toEqual({ queued: 1 });
    s.fake.enqueue({ destroyAfterBody: true }, { destroyAfterBody: true }, { destroyAfterBody: true });
    for (let i = 0; i < 3; i++) {
      expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "unreachable" });
      await s.service.health()!.checkNow();
      if (i < 2) expect(await extractionRow(s.pool, id)).toMatchObject({ attempts: i + 1, reextract_requested_at: expect.any(String) });
    }
    expect(await extractionRow(s.pool, id)).toMatchObject({ status: "done", error_code: "sidecar_error", reextract_requested_at: null, attempts: 0 });
    expect(await segmentsOf(s.pool, id)).toEqual(segmentsBefore);
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });
    expect(s.extractRequests()).toHaveLength(3);
  });

  it("button, then the image switches back to standard before processing: old ocr segments stay, flag cleared", async () => {
    const s = await scene({ health: ocrHealth() });
    await s.service.health()!.checkNow();
    const old: SeedSegment[] = [{ number: 1, source: "text_layer" }, { number: 2, source: "ocr", text: "recognised" }, { number: 3, source: "none" }];
    const id = await scannedUpload(s, old);
    const segmentsBefore = await segmentsOf(s.pool, id);
    expect((await s.rerecognize()).json()).toEqual({ queued: 1 });

    s.fake.health = standardHealth();
    await s.service.health()!.checkNow();
    s.fake.enqueue({ json: { status: 200, body: successBody([seg(1, "text_layer"), seg(2, "none"), seg(3, "none")]) } });
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "empty" });
    expect(s.extractRequests()[0]!.query.get("ocr")).toBe("off");
    expect(await segmentsOf(s.pool, id)).toEqual(segmentsBefore);
    expect(await extractionRow(s.pool, id)).toMatchObject({ status: "done", reextract_requested_at: null, claimed_at: null, pages_without_text: 1 });
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });
  });

  it("button, then OCR hits the deadline (partial / time): text-layer pages are all there", async () => {
    const s = await scene({ health: ocrHealth() });
    await s.service.health()!.checkNow();
    const id = await scannedUpload(s, [
      { number: 1, source: "text_layer" }, { number: 2, source: "none" }, { number: 3, source: "text_layer" }, { number: 4, source: "none" },
    ]);
    expect((await s.rerecognize()).json()).toEqual({ queued: 1 });
    s.fake.enqueue({
      json: {
        status: 200,
        body: successBody([seg(1, "text_layer"), seg(2, "ocr", "recognised"), seg(3, "text_layer"), seg(4, "none")], {
          flavor: "ocr", status: "partial", page_count: 4, truncated: { reason: "time", at: { kind: "page", number: 4 } },
        }),
      },
    });
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "empty" });
    expect((await segmentsOf(s.pool, id)).map(x => [x.number, x.source])).toEqual([[1, "text_layer"], [2, "ocr"], [3, "text_layer"], [4, "none"]]);
    expect(await extractionRow(s.pool, id)).toMatchObject({ status: "partial", truncated_reason: "time", reextract_requested_at: null });
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });
  });

  it("button, then extractMaxPages is lowered: old result kept", async () => {
    const s = await scene({ health: ocrHealth() });
    await s.service.health()!.checkNow();
    const old = Array.from({ length: 100 }, (_, i): SeedSegment => ({ number: i + 1, source: i % 2 === 0 ? "text_layer" : "none" }));
    const id = await scannedUpload(s, old);
    const segmentsBefore = await segmentsOf(s.pool, id);
    expect((await s.rerecognize()).json()).toEqual({ queued: 1 });
    await s.siteLimits.update(s.admin.id, { extractMaxPages: 60 });

    const fresh = Array.from({ length: 60 }, (_, i) => (i % 2 === 0 ? seg(i + 1, "text_layer") : seg(i + 1, "ocr", "recognised")));
    s.fake.enqueue({
      json: {
        status: 200,
        body: successBody(fresh, { flavor: "ocr", status: "partial", page_count: 100, truncated: { reason: "max_pages", at: { kind: "page", number: 61 } } }),
      },
    });
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "empty" });
    expect(s.extractRequests()[0]!.query.get("max_pages")).toBe("60");
    expect(await segmentsOf(s.pool, id)).toEqual(segmentsBefore);
    expect(await extractionRow(s.pool, id)).toMatchObject({ status: "done", page_count: 100, pages_without_text: 50, reextract_requested_at: null });
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });
  });
});

describe("admin extraction API: library files", () => {
  it("counts add library files, in-scope files without a row included; links and unsupported types are left out", async () => {
    const s = await scene({ health: ocrHealth() });
    await s.service.health()!.checkNow();
    await s.settled(s.note.id, SCANNED);
    const done = await insertLibraryFile(s.db, { ownerId: s.alice.id });
    await seedItemExtraction(s.db, done, { status: "done", segments: SCANNED });
    const failed = await insertLibraryFile(s.db, { ownerId: s.alice.id });
    await seedItemExtraction(s.db, failed, { status: "failed", errorCode: "unreadable" });
    await insertLibraryFile(s.db, { ownerId: s.alice.id });
    await insertLibraryFile(s.db, { ownerId: s.alice.id }, { mime: "image/png" });
    await s.db.insert(schema.spaceItems).values({ ownerId: s.alice.id, kind: "link", url: "https://example.com/report" });
    expect((await s.get()).counts).toEqual({ pending: 1, done: 2, partial: 0, failed: 1, unsupported: 0 });
  });

  it("before any health check, pending counts only existing library rows", async () => {
    const s = await scene({ health: ocrHealth() });
    await seedItemExtraction(s.db, await insertLibraryFile(s.db, { ownerId: s.alice.id }), { status: "pending" });
    await insertLibraryFile(s.db, { ownerId: s.alice.id });
    const body = await s.get();
    expect(body).toMatchObject({ status: "unreachable", checkedAt: null, sidecar: null });
    expect(body.counts).toEqual({ pending: 1, done: 0, partial: 0, failed: 0, unsupported: 0 });
  });

  it("rerecognize queues library rows with unrecognised pages too, and queued adds both", async () => {
    const s = await scene({ health: ocrHealth() });
    await s.service.health()!.checkNow();
    const upload = await s.settled(s.note.id, SCANNED);
    const lib = async (row: Parameters<typeof seedItemExtraction>[2]) => {
      const id = await insertLibraryFile(s.db, { ownerId: s.alice.id });
      await seedItemExtraction(s.db, id, row);
      return id;
    };
    const scanned = await lib({ status: "done", segments: SCANNED });
    const bystanders = [
      await lib({ status: "done", segments: [{ number: 1, source: "text_layer" }] }),
      await lib({ status: "pending", segments: SCANNED }),
      await lib({ status: "done", segments: SCANNED }),
    ];
    const alreadyQueued = await lib({ status: "done", segments: SCANNED, reextract: true });
    await s.pool.query(`update space_item_extractions set claimed_at = now() - interval '10 seconds' where item_id = $1`, [bystanders[2]]);
    const before = await itemSnapshot(s.pool, bystanders);
    expect((await s.get()).rerecognize).toEqual({ eligible: 2, queued: 1 });

    expect((await s.rerecognize()).json()).toEqual({ queued: 2 });
    expect(await s.flagged(upload)).toBe(true);
    expect((await itemExtractionRow(s.pool, scanned))!.reextract_requested_at).not.toBeNull();
    expect((await itemExtractionRow(s.pool, alreadyQueued))!.reextract_requested_at).not.toBeNull();
    expect(await itemSnapshot(s.pool, bystanders)).toBe(before);
    expect((await s.get()).rerecognize).toEqual({ eligible: 0, queued: 3 });
    expect((await s.rerecognize()).json()).toEqual({ queued: 0 });
  });

  it("library rows another transaction holds are skipped instead of waited for", async () => {
    const s = await scene({ health: ocrHealth() });
    await s.service.health()!.checkNow();
    const lib = async () => {
      const id = await insertLibraryFile(s.db, { ownerId: s.alice.id });
      await seedItemExtraction(s.db, id, { status: "done", segments: SCANNED });
      return id;
    };
    const [shared, updating, free] = [await lib(), await lib(), await lib()];
    const flagged = async (id: string) => (await itemExtractionRow(s.pool, id))!.reextract_requested_at !== null;
    const holder = await s.pool.connect();
    try {
      await holder.query("begin");
      await holder.query(`select 1 from space_item_extractions where item_id = $1 for share`, [shared]);
      await holder.query(`select 1 from space_item_extractions where item_id = $1 for update`, [updating]);
      const res = await Promise.race([
        s.rerecognize(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("rerecognize waited on a locked row")), 5_000)),
      ]);
      expect(res.json()).toEqual({ queued: 1 });
      expect(await flagged(free)).toBe(true);
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
    }
    expect(await flagged(shared)).toBe(false);
    expect((await s.rerecognize()).json()).toEqual({ queued: 2 });
  });

  it("library rows are locked in item_id order", async () => {
    const s = await scene();
    const queries: string[] = [];
    const logged = drizzle(s.pool, { schema, logger: { logQuery: q => { queries.push(q); } } });
    await logged.transaction(tx => queueRerecognizeInTx(tx, 660_000));
    const update = queries.find(q => /^\s*update\s+"space_item_extractions"/i.test(q));
    expect(update).toMatch(/order by "space_item_extractions"\."item_id"\s+for update of "space_item_extractions" skip locked/i);
  });
});
