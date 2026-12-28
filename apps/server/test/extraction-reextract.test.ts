import { unlinkSync, writeFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { ExtractorHealth } from "../src/extraction/contract.js";
import { uploadFilePath } from "../src/uploads/service.js";
import {
  extractionRow, extractionScene, insertLibraryFile, itemExtractionRow, itemSegmentsOf, pdfOfSize, seedItemExtraction, seg, segmentsOf, successBody,
} from "./extraction-helpers.js";
import { loadExample } from "./helpers/fake-extractor.js";

const errorWithTool = (code: string, extractorVersion: number) => ({
  schema_version: 1,
  tool: { name: "knotebook-extractor", release: "0.23.0", extractor_version: extractorVersion, flavor: "standard" },
  error: { code, message: "fake" },
});

describe("extraction re-extract rules", () => {
  it("failed is not retried; bumping the sidecar extractor_version re-extracts and attempts start from 0", async () => {
    const s = await extractionScene();
    const id = await s.upload(pdfOfSize(7_001));
    await s.service.health()!.checkNow();
    s.fake.enqueue({ destroyAfterBody: true }, { destroyAfterBody: true }, { destroyAfterBody: true });
    for (let i = 0; i < 3; i++) {
      expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "unreachable" });
      await s.service.health()!.checkNow();
    }
    expect(await extractionRow(s.pool, id)).toMatchObject({ status: "failed", error_code: "sidecar_error", attempts: 0 });
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });
    expect(s.extractRequests()).toHaveLength(3);

    s.fake.health.tool.extractor_version = 2;
    await s.service.health()!.checkNow();
    s.fake.enqueue({ destroyAfterBody: true });
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "unreachable" });
    expect(await extractionRow(s.pool, id)).toMatchObject({ status: "failed", extractor_version: 1, attempts: 1 });

    await s.service.health()!.checkNow();
    s.fake.enqueue({ json: { status: 200, body: successBody([seg(1, "text_layer")], { extractorVersion: 2 }) } });
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "empty" });
    expect(await extractionRow(s.pool, id)).toMatchObject({ status: "done", extractor_version: 2, error_code: null, attempts: 0 });
    expect(s.extractRequests()).toHaveLength(5);
  });

  it("too_large and file_missing carry the health version and are not re-picked", async () => {
    const s = await extractionScene();
    s.fake.health.tool.extractor_version = 3;
    await s.service.health()!.checkNow();
    await s.siteLimits.update(s.alice.id, { extractFileMaxMib: 1 });
    const big = await s.upload(pdfOfSize(1_048_577));
    const gone = await s.upload(pdfOfSize(7_002));
    unlinkSync(uploadFilePath(s.uploadsDir, gone));

    expect(await s.service.runRound()).toEqual({ processed: 2, endedBy: "empty" });
    expect(await extractionRow(s.pool, big)).toMatchObject({ status: "failed", error_code: "too_large", extractor_version: 3 });
    expect(await extractionRow(s.pool, gone)).toMatchObject({ status: "failed", error_code: "file_missing", extractor_version: 3 });
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });
    expect(s.extractRequests()).toHaveLength(0);
  });

  it("after a 413, and after raising the site limit, nothing is re-picked", async () => {
    const s = await extractionScene();
    await s.service.health()!.checkNow();
    await s.siteLimits.update(s.alice.id, { extractFileMaxMib: 1 });
    const tooBigHere = await s.upload(pdfOfSize(1_048_577));
    const tooBigThere = await s.upload(pdfOfSize(7_003));
    s.fake.enqueue({ json: { status: 413, body: loadExample("error.413") } });
    expect(await s.service.runRound()).toEqual({ processed: 2, endedBy: "empty" });
    expect(await extractionRow(s.pool, tooBigThere)).toMatchObject({ status: "failed", error_code: "too_large" });
    expect(await extractionRow(s.pool, tooBigHere)).toMatchObject({ status: "failed", error_code: "too_large" });

    await s.siteLimits.update(s.alice.id, { extractFileMaxMib: 16 });
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });
    expect(s.extractRequests()).toHaveLength(1);
  });

  it("after the extractor raised its own limit, a file that was over it is not re-picked", async () => {
    const s = await extractionScene();
    s.fake.health.limits.max_body_bytes = 1_048_576;
    await s.service.health()!.checkNow();
    const big = await s.upload(pdfOfSize(1_048_577));
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "empty" });
    expect(await extractionRow(s.pool, big)).toMatchObject({ status: "failed", error_code: "too_large" });

    s.fake.health.limits.max_body_bytes = 4_294_967_296;
    await s.service.health()!.checkNow();
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });
    expect(s.extractRequests()).toHaveLength(0);
  });

  it("switching to the OCR image or changing the OCR mode re-picks nothing", async () => {
    const s = await extractionScene();
    const scanned = await s.upload(pdfOfSize(7_004));
    await s.service.health()!.checkNow();
    s.fake.enqueue({ json: { status: 200, body: successBody([seg(1, "text_layer"), seg(2, "none")]) } });
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "empty" });

    s.fake.health = loadExample("health.ocr") as ExtractorHealth;
    await s.service.health()!.checkNow();
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });
    await s.pool.query(`update site_settings set attachment_ocr_mode = 'off'`);
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });
    await s.pool.query(`update site_settings set attachment_ocr_mode = 'sidecar'`);
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });
    expect(s.extractRequests()).toHaveLength(1);
    expect((await segmentsOf(s.pool, scanned)).map(r => r.source)).toEqual(["text_layer", "none"]);
  });

  it("version changes mid-request: the row records the response version (success and 422)", async () => {
    const s = await extractionScene();
    const first = await s.upload(pdfOfSize(7_005));
    await s.service.health()!.checkNow();
    s.fake.enqueue({ json: { status: 200, body: successBody([seg(1, "text_layer")], { extractorVersion: 2, release: "0.23.0" }) } });
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "tool_changed" });
    expect(await extractionRow(s.pool, first)).toMatchObject({ status: "done", extractor_version: 2, tool_release: "0.23.0" });

    s.fake.health.tool.extractor_version = 2;
    s.fake.health.tool.release = "0.23.0";
    await s.service.health()!.checkNow();
    const second = await s.upload(pdfOfSize(7_006));
    s.fake.enqueue({ json: { status: 422, body: errorWithTool("encrypted", 3) } });
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "tool_changed" });
    expect(await extractionRow(s.pool, second)).toMatchObject({ status: "failed", error_code: "encrypted", extractor_version: 3 });
  });

  it("health v1, response v2: this file is extracted once, the round ends, no new round before the recheck", async () => {
    const s = await extractionScene();
    const older = await s.upload(pdfOfSize(7_007));
    const newer = await s.upload(pdfOfSize(7_008));
    await s.service.health()!.checkNow();
    s.fake.setDefault({ json: { status: 200, body: successBody([seg(1, "text_layer")], { extractorVersion: 2 }) } });

    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "tool_changed" });
    expect(s.extractRequests()).toHaveLength(1);
    expect(s.service.status()).toMatchObject({ status: "connected", confirming: true });
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "not_ready" });
    s.timers.advance(60_000);
    await s.service.idle();
    expect(s.extractRequests()).toHaveLength(1);
    expect(await extractionRow(s.pool, older)).toBeUndefined();

    s.fake.health.tool.extractor_version = 2;
    await s.service.health()!.checkNow();
    expect(s.service.status()).toMatchObject({ status: "connected", confirming: false });
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "empty" });
    expect(s.extractRequests()).toHaveLength(2);
    expect(await extractionRow(s.pool, newer)).toMatchObject({ status: "done", extractor_version: 2 });
    expect(await extractionRow(s.pool, older)).toMatchObject({ status: "done", extractor_version: 2 });
  });

  it("a response from the other image flavour at the same version also ends the round as tool_changed", async () => {
    const s = await extractionScene();
    const older = await s.upload(pdfOfSize(7_011));
    const newer = await s.upload(pdfOfSize(7_012));
    await s.service.health()!.checkNow();
    s.fake.setDefault({ json: { status: 200, body: successBody([seg(1, "ocr")], { flavor: "ocr" }) } });

    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "tool_changed" });
    expect(s.extractRequests()).toHaveLength(1);
    expect(await extractionRow(s.pool, newer)).toMatchObject({ status: "done", extractor_version: 1, flavor: "ocr" });
    expect(await extractionRow(s.pool, older)).toBeUndefined();
  });

  it("with the schedule running, a changed tool is rechecked at once and the next round follows without waiting", async () => {
    const s = await extractionScene();
    const older = await s.upload(pdfOfSize(7_009));
    const newer = await s.upload(pdfOfSize(7_010));
    s.fake.setDefault({ json: { status: 200, body: successBody([seg(1, "text_layer")], { extractorVersion: 2 }) } });
    s.service.start();
    await s.service.health()!.checkNow();
    // The sidecar was upgraded between the health check and the request.
    s.fake.health.tool.extractor_version = 2;
    await vi.waitFor(async () => expect(await extractionRow(s.pool, older)).toMatchObject({ status: "done", extractor_version: 2 }));
    await s.service.idle();
    expect(await extractionRow(s.pool, newer)).toMatchObject({ status: "done", extractor_version: 2 });
    expect(s.service.status()).toMatchObject({ status: "connected", confirming: false, tool: { extractor_version: 2 } });
    expect(s.extractRequests()).toHaveLength(2);
    expect(s.fake.maxInFlight).toBe(1);
  });

  it("a queued library row is extracted again, the flag is cleared and it is not picked again", async () => {
    const s = await extractionScene({ health: loadExample("health.ocr") as ExtractorHealth });
    const id = await insertLibraryFile(s.db, { ownerId: s.alice.id }, { size: 7_201 });
    writeFileSync(uploadFilePath(s.uploadsDir, id), pdfOfSize(7_201));
    await seedItemExtraction(s.db, id, { status: "done", segments: [{ number: 1, source: "text_layer" }, { number: 2, source: "none" }], reextract: true });
    await s.service.health()!.checkNow();
    s.fake.enqueue({ json: { status: 200, body: successBody([seg(1, "text_layer"), seg(2, "ocr", "recognised")], { flavor: "ocr" }) } });

    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "empty" });
    expect(s.extractRequests()).toHaveLength(1);
    expect(s.extractRequests()[0]!.headers["content-length"]).toBe("7201");
    expect(await itemExtractionRow(s.pool, id)).toMatchObject({ status: "done", flavor: "ocr", reextract_requested_at: null, claimed_at: null, attempts: 0 });
    expect((await itemSegmentsOf(s.pool, id)).map(x => [x.source, x.text])).toEqual([["text_layer", "page 1"], ["ocr", "recognised"]]);
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });
    expect(s.extractRequests()).toHaveLength(1);
  });
});
