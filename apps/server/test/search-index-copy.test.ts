// Rollback proof: `afterWriteForTest` throws after the index and state rows are written - `note-copy-files-copied` fires before the
// transaction, so it cannot prove that already-written index rows are rolled back.
import { describe, expect, it } from "vitest";
import { eq, ne } from "drizzle-orm";
import { buildTestApp } from "./helpers.js";
import { cookieOf, seedNote, seedUser } from "./group-helpers.js";
import { noteSearchSections, noteSearchState, notes, uploads } from "../src/db/schema.js";
import { extractForIndex, writeSearchIndex } from "../src/notes/search-index.js";
import { searchDoc } from "./search-doc.js";
import { indexRows, seedNoteState, stateRow } from "./search-helpers.js";
import { loadDoc, seedUpload } from "./copy-helpers.js";
import { attachmentIndexRows, insertAttachmentIndexRows, seedExtraction, uploadBlock } from "./attachment-search-helpers.js";

const copy = async (app: Awaited<ReturnType<typeof buildTestApp>>["app"], noteId: string, userId: string) =>
  app.inject({ method: "POST", url: `/api/notes/${noteId}/copy`, cookies: await cookieOf(userId), payload: {} });

describe("copy", () => {
  it("copying a note with content -> the new note is searchable at once, source_version = 1", async () => {
    const { app, db } = await buildTestApp();
    const u = await seedUser(db);
    const src = await seedNote(db, { ownerId: u.id }, { title: "Src" });
    await seedNoteState(db, src.id, searchDoc([{ id: "p", text: "copy-alpha" }, { id: "h", type: "heading", text: "H" }, { id: "q", text: "copy-bravo" }]), 1);
    const res = await copy(app, src.id, u.id);
    expect(res.statusCode).toBe(201);
    const id = res.json().id as string;
    expect((await indexRows(db, id)).map(r => [r.sectionId, r.body])).toEqual([["_top", "copy-alpha"], ["h", "H\ncopy-bravo"]]);
    expect(await stateRow(db, id)).toMatchObject({ sourceVersion: 1, capped: false });
  });

  it("rollback proof: afterWriteForTest throws after the index is written -> copy fails, the new note does not exist, neither table has any row for it", async () => {
    const boom = async (): Promise<void> => { throw new Error("after-write boom"); };
    const { app, db } = await buildTestApp({ searchIndexHooks: { afterWriteForTest: boom } });
    const u = await seedUser(db);
    const src = await seedNote(db, { ownerId: u.id }, { title: "Src" });
    await seedNoteState(db, src.id, searchDoc([{ id: "p", text: "rollback-me" }]), 1);
    const res = await copy(app, src.id, u.id);
    expect(res.statusCode).toBe(500);
    expect(await db.select({ id: notes.id }).from(notes).where(ne(notes.id, src.id))).toEqual([]);
    expect(await db.select().from(noteSearchSections).where(ne(noteSearchSections.noteId, src.id))).toEqual([]);
    expect(await db.select().from(noteSearchState).where(ne(noteSearchState.noteId, src.id))).toEqual([]);
  });

  it("copy remaps upload ids and recomputes the hash", async () => {
    const { app, db, uploadsDir } = await buildTestApp();
    const u = await seedUser(db);
    const src = await seedNote(db, { ownerId: u.id }, { title: "Src" });
    const other = await seedNote(db, { ownerId: u.id }, { title: "Other" });
    const own = await seedUpload(db, uploadsDir, src.id, u.id, undefined, { mime: "application/pdf", fileName: "own.pdf" });
    const foreign = await seedUpload(db, uploadsDir, other.id, u.id, undefined, { mime: "application/pdf", fileName: "foreign.pdf" });
    await seedExtraction(db, own, { status: "done", segments: [{ number: 1, source: "text_layer", text: "own text" }] });
    const blocks = [{ id: "p", text: "copy-files" }, uploadBlock("f1", own), uploadBlock("f2", foreign)];
    await seedNoteState(db, src.id, searchDoc(blocks), 1);
    expect(await writeSearchIndex(db, src.id, 1, extractForIndex(searchDoc(blocks)))).toBe("written");
    await insertAttachmentIndexRows(db, src.id, own, [{ sectionId: "p1", ord: 0, body: "own text" }]);
    await db.update(noteSearchState).set({ attachmentsDirty: false }).where(eq(noteSearchState.noteId, src.id));
    const srcState = await stateRow(db, src.id);
    const srcRows = await attachmentIndexRows(db, src.id);

    const res = await copy(app, src.id, u.id);
    expect(res.statusCode).toBe(201);
    const id = res.json().id as string;
    const [copied] = await db.select({ id: uploads.id }).from(uploads).where(eq(uploads.noteId, id));
    expect(copied).toBeDefined();
    const state = await stateRow(db, id);
    expect(state!.uploadIds).toEqual([copied!.id, foreign].sort());
    expect(state!.contentHash).toBe(extractForIndex((await loadDoc(db, id))!).contentHash);
    expect(state!.attachmentsDirty).toBe(true);
    expect(await attachmentIndexRows(db, id)).toEqual([]);
    expect(await stateRow(db, src.id)).toEqual(srcState);
    expect(await attachmentIndexRows(db, src.id)).toEqual(srcRows);
  });

  it("copying a note that was never opened (no note_states) -> 201, the new note has a state row and 0 section rows", async () => {
    const { app, db } = await buildTestApp();
    const u = await seedUser(db);
    const src = await seedNote(db, { ownerId: u.id }, { title: "Never opened" });
    const res = await copy(app, src.id, u.id);
    expect(res.statusCode).toBe(201);
    const id = res.json().id as string;
    expect(await indexRows(db, id)).toEqual([]);
    expect(await stateRow(db, id)).toMatchObject({ sourceVersion: 1, indexedUnits: 0, capped: false });
    expect(await db.select().from(noteSearchState).where(eq(noteSearchState.noteId, src.id))).toEqual([]);
  });
});
