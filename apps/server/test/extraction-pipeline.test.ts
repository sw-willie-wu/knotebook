import { randomUUID } from "node:crypto";
import { readdirSync, readlinkSync, realpathSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import type { PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import { createExtractorClient, type ExtractorClient } from "../src/extraction/client.js";
import type { ExtractorHealth } from "../src/extraction/contract.js";
import { uploadFilePath } from "../src/uploads/service.js";
import {
  extractionRow, extractionScene, FakeTimers, insertLibraryFile, insertUpload, itemExtractionRow, itemSegmentsOf, pdfOfSize, PDF, segmentsOf, successBody, seg,
} from "./extraction-helpers.js";
import { seedGroup } from "./group-helpers.js";
import { buildTestApp, freshDb, testConfig } from "./helpers.js";
import { loadExample, startFakeExtractor } from "./helpers/fake-extractor.js";

const ocrHealth = () => loadExample("health.ocr") as ExtractorHealth;

function openFdsTo(file: string): number {
  let n = 0;
  for (const fd of readdirSync("/proc/self/fd")) {
    try {
      if (readlinkSync(`/proc/self/fd/${fd}`) === file) n++;
    } catch {
      /* closed while listing */
    }
  }
  return n;
}

describe("extraction pipeline", () => {
  it("upload → pending → done", async () => {
    const s = await extractionScene();
    await s.siteLimits.update(s.alice.id, { extractMaxPages: 50, extractTextMaxChars: 70_000, extractTimeoutMs: 20_000 });
    const bytes = pdfOfSize(4_321);
    const id = await s.upload(bytes);
    expect(await extractionRow(s.pool, id)).toBeUndefined();

    await s.service.health()!.checkNow();
    s.fake.enqueue({ json: { status: 200, body: loadExample("extract.done"), delayMs: 300 } });
    const round = s.service.runRound();
    await vi.waitFor(() => expect(s.extractRequests()).toHaveLength(1));
    const during = await extractionRow(s.pool, id);
    expect(during).toMatchObject({ status: "pending", attempts: 0 });
    expect(during!.claimed_at).not.toBeNull();

    expect(await round).toEqual({ processed: 1, endedBy: "empty" });
    expect(await extractionRow(s.pool, id)).toMatchObject({
      status: "done", extractor_version: 1, flavor: "standard", tool_release: "0.22.0", attempts: 0, claimed_at: null, error_code: null, page_count: 2,
    });
    const expected = (loadExample("extract.done") as { segments: Array<Record<string, unknown>> }).segments;
    expect((await segmentsOf(s.pool, id)).map(({ ord: _ord, ...rest }) => rest)).toEqual(expected);

    const [req] = s.extractRequests();
    expect(req!.headers["x-knotebook-mime"]).toBe(PDF);
    expect(req!.headers["content-length"]).toBe(String(bytes.length));
    expect(req!.headers["content-type"]).toBe("application/octet-stream");
    expect(req!.bodyBytes).toBe(bytes.length);
    expect(Object.fromEntries(req!.query)).toEqual({ ocr: "off", max_pages: "50", max_chars: "70000", timeout_ms: "20000" });
    // Only the stored type goes to the sidecar: no file name anywhere in the request head.
    expect(JSON.stringify(req!.headers)).not.toContain("report.pdf");
  });

  it("partial", async () => {
    const s = await extractionScene({ health: ocrHealth() });
    const id = await s.upload(pdfOfSize(500));
    await s.service.health()!.checkNow();
    s.fake.enqueue({ json: { status: 200, body: loadExample("extract.partial") } });
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "empty" });
    const partial = loadExample("extract.partial") as { page_count: number; pages_without_text: number[]; truncated: { reason: string }; segments: unknown[] };
    expect(await extractionRow(s.pool, id)).toMatchObject({
      status: "partial", flavor: "ocr", page_count: partial.page_count, pages_without_text: partial.pages_without_text.length, truncated_reason: partial.truncated.reason,
    });
    expect(await segmentsOf(s.pool, id)).toHaveLength(partial.segments.length);
  });

  it("burst of uploads is drained newest-first in one round", async () => {
    const s = await extractionScene();
    const sizes = [1_001, 1_002, 1_003];
    const ids: string[] = [];
    for (const size of sizes) ids.push(await s.upload(pdfOfSize(size)));
    await s.service.health()!.checkNow();
    s.fake.setDefault({ json: { status: 200, body: loadExample("extract.done"), delayMs: 50 } });

    expect(await s.service.runRound()).toEqual({ processed: 3, endedBy: "empty" });
    expect(s.extractRequests().map(r => Number(r.headers["content-length"]))).toEqual([...sizes].reverse());
    expect(s.fake.maxInFlight).toBe(1);
    for (const id of ids) expect(await extractionRow(s.pool, id)).toMatchObject({ status: "done" });
  });

  it("uploads kick one debounced round instead of waiting for the schedule", async () => {
    const s = await extractionScene();
    await s.service.health()!.checkNow();
    for (const size of [2_001, 2_002, 2_003]) await s.upload(pdfOfSize(size));
    expect(s.timers.pendingDelays()).toEqual([2_000]);

    s.timers.advance(1_999);
    await s.service.idle();
    expect(s.extractRequests()).toHaveLength(0);

    s.timers.advance(1);
    await s.service.idle();
    expect(s.extractRequests()).toHaveLength(3);
    expect(s.fake.maxInFlight).toBe(1);
    expect(s.timers.pendingDelays()).toEqual([]);
  });

  it("only one request reaches the sidecar at a time", async () => {
    const s = await extractionScene();
    for (const size of [3_001, 3_002]) await s.upload(pdfOfSize(size));
    await s.service.health()!.checkNow();
    s.fake.setDefault({ json: { status: 200, body: loadExample("extract.done"), delayMs: 300 } });

    const first = s.service.runRound();
    await vi.waitFor(() => expect(s.extractRequests()).toHaveLength(1));
    s.timers.advance(2_000);
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "already_running" });
    expect(await first).toEqual({ processed: 2, endedBy: "empty" });
    await s.service.idle();
    expect(s.extractRequests()).toHaveLength(2);
    expect(s.fake.maxInFlight).toBe(1);
  });

  it("ocr=auto only when the mode is sidecar and the image reports OCR", async () => {
    const s = await extractionScene();
    const ocrBody = successBody([seg(1, "ocr")], { flavor: "ocr" });
    await s.service.health()!.checkNow();
    await s.upload(pdfOfSize(600));
    await s.service.runRound();

    s.fake.health = ocrHealth();
    await s.service.health()!.checkNow();
    await s.upload(pdfOfSize(601));
    s.fake.enqueue({ json: { status: 200, body: ocrBody } });
    await s.service.runRound();

    await s.pool.query(`update site_settings set attachment_ocr_mode = 'off'`);
    await s.upload(pdfOfSize(602));
    s.fake.enqueue({ json: { status: 200, body: ocrBody } });
    await s.service.runRound();

    expect(s.extractRequests().map(r => [r.headers["content-length"], r.query.get("ocr")])).toEqual([["600", "off"], ["601", "auto"], ["602", "off"]]);
  });

  it("too_large by the site limit is decided without sending, with the health version", async () => {
    const s = await extractionScene();
    s.fake.health.tool.extractor_version = 4;
    await s.service.health()!.checkNow();
    await s.siteLimits.update(s.alice.id, { extractFileMaxMib: 1 });
    const big = await s.upload(pdfOfSize(1_048_577));
    const fits = await s.upload(pdfOfSize(1_048_576));
    s.fake.setDefault({ json: { status: 200, body: successBody([seg(1, "text_layer")], { extractorVersion: 4 }) } });

    expect(await s.service.runRound()).toEqual({ processed: 2, endedBy: "empty" });
    expect(s.extractRequests().map(r => r.headers["content-length"])).toEqual(["1048576"]);
    expect(await extractionRow(s.pool, big)).toMatchObject({ status: "failed", error_code: "too_large", extractor_version: 4, flavor: "standard", tool_release: "0.22.0", attempts: 0 });
    expect(await extractionRow(s.pool, fits)).toMatchObject({ status: "done", extractor_version: 4 });
  });

  it.each([
    ["the default limit, 128 MiB", null, 4_096, 128],
    ["the extractor's own limit when it is the smaller one", null, 16, 16],
    ["the site limit when it is the smaller one", 16, 128, 16],
  ])("%s: a file of that size is sent, and one byte more is too_large without a request", async (_name, siteMib, extractorMib, mib) => {
    const s = await extractionScene();
    s.fake.health.limits.max_body_bytes = extractorMib * 1_048_576;
    await s.service.health()!.checkNow();
    if (siteMib !== null) await s.siteLimits.update(s.alice.id, { extractFileMaxMib: siteMib });
    const limit = mib * 1_048_576;
    const over = await insertUpload(s.db, s.note.id, s.alice.id, { size: limit + 1 });
    const fits = await insertUpload(s.db, s.note.id, s.alice.id, { size: limit });
    for (const [id, size] of [[over, limit + 1], [fits, limit]] as const) {
      const file = uploadFilePath(s.uploadsDir, id);
      writeFileSync(file, "%PDF-1.7\n");
      truncateSync(file, size);
    }
    s.fake.setDefault({ json: { status: 200, body: successBody([seg(1, "text_layer")]) } });

    expect(await s.service.runRound()).toEqual({ processed: 2, endedBy: "empty" });
    expect(s.extractRequests().map(r => r.headers["content-length"])).toEqual([String(limit)]);
    expect(await extractionRow(s.pool, over)).toMatchObject({ status: "failed", error_code: "too_large", attempts: 0 });
    expect(await extractionRow(s.pool, fits)).toMatchObject({ status: "done" });
  });

  it("a claim is taken over only after the time a file of the largest size may need", async () => {
    const s = await extractionScene();
    await s.siteLimits.update(s.alice.id, { extractFileMaxMib: 4_096 });
    await s.service.health()!.checkNow();
    const id = await s.upload(pdfOfSize(710));
    const claimedAgo = (seconds: number) => s.pool.query(
      `insert into attachment_extractions (upload_id, status, claimed_at) values ($1, 'pending', now() - $2::int * interval '1 second')
       on conflict (upload_id) do update set claimed_at = excluded.claimed_at`, [id, seconds]);
    // 600 s time limit + 60 s + 409.6 s to send 4 GiB.
    await claimedAgo(1_040);
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });
    await claimedAgo(1_100);
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "empty" });
  });

  it("file_missing is decided without sending, with the health version, for a missing file and a size mismatch", async () => {
    const s = await extractionScene();
    s.fake.health.tool.extractor_version = 5;
    await s.service.health()!.checkNow();
    const gone = await s.upload(pdfOfSize(700));
    const shrunk = await s.upload(pdfOfSize(701));
    unlinkSync(uploadFilePath(s.uploadsDir, gone));
    truncateSync(uploadFilePath(s.uploadsDir, shrunk), 300);

    expect(await s.service.runRound()).toEqual({ processed: 2, endedBy: "empty" });
    expect(s.extractRequests()).toHaveLength(0);
    for (const id of [gone, shrunk]) {
      expect(await extractionRow(s.pool, id)).toMatchObject({ status: "failed", error_code: "file_missing", extractor_version: 5, attempts: 0, claimed_at: null });
    }
  });

  it("shutdown aborts the request without counting an attempt", async () => {
    const s = await extractionScene();
    const id = await s.upload(pdfOfSize(800));
    await s.service.health()!.checkNow();
    s.fake.enqueue({ hang: true });
    const round = s.service.runRound();
    await vi.waitFor(() => expect(s.extractRequests()).toHaveLength(1));
    expect((await extractionRow(s.pool, id))!.claimed_at).not.toBeNull();

    await s.service.stop();
    expect(await extractionRow(s.pool, id)).toMatchObject({ status: "pending", attempts: 0, claimed_at: null });
    expect(await round).toEqual({ processed: 1, endedBy: "aborted" });
  });

  it("no request after stop even if kick fires", async () => {
    const s = await extractionScene();
    await s.service.health()!.checkNow();
    await s.upload(pdfOfSize(900));
    expect(s.timers.pendingDelays()).toEqual([2_000]);
    const healthChecks = s.fake.requests.length;

    await s.service.stop();
    expect(s.timers.pendingDelays()).toEqual([]);
    s.service.kick();
    await s.upload(pdfOfSize(901));
    expect(s.timers.pendingDelays()).toEqual([]);
    s.timers.advance(60_000);
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "aborted" });
    s.service.start();
    await s.service.idle();
    expect(await s.service.health()!.checkNow()).toMatchObject({ status: "connected" });
    expect(s.fake.requests).toHaveLength(healthChecks);
    expect(s.timers.pendingDelays()).toEqual([]);
  });

  it("not configured: no sidecar call, no timers, status not_configured", async () => {
    const s = await extractionScene({ configured: false, client: cfg => createExtractorClient(cfg) });
    expect(s.service.configured).toBe(false);
    expect(s.service.health()).toBeNull();
    await s.upload(pdfOfSize(1_000));
    s.service.kick();
    s.service.start();
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "not_ready" });
    await s.service.idle();
    expect(s.service.status()).toEqual({ status: "not_configured", checkedAt: null, tool: null, capabilities: null, maxBodyBytes: null, confirming: false });
    await s.service.stop();
    expect(s.fake.requests).toHaveLength(0);
    expect(s.timers.calls).toEqual([]);
    const { rows } = await s.pool.query(`select count(*)::int as n from attachment_extractions`);
    expect(rows[0].n).toBe(0);
  });

  it("not configured: listening starts nothing even with startExtraction", async () => {
    const fresh = await freshDb();
    const fake = await startFakeExtractor();
    const timers = new FakeTimers();
    const calls: string[] = [];
    const client: ExtractorClient = {
      health: async () => { calls.push("health"); return { kind: "unreachable" }; },
      extract: async req => { calls.push("extract"); req.body.destroy(); return { kind: "not_sent" }; },
    };
    const { app } = await buildTestApp({ db: fresh.db, config: { ...testConfig, extractor: null }, startExtraction: true, extractionTimers: timers, extractionClient: client });
    await app.listen({ host: "127.0.0.1", port: 0 });
    await app.close();
    await fake.close();
    expect(calls).toEqual([]);
    expect(timers.calls).toEqual([]);
  });

  it("with startExtraction, the health check and the first round wait for listen", async () => {
    const s = await extractionScene({ startExtraction: true });
    const id = await s.upload(pdfOfSize(1_050));
    await s.app.ready();
    expect(s.fake.requests).toHaveLength(0);
    await s.app.listen({ host: "127.0.0.1", port: 0 });
    await vi.waitFor(async () => expect(await extractionRow(s.pool, id)).toMatchObject({ status: "done" }));
    await s.service.idle();
    expect(s.fake.requests.map(r => r.path)).toEqual(["/v1/health", "/v1/extract"]);
  });

  it("listening starts the health check, a round once connected, then a round every 30 s", async () => {
    const s = await extractionScene();
    const first = await s.upload(pdfOfSize(1_100));
    s.timers.advance(2_000);
    await s.service.idle();
    expect(s.extractRequests()).toHaveLength(0);

    s.service.start();
    await s.service.health()!.checkNow();
    await vi.waitFor(async () => expect(await extractionRow(s.pool, first)).toMatchObject({ status: "done" }));
    await s.service.idle();
    expect(s.timers.pendingDelays()).toEqual([30_000, 60_000]);

    const second = await s.upload(pdfOfSize(1_101));
    s.service.health()!.endRound("unreachable");
    s.timers.advance(2_000);
    await s.service.idle();
    expect(await extractionRow(s.pool, second)).toBeUndefined();
    // The 15 s recheck reconnects and the round it triggers picks the upload up.
    s.timers.advance(13_000);
    await vi.waitFor(async () => expect(await extractionRow(s.pool, second)).toMatchObject({ status: "done" }));
    await s.service.idle();

    // Inserted directly, so no kick: only the 30 s schedule can pick it up.
    const third = await insertUpload(s.db, s.note.id, s.alice.id, { size: 1_102 });
    writeFileSync(uploadFilePath(s.uploadsDir, third), pdfOfSize(1_102));
    s.timers.advance(29_999);
    await s.service.idle();
    expect(await extractionRow(s.pool, third)).toBeUndefined();
    s.timers.advance(1);
    await vi.waitFor(async () => expect(await extractionRow(s.pool, third)).toMatchObject({ status: "done" }));
    await s.service.idle();
    expect(s.fake.maxInFlight).toBe(1);
  });

  it("a failing database round never escapes as an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      let failClaims = true;
      const s = await extractionScene({
        txHooks: { afterClaimNotesLocked: async () => { if (failClaims) throw new Error("claim failed"); } },
      });
      const id = await s.upload(pdfOfSize(1_200));
      s.service.start();
      await s.service.health()!.checkNow();
      await s.service.idle();
      expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "error" });
      s.timers.advance(2_000);
      await s.service.idle();
      s.timers.advance(30_000);
      await s.service.idle();
      await new Promise(resolve => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(await extractionRow(s.pool, id)).toBeUndefined();

      failClaims = false;
      expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "empty" });
      expect(await extractionRow(s.pool, id)).toMatchObject({ status: "done" });
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("a failing result write counts an attempt and ends the round without stopping later rounds", async () => {
    let failWrites = true;
    const s = await extractionScene({
      txHooks: { afterResultNotesLocked: async () => { if (failWrites) { failWrites = false; throw new Error("write failed"); } } },
    });
    const id = await s.upload(pdfOfSize(1_300));
    await s.service.health()!.checkNow();
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "error" });
    expect(await extractionRow(s.pool, id)).toMatchObject({ status: "pending", attempts: 1, claimed_at: null });
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "empty" });
    expect(await extractionRow(s.pool, id)).toMatchObject({ status: "done", attempts: 0 });
  });

  it("a result that can never be stored ends as failed / sidecar_error after three attempts", async () => {
    let writes = 0;
    const s = await extractionScene({
      // Every result write fails; the clean-up write that follows each one goes through.
      txHooks: { afterResultNotesLocked: async () => { if (++writes % 2 === 1) throw new Error("write failed"); } },
    });
    s.fake.health.tool.extractor_version = 6;
    const id = await s.upload(pdfOfSize(1_310));
    await s.service.health()!.checkNow();
    s.fake.setDefault({ json: { status: 200, body: successBody([seg(1, "text_layer")], { extractorVersion: 6 }) } });

    for (const attempts of [1, 2]) {
      expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "error" });
      expect(await extractionRow(s.pool, id)).toMatchObject({ status: "pending", attempts, claimed_at: null });
    }
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "error" });
    expect(await extractionRow(s.pool, id)).toMatchObject({ status: "failed", error_code: "sidecar_error", extractor_version: 6, attempts: 0, claimed_at: null });
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });
    expect(s.extractRequests()).toHaveLength(3);
  });

  it("a kick during a round whose last claim comes back empty starts another round at once", async () => {
    let claims = 0;
    let holder: PoolClient | null = null;
    const s = await extractionScene({
      txHooks: {
        afterClaimNotesLocked: async uploadId => {
          claims++;
          if (claims === 1) {
            // A row locked elsewhere is skipped, so this claim comes back empty although the upload is a candidate.
            holder = await s.pool.connect();
            await holder.query("begin");
            await holder.query("select 1 from attachment_extractions where upload_id = $1 for update", [uploadId]);
            s.timers.advance(2_000);
          } else if (claims === 2 && holder !== null) {
            await holder.query("commit");
            holder.release();
            holder = null;
          }
        },
      },
    });
    try {
      const id = await s.upload(pdfOfSize(1_320));
      expect(s.timers.pendingDelays()).toEqual([2_000]);
      await s.pool.query(`insert into attachment_extractions (upload_id, status) values ($1, 'pending')`, [id]);
      await s.service.health()!.checkNow();
      const transactions = vi.spyOn(s.db, "transaction");

      expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });
      await s.service.idle();
      // Two empty claims plus the claim and the write for the file; a remembered kick that is never cleared would keep claiming.
      await new Promise(resolve => setTimeout(resolve, 200));
      await s.service.idle();
      expect(await extractionRow(s.pool, id)).toMatchObject({ status: "done" });
      expect(s.extractRequests()).toHaveLength(1);
      expect(s.timers.pendingDelays()).toEqual([]);
      expect(transactions).toHaveBeenCalledTimes(4);
    } finally {
      const left = holder as PoolClient | null;
      if (left !== null) {
        await left.query("rollback");
        left.release();
      }
    }
  });

  it("a kick during a round that ends in error waits for the debounce instead of spinning", async () => {
    let claims = 0;
    const s = await extractionScene({
      txHooks: {
        afterClaimNotesLocked: async () => {
          claims++;
          s.service.kick();
          s.timers.advance(2_000);
          throw new Error("claim failed");
        },
      },
    });
    await s.upload(pdfOfSize(1_330));
    await s.service.health()!.checkNow();

    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "error" });
    await s.service.idle();
    expect(claims).toBe(1);
    expect(s.timers.pendingDelays()).toEqual([2_000]);

    s.timers.advance(2_000);
    await s.service.idle();
    await s.service.idle();
    expect(claims).toBe(2);
    expect(s.timers.pendingDelays()).toEqual([2_000]);

    await s.service.stop();
    expect(s.timers.pendingDelays()).toEqual([]);
  });

  it("no follow-up round after stop even when a kick arrived during the round", async () => {
    const s = await extractionScene();
    await s.upload(pdfOfSize(1_340));
    await s.service.health()!.checkNow();
    s.fake.enqueue({ hang: true });
    const round = s.service.runRound();
    await vi.waitFor(() => expect(s.extractRequests()).toHaveLength(1));
    s.timers.advance(2_000);
    await s.service.stop();
    expect(await round).toEqual({ processed: 1, endedBy: "aborted" });
    await s.service.idle();
    expect(s.extractRequests()).toHaveLength(1);
    expect(s.timers.pendingDelays()).toEqual([]);
  });

  it("health failing during a round ends it as not ready before the next file is sent", async () => {
    const s = await extractionScene();
    const older = await s.upload(pdfOfSize(1_350));
    const newer = await s.upload(pdfOfSize(1_351));
    await s.service.health()!.checkNow();
    s.fake.setDefault({ json: { status: 200, body: loadExample("extract.done"), delayMs: 300 } });

    const round = s.service.runRound();
    await vi.waitFor(() => expect(s.extractRequests()).toHaveLength(1));
    s.fake.health = { schema_version: 1 } as unknown as ExtractorHealth;
    expect((await s.service.health()!.checkNow()).status).not.toBe("connected");

    expect(await round).toEqual({ processed: 1, endedBy: "not_ready" });
    expect(s.extractRequests()).toHaveLength(1);
    expect(await extractionRow(s.pool, newer)).toMatchObject({ status: "done" });
    expect(await extractionRow(s.pool, older)).toBeUndefined();
  });

  it("the file is closed when the client throws before reading it", async () => {
    let extractCalls = 0;
    const s = await extractionScene({
      client: () => ({
        health: async () => ({ kind: "ok", health: loadExample("health.standard") as ExtractorHealth }),
        extract: () => {
          extractCalls++;
          throw new Error("client failed");
        },
      }),
    });
    const id = await s.upload(pdfOfSize(1_360));
    const file = realpathSync(uploadFilePath(s.uploadsDir, id));
    await s.service.health()!.checkNow();
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "error" });
    expect(extractCalls).toBe(1);
    expect(await extractionRow(s.pool, id)).toMatchObject({ status: "pending", attempts: 0, claimed_at: null });
    await vi.waitFor(() => expect(openFdsTo(file)).toBe(0));
  });

  it("trashed note is not processed; restored note is", async () => {
    const s = await extractionScene();
    const id = await s.upload(pdfOfSize(1_400));
    await s.pool.query(`update notes set deleted_at = now() where id = $1`, [s.note.id]);
    await s.service.health()!.checkNow();
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });
    expect(s.extractRequests()).toHaveLength(0);
    await s.pool.query(`update notes set deleted_at = null where id = $1`, [s.note.id]);
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "empty" });
    expect(await extractionRow(s.pool, id)).toMatchObject({ status: "done" });
  });

  it("logs carry the upload id, outcome, duration and error code, never the file name, content or secret", async () => {
    const lines: string[] = [];
    const s = await extractionScene({ logger: { level: "info", stream: { write: (line: string) => { lines.push(line); } } } });
    const done = await s.upload(pdfOfSize(1_500), { filename: "board-minutes-alice.pdf" });
    const failed = await s.upload(pdfOfSize(1_501), { filename: "board-minutes-bob.pdf" });
    await s.service.health()!.checkNow();
    s.fake.enqueue({ json: { status: 422, body: loadExample("error.422") } }, { json: { status: 200, body: loadExample("extract.done") } });
    await s.service.runRound();

    const perFile = lines.map(l => JSON.parse(l) as Record<string, unknown>).filter(l => l.uploadId !== undefined);
    expect(perFile).toHaveLength(2);
    for (const l of perFile) {
      const { level: _l, time: _t, pid: _p, hostname: _h, msg: _m, ...fields } = l;
      expect(Object.keys(fields).sort()).toEqual(expect.arrayContaining(["ms", "outcome", "uploadId"]));
      expect(Object.keys(fields).every(k => ["uploadId", "outcome", "ms", "errorCode"].includes(k))).toBe(true);
    }
    expect(perFile.find(l => l.uploadId === failed)).toMatchObject({ outcome: "failed", errorCode: "unreadable" });
    expect(perFile.find(l => l.uploadId === done)).toMatchObject({ outcome: "replaced" });
    const all = lines.join("\n");
    for (const secretish of ["board-minutes", s.fake.secret, "Quarterly report", "季度報告"]) expect(all).not.toContain(secretish);
  });
});

const doneSegments = () => (loadExample("extract.done") as { segments: unknown[] }).segments.length;

type Scene = Awaited<ReturnType<typeof extractionScene>>;

async function expectKickedRound(s: Scene, itemId: string) {
  expect(s.timers.pendingDelays()).toEqual([2_000]);
  s.timers.advance(2_000);
  await s.service.idle();
  expect(s.extractRequests()).toHaveLength(1);
  expect(await itemExtractionRow(s.pool, itemId)).toMatchObject({ status: "done", attempts: 0, claimed_at: null, error_code: null });
  expect(await itemSegmentsOf(s.pool, itemId)).toHaveLength(doneSegments());
}

describe("extraction pipeline: library files", () => {
  it("a file added from the references panel is extracted in the round its upload kicks", async () => {
    const s = await extractionScene();
    await s.service.health()!.checkNow();
    s.fake.setDefault({ json: { status: 200, body: loadExample("extract.done") } });
    await expectKickedRound(s, await s.uploadReference(pdfOfSize(3_001)));
  });

  it("a file uploaded on the library page is extracted in the round its upload kicks", async () => {
    const s = await extractionScene();
    await s.service.health()!.checkNow();
    s.fake.setDefault({ json: { status: 200, body: loadExample("extract.done") } });
    await expectKickedRound(s, await s.uploadToLibrary(pdfOfSize(3_002)));
  });

  it("a file sent with a space_file_upload token is extracted in the round its upload kicks", async () => {
    const s = await extractionScene();
    await s.service.health()!.checkNow();
    s.fake.setDefault({ json: { status: 200, body: loadExample("extract.done") } });
    await expectKickedRound(s, await s.uploadWithTransferToken(pdfOfSize(3_003)));
  });

  it("a group library upload is extracted too", async () => {
    const s = await extractionScene();
    const g = await seedGroup(s.db, `g-${randomUUID().slice(0, 8)}`, [{ userId: s.alice.id, role: "admin" }]);
    await s.service.health()!.checkNow();
    s.fake.setDefault({ json: { status: 200, body: loadExample("extract.done") } });
    const id = await s.uploadToLibrary(pdfOfSize(3_004), { groupId: g.id });
    expect((await s.pool.query(`select group_id from space_items where id = $1`, [id])).rows[0].group_id).toBe(g.id);
    await expectKickedRound(s, id);
  });

  it("partial", async () => {
    const s = await extractionScene({ health: ocrHealth() });
    const id = await s.uploadToLibrary(pdfOfSize(3_005));
    await s.service.health()!.checkNow();
    s.fake.enqueue({ json: { status: 200, body: loadExample("extract.partial") } });
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "empty" });
    const partial = loadExample("extract.partial") as { page_count: number; pages_without_text: number[]; truncated: { reason: string }; segments: unknown[] };
    expect(await itemExtractionRow(s.pool, id)).toMatchObject({
      status: "partial", flavor: "ocr", page_count: partial.page_count, pages_without_text: partial.pages_without_text.length, truncated_reason: partial.truncated.reason,
    });
    expect(await itemSegmentsOf(s.pool, id)).toHaveLength(partial.segments.length);
  });

  it("the request carries only the stored type and the size, never the file name", async () => {
    const s = await extractionScene();
    const bytes = pdfOfSize(3_006);
    await s.uploadToLibrary(bytes, { filename: "board-minutes-alice.pdf" });
    await s.service.health()!.checkNow();
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "empty" });
    const [req] = s.extractRequests();
    expect(req!.headers["x-knotebook-mime"]).toBe(PDF);
    expect(req!.headers["content-length"]).toBe(String(bytes.length));
    expect(req!.bodyBytes).toBe(bytes.length);
    expect(JSON.stringify(req!.headers)).not.toContain("board-minutes");
    expect(JSON.stringify([...req!.query])).not.toContain("board-minutes");
  });

  it("bumping the extractor version re-extracts a library file", async () => {
    const s = await extractionScene();
    const id = await s.uploadToLibrary(pdfOfSize(3_007));
    await s.service.health()!.checkNow();
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "empty" });
    expect(await itemExtractionRow(s.pool, id)).toMatchObject({ status: "done", extractor_version: 1 });
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });

    s.fake.health.tool.extractor_version = 2;
    await s.service.health()!.checkNow();
    s.fake.enqueue({ json: { status: 200, body: successBody([seg(1, "text_layer")], { extractorVersion: 2 }) } });
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "empty" });
    expect(await itemExtractionRow(s.pool, id)).toMatchObject({ status: "done", extractor_version: 2, error_code: null, attempts: 0 });
    expect(await itemSegmentsOf(s.pool, id)).toHaveLength(1);
    expect(s.extractRequests()).toHaveLength(2);
  });

  it("a library file that drops the connection three times becomes failed / sidecar_error", async () => {
    const s = await extractionScene();
    const id = await s.uploadToLibrary(pdfOfSize(3_008));
    await s.service.health()!.checkNow();
    s.fake.enqueue({ destroyAfterBody: true }, { destroyAfterBody: true }, { destroyAfterBody: true });
    for (const attempts of [1, 2]) {
      expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "unreachable" });
      expect(await itemExtractionRow(s.pool, id)).toMatchObject({ status: "pending", attempts, claimed_at: null });
      expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "not_ready" });
      await s.service.health()!.checkNow();
    }
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "unreachable" });
    expect(await itemExtractionRow(s.pool, id)).toMatchObject({ status: "failed", error_code: "sidecar_error", extractor_version: 1, attempts: 0, claimed_at: null });
    await s.service.health()!.checkNow();
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });
    expect(s.extractRequests()).toHaveLength(3);
  });

  it("a library file whose bytes are gone settles as failed / file_missing without a request", async () => {
    const s = await extractionScene();
    s.fake.health.tool.extractor_version = 5;
    await s.service.health()!.checkNow();
    const id = await insertLibraryFile(s.db, { ownerId: s.alice.id });

    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "empty" });
    expect(s.extractRequests()).toHaveLength(0);
    expect(await itemExtractionRow(s.pool, id)).toMatchObject({ status: "failed", error_code: "file_missing", extractor_version: 5, attempts: 0, claimed_at: null });
    expect(await itemSegmentsOf(s.pool, id)).toEqual([]);
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });
  });

  it("a library file over the size limit settles as failed / too_large without a request", async () => {
    const s = await extractionScene();
    s.fake.health.tool.extractor_version = 4;
    await s.service.health()!.checkNow();
    await s.siteLimits.update(s.alice.id, { extractFileMaxMib: 1 });
    const big = await s.uploadToLibrary(pdfOfSize(1_048_577));
    const fits = await s.uploadToLibrary(pdfOfSize(1_048_576));
    s.fake.setDefault({ json: { status: 200, body: successBody([seg(1, "text_layer")], { extractorVersion: 4 }) } });

    expect(await s.service.runRound()).toEqual({ processed: 2, endedBy: "empty" });
    expect(s.extractRequests().map(r => r.headers["content-length"])).toEqual(["1048576"]);
    expect(await itemExtractionRow(s.pool, big)).toMatchObject({ status: "failed", error_code: "too_large", extractor_version: 4, flavor: "standard", tool_release: "0.22.0", attempts: 0 });
    expect(await itemExtractionRow(s.pool, fits)).toMatchObject({ status: "done", extractor_version: 4 });
  });

  it("a library file deleted while the sidecar reads it: item_gone is logged and the round goes on", async () => {
    const lines: string[] = [];
    const s = await extractionScene({ logger: { level: "info", stream: { write: (line: string) => { lines.push(line); } } } });
    const attachment = await s.upload(pdfOfSize(3_101));
    const item = await s.uploadToLibrary(pdfOfSize(3_102));
    await s.service.health()!.checkNow();
    s.fake.enqueue({ json: { status: 200, body: loadExample("extract.done"), delayMs: 300 } });
    s.fake.setDefault({ json: { status: 200, body: loadExample("extract.done") } });

    const round = s.service.runRound();
    await vi.waitFor(() => expect(s.extractRequests()).toHaveLength(1));
    expect(s.extractRequests()[0]!.headers["content-length"]).toBe("3102");
    expect((await itemExtractionRow(s.pool, item))!.claimed_at).not.toBeNull();
    await s.pool.query(`delete from space_items where id = $1`, [item]);

    expect(await round).toEqual({ processed: 2, endedBy: "empty" });
    expect(s.extractRequests()).toHaveLength(2);
    expect(await extractionRow(s.pool, attachment)).toMatchObject({ status: "done" });
    expect(await itemExtractionRow(s.pool, item)).toBeUndefined();
    expect(await itemSegmentsOf(s.pool, item)).toEqual([]);
    const parsed = lines.map(l => JSON.parse(l) as { level: number; itemId?: string; outcome?: string });
    expect(parsed.filter(l => l.itemId === item)).toEqual([expect.objectContaining({ itemId: item, outcome: "item_gone" })]);
    expect(parsed.filter(l => l.level >= 50)).toEqual([]);
  });

  it("logs carry the item id, outcome, duration and error code, never the file name or content", async () => {
    const lines: string[] = [];
    const s = await extractionScene({ logger: { level: "info", stream: { write: (line: string) => { lines.push(line); } } } });
    const done = await s.uploadToLibrary(pdfOfSize(3_201), { filename: "board-minutes-alice.pdf" });
    const failed = await s.uploadReference(pdfOfSize(3_202), { filename: "board-minutes-bob.pdf" });
    await s.service.health()!.checkNow();
    s.fake.enqueue({ json: { status: 422, body: loadExample("error.422") } }, { json: { status: 200, body: loadExample("extract.done") } });
    await s.service.runRound();

    const perFile = lines.map(l => JSON.parse(l) as Record<string, unknown>).filter(l => l.itemId !== undefined || l.uploadId !== undefined);
    expect(perFile).toHaveLength(2);
    for (const l of perFile) {
      const { level: _l, time: _t, pid: _p, hostname: _h, msg: _m, ...fields } = l;
      expect(Object.keys(fields).sort()).toEqual(expect.arrayContaining(["itemId", "ms", "outcome"]));
      expect(Object.keys(fields).every(k => ["itemId", "outcome", "ms", "errorCode"].includes(k))).toBe(true);
    }
    expect(perFile.find(l => l.itemId === failed)).toMatchObject({ outcome: "failed", errorCode: "unreadable" });
    expect(perFile.find(l => l.itemId === done)).toMatchObject({ outcome: "replaced" });
    const all = lines.join("\n");
    for (const secretish of ["board-minutes", s.fake.secret, "Quarterly report", "季度報告"]) expect(all).not.toContain(secretish);
  });

  it("not configured: library uploads call no sidecar, start no timer and create no row", async () => {
    const s = await extractionScene({ configured: false });
    await s.uploadReference(pdfOfSize(3_301));
    await s.uploadToLibrary(pdfOfSize(3_302));
    await s.uploadWithTransferToken(pdfOfSize(3_303));
    expect((await s.pool.query(`select count(*)::int as n from space_items where kind = 'file'`)).rows[0].n).toBe(3);
    s.service.start();
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "not_ready" });
    await s.service.idle();
    await s.service.stop();
    expect(s.fake.requests).toHaveLength(0);
    expect(s.timers.calls).toEqual([]);
    for (const table of ["space_item_extractions", "space_item_segments"]) {
      expect((await s.pool.query(`select count(*)::int as n from ${table}`)).rows[0].n).toBe(0);
    }
  });
});
