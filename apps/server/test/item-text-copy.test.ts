import { describe, expect, it, vi } from "vitest";
import type { FastifyBaseLogger } from "fastify";
import { copyItemTextsAfterCommit } from "../src/extraction/copy-item-text.js";
import { candidateParams, claimNext, insertLibraryFile, itemExtractionRow, itemSegmentsOf, seedItemExtraction } from "./extraction-helpers.js";
import { seedUser } from "./group-helpers.js";
import { freshDb } from "./helpers.js";

const fakeLog = () => ({ warn: vi.fn() });
const asLog = (log: ReturnType<typeof fakeLog>) => log as unknown as FastifyBaseLogger;
const segments = [
  { number: 1, source: "text_layer", text: "first page" },
  { number: 2, source: "ocr", text: "scanned page", label: "ii" },
  { number: 3, source: "none" },
] as const;

async function setup() {
  const { db, pool } = await freshDb();
  const alice = await seedUser(db);
  const file = (ageSeconds?: number) => insertLibraryFile(db, { ownerId: alice.id }, ageSeconds === undefined ? {} : { ageSeconds });
  return { db, pool, file };
}

describe("copyItemTextsAfterCommit", () => {
  it("copies the result with every segment, but not the attempt in flight", async () => {
    const { db, pool, file } = await setup();
    const [from, to] = [await file(), await file()];
    await seedItemExtraction(db, from, { status: "partial", truncatedReason: "max_pages", pageCount: 9, pagesWithoutText: 1, reextract: true, attempts: 2, segments });
    await pool.query("update space_item_extractions set claimed_at = now() where item_id = $1", [from]);
    const log = fakeLog();
    await copyItemTextsAfterCommit({ db, log: asLog(log) }, [{ fromItemId: from, toItemId: to }]);
    expect(await itemExtractionRow(pool, to)).toEqual({ ...(await itemExtractionRow(pool, from)), attempts: 0, claimed_at: null });
    expect(await itemSegmentsOf(pool, to)).toEqual(await itemSegmentsOf(pool, from));
    expect(await itemSegmentsOf(pool, to)).toHaveLength(3);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("a pending source and a source without a row copy nothing, so the sweep picks the new file up", async () => {
    const { db, pool, file } = await setup();
    const [pending, none] = [await file(500), await file(400)];
    await seedItemExtraction(db, pending, { status: "pending", attempts: 1 });
    await pool.query("update space_item_extractions set claimed_at = now() where item_id = $1", [pending]);
    const [a, b] = [await file(20), await file(10)];
    await copyItemTextsAfterCommit({ db, log: asLog(fakeLog()) }, [{ fromItemId: pending, toItemId: a }, { fromItemId: none, toItemId: b }]);
    expect(await itemExtractionRow(pool, a)).toBeUndefined();
    expect(await itemExtractionRow(pool, b)).toBeUndefined();
    const picked = [await claimNext(db, candidateParams()), await claimNext(db, candidateParams())];
    expect(picked.map(c => c?.file)).toEqual([{ kind: "item", itemId: b }, { kind: "item", itemId: a }]);
  });

  it("leaves a row the sweep made first untouched, segments included", async () => {
    const { db, pool, file } = await setup();
    const [from, to] = [await file(), await file()];
    await seedItemExtraction(db, from, { status: "done", segments });
    await seedItemExtraction(db, to, { status: "done", segments: [{ number: 1, source: "text_layer", text: "own" }] });
    const before = [await itemExtractionRow(pool, to), await itemSegmentsOf(pool, to)];
    await copyItemTextsAfterCommit({ db, log: asLog(fakeLog()) }, [{ fromItemId: from, toItemId: to }]);
    expect([await itemExtractionRow(pool, to), await itemSegmentsOf(pool, to)]).toEqual(before);
  });

  it("logs a file that can't be copied and goes on with the next one", async () => {
    const { db, pool, file } = await setup();
    const [from, to] = [await file(), await file()];
    await seedItemExtraction(db, from, { status: "done", segments });
    const gone = "00000000-0000-4000-8000-000000000001";
    const log = fakeLog();
    await copyItemTextsAfterCommit({ db, log: asLog(log) }, [{ fromItemId: from, toItemId: gone }, { fromItemId: from, toItemId: to }]);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]![0]).toMatchObject({ code: "23503", itemId: gone });
    expect(await itemSegmentsOf(pool, to)).toHaveLength(3);
  });

  it("stops after 10 s in total", async () => {
    const { db, pool, file } = await setup();
    const [from, a, b] = [await file(), await file(), await file()];
    await seedItemExtraction(db, from, { status: "done", segments });
    const times = [0, 9_999, 10_000];
    await copyItemTextsAfterCommit({ db, log: asLog(fakeLog()) }, [{ fromItemId: from, toItemId: a }, { fromItemId: from, toItemId: b }], () => times.shift()!);
    expect(await itemSegmentsOf(pool, a)).toHaveLength(3);
    expect(await itemExtractionRow(pool, b)).toBeUndefined();
  });
});
