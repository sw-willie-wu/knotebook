// #664: the note index transaction keeps `upload_ids` and the attachment rows in step with the document.
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { freshDb } from "./helpers.js";
import { seedNote, seedUser } from "./group-helpers.js";
import type { Db } from "../src/db/index.js";
import { noteSearchState } from "../src/db/schema.js";
import { writeSearchIndex } from "../src/notes/search-index.js";
import { searchDoc, type Blk } from "./search-doc.js";
import { extractOf, indexRows, seedNoteState, setNoteState, stateRow } from "./search-helpers.js";
import { attachmentIndexRows, insertAttachmentIndexRows, insertUpload, seedExtraction, uploadBlock } from "./attachment-search-helpers.js";

async function setup() {
  const { db } = await freshDb();
  const u = await seedUser(db);
  const n = await seedNote(db, { ownerId: u.id });
  const [u1, u2] = [await insertUpload(db, n.id, u.id), await insertUpload(db, n.id, u.id)];
  for (const id of [u1, u2]) await seedExtraction(db, id, { status: "done", segments: [{ number: 1, source: "text_layer", text: `text of ${id}` }] });
  return { db, userId: u.id, noteId: n.id, u1: u1!, u2: u2! };
}

async function index(db: Db, noteId: string, version: number, blocks: Blk[]): Promise<string> {
  if (version === 1) await seedNoteState(db, noteId, searchDoc(blocks), 1);
  else await setNoteState(db, noteId, searchDoc(blocks), version);
  return writeSearchIndex(db, noteId, version, extractOf(blocks));
}

const setDirty = (db: Db, noteId: string, dirty: boolean) =>
  db.update(noteSearchState).set({ attachmentsDirty: dirty }).where(eq(noteSearchState.noteId, noteId));

const page = (body: string) => [{ sectionId: "p1", ord: 0, heading: "", body }];

describe("attachment rows follow the document", () => {
  it("removing the block deletes that upload's rows in the same transaction", async () => {
    const { db, noteId, u1, u2 } = await setup();
    expect(await index(db, noteId, 1, [{ id: "p", text: "intro" }, uploadBlock("f1", u1), uploadBlock("f2", u2)])).toBe("written");
    await insertAttachmentIndexRows(db, noteId, u1, page("first file"));
    await insertAttachmentIndexRows(db, noteId, u2, page("second file"));
    await setDirty(db, noteId, false);

    expect(await index(db, noteId, 2, [{ id: "p", text: "intro" }, uploadBlock("f2", u2)])).toBe("written");
    expect((await attachmentIndexRows(db, noteId)).map(r => [r.sourceId, r.body])).toEqual([[u2, "second file"]]);
    expect(await stateRow(db, noteId)).toMatchObject({ uploadIds: [u2], attachmentsDirty: false });
    expect((await indexRows(db, noteId)).filter(r => r.sourceKind === "note").map(r => r.body)).toEqual(["intro"]);
  });

  it("removing every block deletes every attachment row", async () => {
    const { db, noteId, u1, u2 } = await setup();
    await index(db, noteId, 1, [uploadBlock("f1", u1), uploadBlock("f2", u2)]);
    await insertAttachmentIndexRows(db, noteId, u1, page("first file"));
    await insertAttachmentIndexRows(db, noteId, u2, page("second file"));
    expect(await index(db, noteId, 2, [{ id: "p", text: "no files" }])).toBe("written");
    expect(await attachmentIndexRows(db, noteId)).toEqual([]);
    expect((await stateRow(db, noteId))!.uploadIds).toEqual([]);
  });

  it("adding a block sets attachments_dirty", async () => {
    const { db, noteId, u1, u2 } = await setup();
    await index(db, noteId, 1, [{ id: "p", text: "intro" }, uploadBlock("f1", u1)]);
    await insertAttachmentIndexRows(db, noteId, u1, page("first file"));
    await setDirty(db, noteId, false);
    expect(await index(db, noteId, 2, [{ id: "p", text: "intro" }, uploadBlock("f1", u1), uploadBlock("f2", u2)])).toBe("written");
    expect(await stateRow(db, noteId)).toMatchObject({ uploadIds: [u1, u2].sort(), attachmentsDirty: true });
    expect((await attachmentIndexRows(db, noteId)).map(r => r.sourceId)).toEqual([u1]);
  });

  it("swapping one linked upload for another keeps the count but drops the old rows and sets attachments_dirty", async () => {
    const { db, userId, noteId, u1, u2 } = await setup();
    const u3 = await insertUpload(db, noteId, userId);
    await index(db, noteId, 1, [uploadBlock("f1", u1), uploadBlock("f2", u2)]);
    await insertAttachmentIndexRows(db, noteId, u1, page("first file"));
    await insertAttachmentIndexRows(db, noteId, u2, page("second file"));
    await setDirty(db, noteId, false);
    expect(await index(db, noteId, 2, [uploadBlock("f1", u3), uploadBlock("f2", u2)])).toBe("written");
    expect((await attachmentIndexRows(db, noteId)).map(r => r.sourceId)).toEqual([u2]);
    expect(await stateRow(db, noteId)).toMatchObject({ uploadIds: [u2, u3].sort(), attachmentsDirty: true });
  });

  it("a new state row with attachments starts dirty", async () => {
    const { db, noteId, u1 } = await setup();
    expect(await index(db, noteId, 1, [uploadBlock("f1", u1)])).toBe("written");
    expect(await stateRow(db, noteId)).toMatchObject({ uploadIds: [u1], attachmentsDirty: true, attachmentUnits: 0, attachmentCapped: false });

    const u = await seedUser(db);
    const plain = await seedNote(db, { ownerId: u.id });
    expect(await index(db, plain.id, 1, [{ id: "p", text: "no files" }])).toBe("written");
    expect(await stateRow(db, plain.id)).toMatchObject({ uploadIds: [], attachmentsDirty: false });
  });

  it("dirty stays true when nothing is added", async () => {
    const { db, noteId, u1, u2 } = await setup();
    await index(db, noteId, 1, [uploadBlock("f1", u1), uploadBlock("f2", u2)]);
    await insertAttachmentIndexRows(db, noteId, u2, page("second file"));
    expect((await stateRow(db, noteId))!.attachmentsDirty).toBe(true);
    expect(await index(db, noteId, 2, [{ id: "p", text: "edited" }, uploadBlock("f1", u1)])).toBe("written");
    expect(await stateRow(db, noteId)).toMatchObject({ uploadIds: [u1], attachmentsDirty: true });
    expect(await attachmentIndexRows(db, noteId)).toEqual([]);
  });

  it("unchanged hash leaves attachment rows and dirty alone", async () => {
    const { db, noteId, u1, u2 } = await setup();
    const blocks = [{ id: "p", text: "intro" }, uploadBlock("f1", u1)];
    await index(db, noteId, 1, blocks);
    // A row for an upload the document doesn't link: only a write that replaces the rows would delete it.
    await insertAttachmentIndexRows(db, noteId, u1, page("first file"));
    await insertAttachmentIndexRows(db, noteId, u2, page("second file"));
    await setDirty(db, noteId, false);
    const before = await attachmentIndexRows(db, noteId);
    expect(await index(db, noteId, 2, blocks)).toBe("unchanged");
    expect(await attachmentIndexRows(db, noteId)).toEqual(before);
    expect(await stateRow(db, noteId)).toMatchObject({ sourceVersion: 2, uploadIds: [u1], attachmentsDirty: false });
  });

  it("stale skip changes nothing", async () => {
    const { db, noteId, u1, u2 } = await setup();
    await index(db, noteId, 1, [uploadBlock("f1", u1), uploadBlock("f2", u2)]);
    await insertAttachmentIndexRows(db, noteId, u1, page("first file"));
    await insertAttachmentIndexRows(db, noteId, u2, page("second file"));
    await setDirty(db, noteId, false);
    const rowsBefore = await attachmentIndexRows(db, noteId);
    const stateBefore = await stateRow(db, noteId);
    await setNoteState(db, noteId, searchDoc([uploadBlock("f2", u2)]), 3);
    let versionRead = false;
    const out = await writeSearchIndex(db, noteId, 2, extractOf([uploadBlock("f2", u2)]), { hooks: { afterVersionReadForTest: async () => { versionRead = true; } } });
    expect(out).toBe("stale");
    expect(versionRead).toBe(true);
    expect(await attachmentIndexRows(db, noteId)).toEqual(rowsBefore);
    expect(await stateRow(db, noteId)).toEqual(stateBefore);
  });
});
