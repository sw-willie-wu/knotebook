import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import type { ExtractionStatusDto } from "../../packages/shared/src/extraction.js";
import type { NoteSearchMatchDto, NoteSearchResultDto } from "../../packages/shared/src/note-search.js";
import { E2E_ORIGIN } from "../ports.js";
import { ADMIN, createUserViaInvite, loginAs, randomEmail } from "./helpers.js";
import { callTool, callToolOk, closeAgent, createAgent, errorText, type Agent } from "./markdown-helpers.js";
import { pdfWithStubPages } from "./upload-fixtures.js";

// #712. A library file's text is searched straight from its extracted parts, so it becomes searchable once the extraction
// that follows the upload has finished; the first hit is polled for, with room for slow CI machines. Fresh users per test:
// the polling counts against the search limiter (60 per minute per user).

const PASSWORD = "e2e-reference-text-pw";
type Created = { id: string; title: string; slug: string; ownerHandle: string };

async function newUserPage(browser: Browser, admin: Page, displayName: string): Promise<Page> {
  const email = randomEmail();
  await createUserViaInvite(admin, { email, password: PASSWORD, displayName });
  const page = await (await browser.newContext()).newPage();
  await loginAs(page, email, PASSWORD);
  await expect(page).toHaveURL(/\/$/);
  return page;
}

async function adminPage(browser: Browser): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await loginAs(page, ADMIN.email, ADMIN.password);
  await expect(page).toHaveURL(/\/$/);
  return page;
}

async function createNoteViaApi(page: Page, title: string, content: string): Promise<Created> {
  const res = await page.request.post("/api/notes", { data: { title, content } });
  expect(res.status(), `POST /api/notes → ${res.status()} ${await res.text()}`).toBe(201);
  return (await res.json()) as Created;
}

async function search(page: Page, q: string): Promise<NoteSearchResultDto> {
  const res = await page.request.get(`/api/search?q=${encodeURIComponent(q)}&match=body`);
  expect(res.status(), `GET /api/search → ${res.status()} ${await res.text()}`).toBe(200);
  return (await res.json()) as NoteSearchResultDto;
}

const fileTextMatch = (result: NoteSearchResultDto, noteId: string): NoteSearchMatchDto | null =>
  result.hits.find((h) => h.note.id === noteId)?.matches.find((m) => m.reference?.kind !== undefined) ?? null;

async function extractionCounts(request: APIRequestContext): Promise<ExtractionStatusDto["counts"]> {
  const res = await request.get("/api/admin/extraction");
  expect(res.status(), `GET /api/admin/extraction → HTTP ${res.status()}`).toBe(200);
  return ((await res.json()) as ExtractionStatusDto).counts;
}

type McpFile = { id: string; source: string; name: string; noteId?: string; matches: { sectionId: string; machineRecognized?: true }[] };
type FileRead = {
  attachment: { spaceItemId?: string; uploadId?: string; name: string; status: string; parts: number };
  part: { id: string; kind: string; number: number; source: string; machineRecognized?: true; text: string };
  nextSectionId: string | null;
};

test("111-1 a library file uploaded to a note's references is found by its text over REST and MCP, read by part over MCP, and counted as extracted", async ({ browser }) => {
  test.setTimeout(240_000);
  const admin = await adminPage(browser);
  const alice = await newUserPage(browser, admin, "E2E Reference Text Alice");
  let agent: Agent | undefined;
  try {
    // Earlier specs may have left files in the queue; counting from an empty queue makes the expected total exact.
    await expect.poll(async () => (await extractionCounts(admin.request)).pending, { timeout: 60_000 }).toBe(0);
    const before = await extractionCounts(admin.request);

    const stamp = Date.now();
    const layerWord = `kestrel${stamp}`;
    const ocrWord = `osprey${stamp}`;
    const note = await createNoteViaApi(alice, `E2E reference text ${stamp}`, "Quarterly papers.");
    const uploaded = await alice.request.post(`/api/notes/${note.id}/references/files`, {
      headers: { Origin: E2E_ORIGIN },
      multipart: {
        file: {
          name: "report.pdf",
          mimeType: "application/pdf",
          buffer: pdfWithStubPages([
            { text: `Board minutes mention ${layerWord} once.`, source: "text_layer" },
            { text: `A scanned page that names ${ocrWord}.`, source: "ocr" },
          ]),
        },
      },
    });
    expect(uploaded.status(), await uploaded.text()).toBe(201);
    const itemId = ((await uploaded.json()) as { item: { id: string } }).item.id;
    const startedAt = Date.now();

    let match: NoteSearchMatchDto | null = null;
    await test.step("REST search finds the OCR page of the referenced file once it has been extracted", async () => {
      await expect
        .poll(
          async () => {
            match = fileTextMatch(await search(alice, ocrWord), note.id);
            return match?.reference?.number ?? null;
          },
          { intervals: [1_000, 2_000], timeout: 60_000, message: "the OCR page of the referenced file never became searchable" },
        )
        .toBe(2);
      console.log(`[111] upload to searchable over REST: ${Date.now() - startedAt} ms`);
      expect(match).toMatchObject({ sectionId: "p2", reference: { itemId, name: "report.pdf", kind: "page", number: 2, machineRecognized: true } });
      expect(match!.attachment).toBeUndefined();
      expect(match!.snippet).toContain(ocrWord);
      const layer = fileTextMatch(await search(alice, layerWord), note.id);
      expect(layer).toMatchObject({ sectionId: "p1", reference: { itemId, kind: "page", number: 1 } });
      expect(layer!.reference!.machineRecognized).toBeUndefined();
    });

    await test.step("MCP search_notes lists the file with the same page, read_note_attachment reads it with and without the note, and both ids are refused", async () => {
      agent = await createAgent(browser, alice);
      const found = await callToolOk(agent, "search_notes", { query: ocrWord });
      const { files } = found.structuredContent as { files: McpFile[] };
      expect(files).toHaveLength(1);
      const file = files[0]!;
      expect(file).toMatchObject({ id: itemId, source: "library", name: "report.pdf", matches: [{ sectionId: "p2", machineRecognized: true }] });
      expect(file.noteId).toBe(note.id);

      // The file is in the reader's own library, so no note is needed to read it.
      const read = await callToolOk(agent, "read_note_attachment", { space_item_id: file.id, section_id: file.matches[0]!.sectionId });
      const part = read.structuredContent as FileRead;
      expect(part.attachment).toMatchObject({ spaceItemId: itemId, name: "report.pdf", status: "done", parts: 2 });
      expect(part.attachment.uploadId).toBeUndefined();
      expect(part.part).toMatchObject({ id: "p2", kind: "page", number: 2, source: "ocr", machineRecognized: true });
      expect(part.part.text).toContain(ocrWord);
      expect(part.part.text).not.toContain(layerWord);
      expect(part.nextSectionId).toBeNull();
      const throughNote = await callToolOk(agent, "read_note_attachment", { note_id: note.id, space_item_id: file.id, section_id: file.matches[0]!.sectionId });
      expect(throughNote.structuredContent).toEqual(part);

      const both = await callTool(agent, "read_note_attachment", { note_id: note.id, upload_id: randomUUID(), space_item_id: itemId });
      expect(both.isError).toBe(true);
      expect(both.structuredContent).toEqual({ code: "invalid_body", message: "Give either `upload_id` or `space_item_id`, not both." });
      expect(errorText(both)).not.toContain(ocrWord);
    });

    await test.step("the extraction status counts the library file as extracted", async () => {
      await expect
        .poll(async () => extractionCounts(admin.request), { timeout: 60_000 })
        .toEqual({ ...before, done: before.done + 1 });
    });
  } finally {
    await closeAgent(agent);
    await alice.context().close();
    await admin.context().close();
  }
});

test("111-2 a note that references the file from another space is not found by the file's text", async ({ browser }) => {
  test.setTimeout(180_000);
  const admin = await adminPage(browser);
  const alice = await newUserPage(browser, admin, "E2E Reference Space Alice");
  try {
    const stamp = Date.now();
    const word = `heron${stamp}`;
    const home = await createNoteViaApi(alice, `E2E reference home ${stamp}`, "Home note.");
    const awayWord = `egret${stamp}`;
    const away = await createNoteViaApi(alice, `E2E reference away ${stamp}`, `Away note about ${awayWord}.`);
    const uploaded = await alice.request.post(`/api/notes/${home.id}/references/files`, {
      headers: { Origin: E2E_ORIGIN },
      multipart: { file: { name: "notes.pdf", mimeType: "application/pdf", buffer: pdfWithStubPages([{ text: `The ${word} paragraph.`, source: "text_layer" }]) } },
    });
    expect(uploaded.status(), await uploaded.text()).toBe(201);
    const itemId = ((await uploaded.json()) as { item: { id: string } }).item.id;
    const referenced = await alice.request.post(`/api/notes/${away.id}/references`, { data: { targets: [{ kind: "item", itemId }] } });
    expect(referenced.status(), `POST references → HTTP ${referenced.status()} ${await referenced.text()}`).toBe(201);

    // Both notes match while they share the file's space, so the later absence is the space rule, not a slow extraction.
    await expect
      .poll(
        async () => {
          const result = await search(alice, word);
          return [home.id, away.id].map((id) => fileTextMatch(result, id)?.reference?.itemId ?? null);
        },
        { intervals: [1_000, 2_000], timeout: 60_000, message: "the referenced file's text never became searchable" },
      )
      .toEqual([itemId, itemId]);

    const groupRes = await alice.request.post("/api/groups", { data: { name: `E2E reference group ${stamp}` } });
    expect(groupRes.status(), `POST /api/groups → ${await groupRes.text()}`).toBe(201);
    const groupId = ((await groupRes.json()) as { id: string }).id;
    const moved = await alice.request.post(`/api/notes/${away.id}/move`, { data: { groupId } });
    expect(moved.status(), await moved.text()).toBe(200);
    const listed = await alice.request.get(`/api/notes/${away.id}/references`);
    expect(listed.status(), await listed.text()).toBe(200);
    expect(JSON.stringify(await listed.json()), "the moved note still references the file").toContain(itemId);

    const result = await search(alice, word);
    expect(fileTextMatch(result, home.id)).toMatchObject({ sectionId: "p1", reference: { itemId, kind: "page", number: 1 } });
    expect(result.hits.find((h) => h.note.id === away.id), JSON.stringify(result)).toBeUndefined();
    await expect
      .poll(async () => (await search(alice, awayWord)).hits.map((h) => h.note.id), {
        intervals: [1_000, 2_000],
        timeout: 30_000,
        message: "the moved note is no longer searchable",
      })
      .toContain(away.id);
  } finally {
    await alice.context().close();
    await admin.context().close();
  }
});
