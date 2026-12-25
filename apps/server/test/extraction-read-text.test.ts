import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { notes, spaceItems } from "../src/db/schema.js";
import type { Db } from "../src/db/index.js";
import { readSpaceItemPart, readUploadPart, type ReadPartResult } from "../src/extraction/read-text.js";
import { freshDb } from "./helpers.js";
import { seedGroup, seedNote, seedRole, seedShare, seedUser, setMemberRole } from "./group-helpers.js";
import { DOCX, PDF, insertLibraryFile, insertUpload, seedExtraction, seedItemExtraction } from "./extraction-helpers.js";
import { referenceItem, seedLibraryFileWithText } from "./reference-text-helpers.js";

const FORMATS = [PDF, DOCX, "text/plain"];
const NOT_FOUND: ReadPartResult = { kind: "not_found" };

const viaNote = (db: Db, userId: string, itemId: string, noteId: string, sectionId?: string) =>
  readSpaceItemPart(db, { userId, itemId, via: { noteId } }, sectionId === undefined ? {} : { sectionId }, FORMATS);
const asMember = (db: Db, userId: string, itemId: string) => readSpaceItemPart(db, { userId, itemId, via: "member" }, {}, FORMATS);
const textOf = (r: ReadPartResult) => (r.kind === "ok" ? r.part.text : r.kind);

async function uploadWithText(db: Db, noteId: string, uploaderId: string, text: string) {
  const id = await insertUpload(db, noteId, uploaderId);
  await seedExtraction(db, id, { status: "done", segments: [{ number: 1, source: "text_layer", text }] });
  return id;
}

describe("readUploadPart", () => {
  it("an unreadable note, and an upload of another unreadable note, are not_found; an upload of another readable note is read", async () => {
    const { db } = await freshDb();
    const [me, other] = await Promise.all([seedUser(db), seedUser(db)]);
    const mine = await seedNote(db, { ownerId: me.id });
    const hidden = await seedNote(db, { ownerId: other.id });
    const shared = await seedNote(db, { ownerId: other.id });
    await seedShare(db, shared.id, me.id, "viewer");
    const own = await uploadWithText(db, mine.id, me.id, "own words");
    const hiddenUpload = await uploadWithText(db, hidden.id, other.id, "hidden words");
    const sharedUpload = await uploadWithText(db, shared.id, other.id, "shared words");
    const read = (noteId: string, uploadId: string) => readUploadPart(db, { userId: me.id, noteId, uploadId }, {}, FORMATS);

    expect(textOf(await read(mine.id, own))).toBe("own words");
    expect(textOf(await read(mine.id, sharedUpload))).toBe("shared words");
    expect(await read(hidden.id, hiddenUpload)).toEqual(NOT_FOUND);
    expect(await read(hidden.id, own)).toEqual(NOT_FOUND);
    expect(await read(mine.id, hiddenUpload)).toEqual(NOT_FOUND);
    expect(await read(mine.id, randomUUID())).toEqual(NOT_FOUND);
    expect(await read(mine.id, "not-a-uuid")).toEqual(NOT_FOUND);
  });
});

describe("readSpaceItemPart", () => {
  /**
   * alice is an admin of G, which holds F (pages 1–2). N1 in G references F, N2 in G does not, T in G references F and is in the
   * trash. alice's personal note P references F, from another space. bob is in G with a role that only reads notes, so he is not a
   * library member. carol has a viewer share of P and is not in G; dave is in neither.
   */
  async function scene() {
    const { db } = await freshDb();
    const [alice, bob, carol, dave] = await Promise.all([seedUser(db), seedUser(db), seedUser(db), seedUser(db)]);
    const g = await seedGroup(db, "G", [{ userId: alice.id, role: "admin" }, { userId: bob.id, role: "member" }]);
    await setMemberRole(db, g.id, bob.id, await seedRole(db, g.id, "Reader", { canRead: true }));
    const f = await seedLibraryFileWithText(db, { groupId: g.id }, [{ number: 1, text: "first page" }, { number: 2, text: "second page" }]);
    const n1 = await seedNote(db, { groupId: g.id });
    const n2 = await seedNote(db, { groupId: g.id });
    const t = await seedNote(db, { groupId: g.id });
    const p = await seedNote(db, { ownerId: alice.id });
    for (const n of [n1, t, p]) await referenceItem(db, n.id, f);
    await seedShare(db, p.id, carol.id, "viewer");
    await db.update(notes).set({ deletedAt: new Date() }).where(eq(notes.id, t.id));
    return { db, g, f, n1, n2, t, p, alice, bob, carol, dave };
  }

  it("via a note: needs the note to reference the item and to be readable; a library member of another space can read through a note that references it", async () => {
    const { db, f, n1, n2, p, alice, bob, carol, dave } = await scene();
    expect(textOf(await viaNote(db, bob.id, f, n1.id))).toBe("first page");
    expect(await viaNote(db, bob.id, f, n2.id)).toEqual(NOT_FOUND);
    expect(await viaNote(db, dave.id, f, n1.id)).toEqual(NOT_FOUND);
    expect(textOf(await viaNote(db, alice.id, f, n1.id))).toBe("first page");
    // A member, through a note in the item's own space that doesn't reference it.
    expect(await viaNote(db, alice.id, f, n2.id)).toEqual(NOT_FOUND);
    expect(textOf(await viaNote(db, alice.id, f, p.id))).toBe("first page");
    expect(await viaNote(db, carol.id, f, p.id)).toEqual(NOT_FOUND);
    expect(await viaNote(db, alice.id, randomUUID(), n1.id)).toEqual(NOT_FOUND);
    expect(await viaNote(db, alice.id, "not-a-uuid", n1.id)).toEqual(NOT_FOUND);
    expect(await viaNote(db, alice.id, f, randomUUID())).toEqual(NOT_FOUND);
  });

  it("via a trashed note: only a caller with a right over that note in the trash, as for opening the file through it", async () => {
    const { db, f, t, alice, bob } = await scene();
    expect(textOf(await viaNote(db, alice.id, f, t.id))).toBe("first page");
    expect(await viaNote(db, bob.id, f, t.id)).toEqual(NOT_FOUND);
  });

  it("as a member: only library members read, without a note", async () => {
    const { db, f, alice, bob } = await scene();
    expect(textOf(await asMember(db, alice.id, f))).toBe("first page");
    expect(await asMember(db, bob.id, f)).toEqual(NOT_FOUND);
    expect(await asMember(db, alice.id, randomUUID())).toEqual(NOT_FOUND);
  });

  it("a link item, a mime the extractor doesn't read with no row yet, and a deleted item are not_found; pending, failed and unsupported are not_extracted", async () => {
    const { db, g, n1, alice } = await scene();
    const referenced = async (id: string) => {
      await referenceItem(db, n1.id, id);
      return id;
    };
    const [link] = await db.insert(spaceItems).values({ groupId: g.id, kind: "link", url: "https://example.com/x", title: "x" }).returning({ id: spaceItems.id });
    const linkId = await referenced(link!.id);
    const word = await referenced(await insertLibraryFile(db, { groupId: g.id }, { mime: "application/msword" }));
    const fresh = await referenced(await insertLibraryFile(db, { groupId: g.id }));
    const withRow = async (row: Parameters<typeof seedItemExtraction>[2]) => {
      const id = await referenced(await insertLibraryFile(db, { groupId: g.id }));
      await seedItemExtraction(db, id, row);
      return id;
    };
    const pending = await withRow({ status: "pending" });
    const failed = await withRow({ status: "failed", errorCode: "encrypted" });
    const unsupported = await withRow({ status: "unsupported", errorCode: "unsupported_type" });
    const redone = await withRow({ status: "done", reextract: true, segments: [{ number: 1, source: "text_layer", text: "old text" }] });
    const deleted = await withRow({ status: "done", segments: [{ number: 1, source: "text_layer", text: "gone" }] });
    expect(textOf(await viaNote(db, alice.id, deleted, n1.id))).toBe("gone");
    await db.delete(spaceItems).where(eq(spaceItems.id, deleted));

    expect(await viaNote(db, alice.id, linkId, n1.id)).toEqual(NOT_FOUND);
    expect(await viaNote(db, alice.id, word, n1.id)).toEqual(NOT_FOUND);
    expect(await viaNote(db, alice.id, deleted, n1.id)).toEqual(NOT_FOUND);
    expect(await viaNote(db, alice.id, fresh, n1.id)).toEqual({ kind: "not_extracted", status: "pending", errorCode: null });
    expect(await readSpaceItemPart(db, { userId: alice.id, itemId: fresh, via: { noteId: n1.id } }, {}, [])).toEqual(NOT_FOUND);
    expect(await viaNote(db, alice.id, pending, n1.id)).toEqual({ kind: "not_extracted", status: "pending", errorCode: null });
    expect(await viaNote(db, alice.id, failed, n1.id)).toEqual({ kind: "not_extracted", status: "failed", errorCode: "encrypted" });
    expect(await viaNote(db, alice.id, unsupported, n1.id)).toEqual({ kind: "not_extracted", status: "unsupported", errorCode: null });
    expect(textOf(await viaNote(db, alice.id, redone, n1.id))).toBe("old text");
  });

  it("reads the first part when sectionId is omitted, a named part, and names the next part; a nameless file gets its served name", async () => {
    const { db, g, f, n1, alice } = await scene();
    const first = await viaNote(db, alice.id, f, n1.id);
    expect(first).toEqual({
      kind: "ok",
      file: { id: f, name: "report.pdf", mime: PDF },
      status: "done",
      truncatedReason: null,
      parts: 2,
      part: { ord: 0, kind: "page", number: 1, label: "", format: "text", source: "text_layer", text: "first page" },
      nextSectionId: "p2",
    });
    const second = await viaNote(db, alice.id, f, n1.id, "p2");
    expect(second).toMatchObject({ kind: "ok", part: { number: 2, text: "second page" }, nextSectionId: null });
    expect(await viaNote(db, alice.id, f, n1.id, "p9")).toEqual({ kind: "section_not_found", requested: true });
    expect(await viaNote(db, alice.id, f, n1.id, "s1")).toEqual({ kind: "section_not_found", requested: true });

    const nameless = await seedLibraryFileWithText(db, { groupId: g.id }, [{ kind: "slide", number: 3, text: "scan", source: "ocr", label: "Intro" }], { fileName: null, status: "partial" });
    await referenceItem(db, n1.id, nameless);
    const r = await viaNote(db, alice.id, nameless, n1.id);
    expect(r).toMatchObject({ kind: "ok", file: { name: `${nameless}.pdf` }, status: "partial", part: { kind: "slide", number: 3, label: "Intro", source: "ocr" } });

    const empty = await seedLibraryFileWithText(db, { groupId: g.id }, []);
    await referenceItem(db, n1.id, empty);
    expect(await viaNote(db, alice.id, empty, n1.id)).toEqual({ kind: "section_not_found", requested: false });
  });
});
