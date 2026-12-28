import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { FileTextStateDto, NoteFileTextStatesDto, SpaceItemsPageDto } from "@knotebook/shared";
import { spaceItems } from "../src/db/schema.js";
import type { ExtractorHealth } from "../src/extraction/contract.js";
import { EXTRACTION_KICK_DEBOUNCE_MS } from "../src/extraction/sweep.js";
import type { FileTextContext } from "../src/extraction/text-state.js";
import { queueRetryInTx } from "../src/extraction/tx/retry.js";
import { searchNotesForUser } from "../src/notes/search-query.js";
import { seedTokenForUser } from "./editing-helpers.js";
import {
  claimNext, extractionRow, extractionScene, insertLibraryFile, insertUpload, itemExtractionRow, itemSnapshot, PDF, pdfOfSize, seedExtraction, seedItemExtraction, seg, snapshot,
  successBody, writeResult, type ExtractionSceneOptions, type SeedRow,
} from "./extraction-helpers.js";
import { cookieOf, seedGroup, seedNote, seedRole, seedShare, seedUser, setMemberRole, waitForBlockedOrSettled } from "./group-helpers.js";
import { loadExample } from "./helpers/fake-extractor.js";
import { referenceItem } from "./reference-text-helpers.js";
import { seedIndexedNote } from "./search-helpers.js";

type Source = "item" | "upload";

const MIB = 1_048_576;
const PENDING = { textState: { state: "pending" } };
const ENCRYPTED: SeedRow = { status: "failed", errorCode: "encrypted" };
const CUT: SeedRow = { status: "partial", truncatedReason: "time", pageCount: 9, segments: [{ number: 1, source: "text_layer", text: "kestrelword" }] };
const DONE: SeedRow = { status: "done", segments: [{ number: 1, source: "text_layer" }] };
const TOO_LARGE = { error: { code: "text_retry_too_large", message: "This file is still larger than the site reads text from." } };
const UNAVAILABLE = { error: { code: "text_retry_unavailable", message: "The text of this file can't be read again right now." } };
const NO_FILE = { error: { code: "not_found", message: "No file with that id." } };

const urlOf = (source: Source, id: string) => (source === "item" ? `/api/space-items/${id}/text-retry` : `/api/uploads/${id}/text-retry`);

async function scene(opts: ExtractionSceneOptions & { connect?: boolean } = {}) {
  const { connect = true, ...rest } = opts;
  const s = await extractionScene({ health: loadExample("health.ocr") as ExtractorHealth, ...rest });
  if (connect) await s.service.health()?.checkNow();
  /** Alice's: a file of her library, or an attachment of her note. */
  const file = async (source: Source, row: SeedRow | null, o: { mime?: string; size?: number } = {}) => {
    const id = source === "item" ? await insertLibraryFile(s.db, { ownerId: s.alice.id }, o) : await insertUpload(s.db, s.note.id, s.alice.id, o);
    if (row !== null) await (source === "item" ? seedItemExtraction : seedExtraction)(s.db, id, row);
    return id;
  };
  const retry = async (source: Source, id: string, userId = s.alice.id) => s.app.inject({ method: "POST", url: urlOf(source, id), cookies: await cookieOf(userId) });
  const rowOf = (source: Source, id: string) => (source === "item" ? itemExtractionRow : extractionRow)(s.pool, id);
  const snapshotOf = (source: Source, id: string) => (source === "item" ? itemSnapshot : snapshot)(s.pool, [id]);
  const stateOf = async (source: Source, id: string): Promise<FileTextStateDto | undefined> => {
    const url = source === "item" ? "/api/spaces/me/items?kind=file" : `/api/notes/${s.note.id}/file-text-states?ids=${id}`;
    const res = await s.app.inject({ method: "GET", url, cookies: s.cookies });
    expect(res.statusCode, res.body).toBe(200);
    if (source === "upload") return (res.json() as NoteFileTextStatesDto).files.find(f => f.uploadId === id)?.textState;
    const item = (res.json() as SpaceItemsPageDto).items.find(i => i.id === id);
    return item?.kind === "file" ? item.textState : undefined;
  };
  const kicks = () => s.timers.calls.filter(ms => ms === EXTRACTION_KICK_DEBOUNCE_MS).length;
  return { ...s, file, retry, rowOf, snapshotOf, stateOf, kicks };
}

describe.each(["item", "upload"] as const)("text retry, %s: which files", source => {
  it("failed, partial and empty ones are queued; the text and the result stay untouched until a new one is there", async () => {
    const s = await scene();
    const rows: Array<[string, SeedRow]> = [
      ["failed", ENCRYPTED],
      ["read in part", CUT],
      ["read without finding any text", { status: "done" }],
      ["too large for the extractor's disk, though under the limit", { status: "failed", errorCode: "too_large" }],
    ];
    for (const [name, row] of rows) {
      const id = await s.file(source, row);
      const before = JSON.parse(await s.snapshotOf(source, id));
      const res = await s.retry(source, id);
      expect(res.statusCode, name).toBe(200);
      expect(res.json(), name).toEqual(PENDING);
      const after = JSON.parse(await s.snapshotOf(source, id));
      expect(before[0].row.reextract_requested_at, name).toBeNull();
      expect(after[0].row.reextract_requested_at, name).toEqual(expect.any(String));
      after[0].row.reextract_requested_at = null;
      expect(after, name).toEqual(before);
      expect(await s.stateOf(source, id), name).toEqual({ state: "pending" });
    }
    expect(s.kicks()).toBe(1);
  });

  it("already waiting: pending, and nothing is written", async () => {
    const s = await scene();
    const rows: Array<[string, SeedRow | null]> = [
      ["never read yet", null],
      ["a pending row", { status: "pending" }],
      ["queued again already", { ...CUT, reextract: true }],
      ["settled by another extractor version", { ...ENCRYPTED, extractorVersion: 2 }],
    ];
    for (const [name, row] of rows) {
      const id = await s.file(source, row);
      const before = await s.snapshotOf(source, id);
      const res = await s.retry(source, id);
      expect(res.statusCode, name).toBe(200);
      expect(res.json(), name).toEqual(PENDING);
      expect(await s.snapshotOf(source, id), name).toBe(before);
    }
    expect(s.kicks()).toBe(0);
  });

  it("while it is being read: pending, and the claim and its result aren't disturbed", async () => {
    const s = await scene();
    const id = await s.file(source, { ...CUT, reextract: true });
    const claim = await claimNext(s.db);
    expect(claim?.file).toMatchObject(source === "item" ? { itemId: id } : { uploadId: id });
    const before = await s.snapshotOf(source, id);
    expect((await s.retry(source, id)).json()).toEqual(PENDING);
    expect(await s.snapshotOf(source, id)).toBe(before);
    expect(await writeResult(s.db, { kind: "success", claim: claim!, body: successBody([seg(1, "text_layer")]) })).toBe("replaced");
    expect(await s.rowOf(source, id)).toMatchObject({ status: "done", reextract_requested_at: null, claimed_at: null });
  });

  it("nothing to read again, or a type that isn't read: 409", async () => {
    const s = await scene();
    const rows: Array<[string, SeedRow | null, string]> = [
      ["read in full", DONE, PDF],
      ["refused by the extractor", { status: "unsupported", errorCode: "unsupported_type" }, PDF],
      ["a type that isn't read", null, "image/png"],
      ["failed, of a type that isn't read any more", ENCRYPTED, "application/x-former"],
    ];
    for (const [name, row, mime] of rows) {
      const id = await s.file(source, row, { mime });
      const before = await s.snapshotOf(source, id);
      const res = await s.retry(source, id);
      expect(res.statusCode, name).toBe(409);
      expect(res.json(), name).toEqual(UNAVAILABLE);
      expect(await s.snapshotOf(source, id), name).toBe(before);
    }
    expect(s.kicks()).toBe(0);
  });

  it("over the smaller of the site's and the extractor's limit: 409, also for a file read in part when the limit was higher", async () => {
    const s = await scene({ connect: false });
    s.fake.health.limits.max_body_bytes = 2 * MIB;
    await s.service.health()!.checkNow();
    const over = await s.file(source, { status: "failed", errorCode: "too_large" }, { size: 2 * MIB + 1 });
    const cut = await s.file(source, CUT, { size: 2 * MIB + 1 });
    const at = await s.file(source, { status: "failed", errorCode: "too_large" }, { size: 2 * MIB });
    for (const id of [over, cut]) {
      const res = await s.retry(source, id);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual(TOO_LARGE);
      expect(await s.rowOf(source, id)).toMatchObject({ reextract_requested_at: null });
    }
    expect((await s.retry(source, at)).statusCode).toBe(200);

    await s.siteLimits.update(s.alice.id, { extractFileMaxMib: 1 });
    const overSite = await s.file(source, { status: "failed", errorCode: "too_large" }, { size: MIB + 1 });
    expect((await s.retry(source, overSite)).json()).toEqual(TOO_LARGE);
  });

  it("without an extractor, or before it has answered once: 409; once it went away the file is queued", async () => {
    const none = await scene({ configured: false });
    expect((await none.retry(source, await none.file(source, ENCRYPTED))).json()).toEqual(UNAVAILABLE);

    const s = await scene({ connect: false });
    const id = await s.file(source, ENCRYPTED);
    const res = await s.retry(source, id);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual(UNAVAILABLE);
    await s.service.health()!.checkNow();
    await s.fake.close();
    expect((await s.service.health()!.checkNow()).status).toBe("unreachable");
    expect((await s.retry(source, id)).json()).toEqual(PENDING);
    expect(await s.rowOf(source, id)).toMatchObject({ reextract_requested_at: expect.any(String) });
  });

  it("a file that was too large is read once the limit was raised and Retry pressed", async () => {
    const s = await scene();
    await s.siteLimits.update(s.alice.id, { extractFileMaxMib: 1 });
    const id = await (source === "item" ? s.uploadToLibrary : s.upload)(pdfOfSize(MIB + 1));
    expect(await s.service.runRound()).toMatchObject({ processed: 1 });
    expect(await s.stateOf(source, id)).toEqual({ state: "failed", reason: "too_large", limitBytes: MIB });
    expect((await s.retry(source, id)).json()).toEqual(TOO_LARGE);
    await s.siteLimits.update(s.alice.id, { extractFileMaxMib: 2 });
    expect(await s.service.runRound()).toMatchObject({ processed: 0 });
    expect((await s.retry(source, id)).statusCode).toBe(200);
    expect(await s.service.runRound()).toMatchObject({ processed: 1 });
    expect(await s.stateOf(source, id)).toEqual({ state: "done" });
    expect(s.extractRequests()).toHaveLength(1);
  });
});

describe("text retry: access", () => {
  it("library file: its owner and a group member who may edit; a reader 403, anyone else 404, also a site admin", async () => {
    const s = await scene();
    const [editor, reader, stranger, admin] = [await seedUser(s.db), await seedUser(s.db), await seedUser(s.db), await seedUser(s.db, { isAdmin: true })];
    const g = await seedGroup(s.db, "G", [{ userId: s.alice.id, role: "admin" }, { userId: editor.id, role: "member" }, { userId: reader.id, role: "member" }]);
    await setMemberRole(s.db, g.id, editor.id, await seedRole(s.db, g.id, "editor", { canRead: true, canEdit: true }));
    await setMemberRole(s.db, g.id, reader.id, await seedRole(s.db, g.id, "reader", { canRead: true }));
    const own = await s.file("item", ENCRYPTED);
    const shared = await insertLibraryFile(s.db, { groupId: g.id });
    await seedItemExtraction(s.db, shared, ENCRYPTED);

    const missing = { error: { code: "not_found", message: "Space item not found." } };
    const refused = await s.retry("item", shared, reader.id);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.code).toBe("forbidden");
    for (const [id, userId] of [[shared, stranger.id], [shared, admin.id], [own, stranger.id], [own, editor.id], [randomUUID(), s.alice.id], ["not-a-uuid", s.alice.id]] as const) {
      const res = await s.retry("item", id, userId);
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual(missing);
    }
    for (const id of [own, shared]) expect(await itemExtractionRow(s.pool, id)).toMatchObject({ reextract_requested_at: null });
    expect((await s.retry("item", shared, editor.id)).statusCode).toBe(200);
    expect((await s.retry("item", own.toUpperCase())).statusCode).toBe(200);
  });

  it("a link in the library is no file: 404", async () => {
    const s = await scene();
    const [link] = await s.db.insert(spaceItems).values({ ownerId: s.alice.id, kind: "link", url: "https://example.com/" }).returning({ id: spaceItems.id });
    const res = await s.retry("item", link!.id);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual(NO_FILE);
  });

  it("attachment: who may edit its note; a viewer, a group reader, a stranger and a note in the trash are 403, an unknown id 404", async () => {
    const s = await scene();
    const [editor, viewer, member, reader, stranger] = [await seedUser(s.db), await seedUser(s.db), await seedUser(s.db), await seedUser(s.db), await seedUser(s.db)];
    await seedShare(s.db, s.note.id, editor.id, "editor");
    await seedShare(s.db, s.note.id, viewer.id, "viewer");
    const g = await seedGroup(s.db, "G", [{ userId: s.alice.id, role: "admin" }, { userId: member.id, role: "member" }, { userId: reader.id, role: "member" }]);
    await setMemberRole(s.db, g.id, reader.id, await seedRole(s.db, g.id, "reader", { canRead: true }));
    const groupNote = await seedNote(s.db, { groupId: g.id });
    const trashed = await seedNote(s.db, { ownerId: s.alice.id });
    await s.pool.query(`update notes set deleted_at = now() where id = $1`, [trashed.id]);
    const seeded = async (noteId: string) => {
      const id = await insertUpload(s.db, noteId, s.alice.id);
      await seedExtraction(s.db, id, ENCRYPTED);
      return id;
    };
    const [inNote, inGroup, inTrash] = [await seeded(s.note.id), await seeded(groupNote.id), await seeded(trashed.id)];

    for (const [id, userId] of [[inNote, viewer.id], [inNote, stranger.id], [inGroup, reader.id], [inGroup, stranger.id], [inTrash, s.alice.id]] as const) {
      const res = await s.retry("upload", id, userId);
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe("forbidden");
      expect(await extractionRow(s.pool, id)).toMatchObject({ reextract_requested_at: null });
    }
    for (const id of [randomUUID(), "not-a-uuid"]) {
      const res = await s.retry("upload", id);
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual(NO_FILE);
    }
    expect((await s.retry("upload", inNote, editor.id)).statusCode).toBe(200);
    expect((await s.retry("upload", inGroup, member.id)).statusCode).toBe(200);
  });

  it.each(["item", "upload"] as const)("an API token isn't accepted (%s)", async source => {
    const s = await scene();
    const id = await s.file(source, ENCRYPTED);
    const { token } = await seedTokenForUser(s.db, s.alice.id, "notes:read notes:write");
    const res = await s.app.inject({ method: "POST", url: urlOf(source, id), headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(401);
    expect(await s.rowOf(source, id)).toMatchObject({ reextract_requested_at: null });
  });

  it("each person's retries of both kinds share one limit, and a refused access costs nothing", async () => {
    const s = await scene();
    const bob = await seedUser(s.db);
    await s.siteLimits.update(s.alice.id, { rateExtractionRetry: 3 });
    const item = await s.file("item", ENCRYPTED);
    const upload = await s.file("upload", ENCRYPTED);
    await seedShare(s.db, s.note.id, bob.id, "viewer");
    for (let i = 0; i < 4; i++) {
      expect((await s.retry("item", item, bob.id)).statusCode).toBe(404);
      expect((await s.retry("upload", upload, bob.id)).statusCode).toBe(403);
    }
    const bobs = await insertLibraryFile(s.db, { ownerId: bob.id });
    await seedItemExtraction(s.db, bobs, ENCRYPTED);
    for (let i = 0; i < 3; i++) expect((await s.retry("item", bobs, bob.id)).statusCode).toBe(200);
    expect((await s.retry("item", bobs, bob.id)).statusCode).toBe(429);
    expect((await s.retry("item", item, bob.id)).statusCode).toBe(404);
    expect((await s.retry("upload", upload, bob.id)).statusCode).toBe(403);

    expect((await s.retry("item", item)).statusCode).toBe(200);
    expect((await s.retry("upload", upload)).statusCode).toBe(200);
    expect((await s.retry("item", item)).statusCode).toBe(200);
    const refused = await s.retry("upload", upload);
    expect(refused.statusCode).toBe(429);
    expect(refused.json().error.code).toBe("too_many_requests");
  });
});

describe("text retry: the text during a retry", () => {
  it("a file read in part is found by its text before, during and after a retry that fails, and stays partial", async () => {
    const s = await scene();
    const item = await s.file("item", CUT);
    const note = await seedIndexedNote(s.db, { ownerId: s.alice.id }, "n", [{ id: "p", text: "nothing" }]);
    await referenceItem(s.db, note.id, item);
    const found = async () =>
      (await searchNotesForUser(s.db, { userId: s.alice.id, terms: ["kestrelword"], mode: "all", limit: 20, includeAttachments: true })).rows.map(r => r.id);
    const before = await s.stateOf("item", item);
    expect(before).toMatchObject({ state: "partial", reason: "time" });
    expect(await found()).toEqual([note.id]);
    expect((await s.retry("item", item)).statusCode).toBe(200);
    expect(await found()).toEqual([note.id]);
    const claim = await claimNext(s.db);
    expect(await found()).toEqual([note.id]);
    const version = { extractorVersion: 1, flavor: "ocr", toolRelease: "0.22.0" } as const;
    expect(await writeResult(s.db, { kind: "final_failure", claim: claim!, status: "failed", errorCode: "timeout", version })).toBe("failed_kept");
    expect(await found()).toEqual([note.id]);
    expect(await s.stateOf("item", item)).toEqual(before);
  });
});

describe.each(["item", "upload"] as const)("text retry, %s: at the same time", source => {
  const ctx: FileTextContext = { formats: [PDF], extractorVersion: 1, maxBytes: MIB };

  it("two retries queue the file once", async () => {
    const s = await scene();
    const id = await s.file(source, ENCRYPTED);
    let second: Promise<string> | undefined;
    const first = await s.db.transaction(async tx => {
      const outcome = await queueRetryInTx(tx, source, id, ctx);
      second = s.db.transaction(other => queueRetryInTx(other, source, id, ctx));
      expect(await waitForBlockedOrSettled(s.pool, second)).toBe("blocked");
      return outcome;
    });
    expect(first).toBe("queued");
    expect(await second).toBe("already_pending");
  });

  it("a delete that a retry had to wait for: 404", async () => {
    const s = await scene();
    const id = await s.file(source, ENCRYPTED);
    const holder = await s.pool.connect();
    let res: ReturnType<typeof s.retry>;
    try {
      await holder.query("begin");
      await holder.query(`delete from ${source === "item" ? "space_items" : "uploads"} where id = $1`, [id]);
      res = s.retry(source, id);
      expect(await waitForBlockedOrSettled(s.pool, res)).toBe("blocked");
      await holder.query("commit");
    } catch (e) {
      await holder.query("rollback");
      throw e;
    } finally {
      holder.release();
    }
    expect((await res).statusCode).toBe(404);
    expect((await res).json()).toEqual(NO_FILE);
  });

  it("locks nothing but the extraction row", async () => {
    const s = await scene();
    const id = await s.file(source, ENCRYPTED);
    await s.db.transaction(async tx => {
      expect(await queueRetryInTx(tx, source, id, ctx)).toBe("queued");
      await s.pool.query(`select id from ${source === "item" ? "space_items" : "uploads"} where id = $1 for update nowait`, [id]);
      await s.pool.query(`select id from notes where id = $1 for update nowait`, [s.note.id]);
    });
  });
});

describe("text retry: a file deleted before the transaction", () => {
  it("is not found", async () => {
    const s = await scene();
    const ctx: FileTextContext = { formats: [PDF], extractorVersion: 1, maxBytes: MIB };
    const id = await s.file("item", null);
    await s.db.delete(spaceItems).where(eq(spaceItems.id, id));
    for (const source of ["item", "upload"] as const) expect(await s.db.transaction(tx => queueRetryInTx(tx, source, id, ctx))).toBe("not_found");
  });
});
