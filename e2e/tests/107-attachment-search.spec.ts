import { expect, test, type Browser, type Page } from "@playwright/test";
import type { NoteSearchMatchDto, NoteSearchResultDto } from "../../packages/shared/src/note-search.js";
import { E2E_ORIGIN } from "../ports.js";
import { ADMIN, createUserViaInvite, loginAs, randomEmail } from "./helpers.js";
import { callTool, callToolOk, closeAgent, createAgent, errorText, type Agent } from "./markdown-helpers.js";
import { pdfWithStubPages } from "./upload-fixtures.js";

// #664. Attachment text reaches the search index only after extraction (debounced after the upload) and the background
// attachment index sync (every 15 seconds), so the first hit is polled for, with room for slow CI machines.
// Fresh users per test: the search limiter (60 per minute per user) is shared by the polling and the sidebar.

const PASSWORD = "e2e-attachment-search-pw";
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

async function createNoteViaApi(page: Page, title: string): Promise<Created> {
  const res = await page.request.post("/api/notes", { data: { title } });
  expect(res.status(), `POST /api/notes → ${res.status()} ${await res.text()}`).toBe(201);
  return (await res.json()) as Created;
}

async function appendMarkdown(page: Page, noteId: string, markdown: string): Promise<void> {
  const res = await page.request.post(`/api/notes/${noteId}/edits`, { data: { op: "append", markdown } });
  expect(res.status(), `POST edits → ${res.status()} ${await res.text()}`).toBe(201);
}

async function replaceAllMarkdown(page: Page, noteId: string, markdown: string): Promise<void> {
  const current = await page.request.get(`/api/notes/${noteId}/content`);
  expect(current.status(), await current.text()).toBe(200);
  const { fingerprint } = (await current.json()) as { fingerprint: string };
  const res = await page.request.post(`/api/notes/${noteId}/edits`, { data: { op: "replace_all", markdown, if_match: fingerprint } });
  expect(res.status(), `POST edits → ${res.status()} ${await res.text()}`).toBe(201);
}

async function search(page: Page, q: string): Promise<NoteSearchResultDto> {
  const res = await page.request.get(`/api/search?q=${encodeURIComponent(q)}&match=body`);
  expect(res.status(), `GET /api/search → ${res.status()} ${await res.text()}`).toBe(200);
  return (await res.json()) as NoteSearchResultDto;
}

const matchesOf = (result: NoteSearchResultDto, noteId: string): NoteSearchMatchDto[] | null =>
  result.hits.find((h) => h.note.id === noteId)?.matches ?? null;

type McpFile = { id: string; source: string; name: string; noteId?: string; matches: { sectionId: string; snippet: string; machineRecognized?: true }[] };
type McpFound = { notes: { id: string }[]; files: McpFile[] };
type AttachmentRead = {
  attachment: { uploadId: string; name: string; status: string; parts: number };
  part: { id: string; kind: string; number: number; source: string; machineRecognized?: true; text: string };
  truncated: boolean;
  nextOffset: number | null;
  nextSectionId: string | null;
};

test("107-1 text extracted from an attached PDF is found by REST and MCP search, read back by part, and stays hidden from others", async ({ browser }) => {
  test.setTimeout(240_000);
  const admin = await adminPage(browser);
  const alice = await newUserPage(browser, admin, "E2E Attachment Alice");
  const bob = await newUserPage(browser, admin, "E2E Attachment Bob");
  let aliceAgent: Agent | undefined;
  let bobAgent: Agent | undefined;
  try {
    const stamp = Date.now();
    const layerWord = `kestrel${stamp}`;
    const ocrWord = `osprey${stamp}`;
    const note = await createNoteViaApi(alice, `E2E attachment search ${stamp}`);
    const path = `/n/${note.ownerHandle}/${note.slug}`;

    const uploaded = await alice.request.post(`/api/notes/${note.id}/uploads`, {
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
    const upload = (await uploaded.json()) as { id: string; url: string };
    const startedAt = Date.now();
    await appendMarkdown(alice, note.id, `Quarterly papers.\n\n<embed src="${upload.url}" data-name="report.pdf">`);

    let ocrMatch: NoteSearchMatchDto | undefined;
    await test.step("REST search finds the OCR page once it has been extracted and synced", async () => {
      await expect
        .poll(
          async () => {
            ocrMatch = matchesOf(await search(alice, ocrWord), note.id)?.find((m) => m.attachment !== undefined);
            return ocrMatch?.attachment?.number ?? null;
          },
          { intervals: [1_000, 2_000], timeout: 60_000, message: "the OCR page of the attachment never became searchable" },
        )
        .toBe(2);
      console.log(`[107] upload to searchable over REST: ${Date.now() - startedAt} ms`);
      expect(ocrMatch).toMatchObject({
        sectionId: "p2",
        attachment: { uploadId: upload.id, name: "report.pdf", kind: "page", number: 2, machineRecognized: true },
      });
      expect(ocrMatch!.snippet).toContain(ocrWord);

      const layer = matchesOf(await search(alice, layerWord), note.id);
      expect(layer).toHaveLength(1);
      expect(layer![0]).toMatchObject({ sectionId: "p1", attachment: { uploadId: upload.id, kind: "page", number: 1 } });
      expect(layer![0]!.attachment!.machineRecognized).toBeUndefined();
    });

    await test.step("MCP search_notes lists the file with the same page and read_note_attachment reads that part", async () => {
      aliceAgent = await createAgent(browser, alice);
      const found = await callToolOk(aliceAgent, "search_notes", { query: ocrWord });
      const { notes, files } = found.structuredContent as McpFound;
      expect(notes).toEqual([]);
      expect(files).toHaveLength(1);
      const file = files[0]!;
      expect(file).toMatchObject({ id: upload.id, source: "attachment", name: "report.pdf", noteId: note.id, matches: [{ sectionId: "p2", machineRecognized: true }] });
      expect(file.matches[0]!.snippet).toContain(ocrWord);

      const read = await callToolOk(aliceAgent, "read_note_attachment", {
        note_id: file.noteId,
        upload_id: file.id,
        section_id: file.matches[0]!.sectionId,
      });
      const part = read.structuredContent as AttachmentRead;
      expect(part.attachment).toMatchObject({ uploadId: upload.id, name: "report.pdf", status: "done", parts: 2 });
      expect(part.part).toMatchObject({ id: "p2", kind: "page", number: 2, source: "ocr", machineRecognized: true });
      expect(part.part.text).toContain(ocrWord);
      expect(part.part.text).not.toContain(layerWord);
      expect(part.truncated).toBe(false);
      expect(part.nextOffset).toBeNull();
      expect(part.nextSectionId).toBeNull();

      const first = (await callToolOk(aliceAgent, "read_note_attachment", { note_id: note.id, upload_id: upload.id })).structuredContent as AttachmentRead;
      expect(first.part).toMatchObject({ id: "p1", source: "text_layer" });
      expect(first.part.text).toContain(layerWord);
      expect(first.nextSectionId).toBe("p2");
    });

    await test.step("a user who can't read the note gets no hit and can't read the attachment", async () => {
      expect((await search(bob, ocrWord)).hits).toEqual([]);
      expect((await search(bob, layerWord)).hits).toEqual([]);
      bobAgent = await createAgent(browser, bob);
      const found = await callToolOk(bobAgent, "search_notes", { query: ocrWord });
      expect(found.structuredContent as McpFound).toMatchObject({ notes: [], files: [] });
      const read = await callTool(bobAgent, "read_note_attachment", { note_id: note.id, upload_id: upload.id, section_id: "p2" });
      expect(read.isError).toBe(true);
      expect(errorText(read)).not.toContain(ocrWord);
    });

    await test.step("the sidebar lists the attachment match, which opens the note", async () => {
      await alice.goto("/");
      const sidebar = alice.getByRole("complementary");
      await sidebar.getByRole("textbox", { name: "Search notes" }).fill(ocrWord);
      const results = sidebar.getByRole("region", { name: "Search results" });
      const row = results.locator(`li[data-testid="search-hit"][data-node-kind="attachment"][data-node-id="${upload.id}"]`);
      await expect(row).toHaveCount(1, { timeout: 15_000 });
      await expect(results.getByTestId("search-hit")).toHaveCount(1);
      await expect(row.getByText(`In note “${note.title}”`, { exact: true })).toBeVisible();
      const match = row.getByTestId("body-match");
      await expect(match.getByText("Page 2 · Machine-recognised", { exact: true })).toBeVisible();
      await expect(match).toHaveAttribute("href", path);
      await match.click();
      await alice.waitForURL((u) => u.pathname === path, { timeout: 15_000 });
      // The click also opens the PDF viewer, which hides the app from role locators.
      await expect(alice.locator("input[data-note-title-input]")).toHaveValue(note.title, { timeout: 15_000 });
    });

    await test.step("removing the file block from the note takes the attachment out of search", async () => {
      await replaceAllMarkdown(alice, note.id, "Quarterly papers, file removed.");
      await expect
        .poll(async () => matchesOf(await search(alice, ocrWord), note.id), {
          intervals: [1_000, 2_000],
          timeout: 30_000,
          message: "the removed attachment was still searchable",
        })
        .toBeNull();
    });
  } finally {
    await closeAgent(aliceAgent);
    await closeAgent(bobAgent);
    await alice.context().close();
    await bob.context().close();
    await admin.context().close();
  }
});

test("107-2 a note is found by the file name of a library file it references from its own space", async ({ browser }) => {
  test.setTimeout(120_000);
  const admin = await adminPage(browser);
  const alice = await newUserPage(browser, admin, "E2E Reference Alice");
  try {
    const stamp = Date.now();
    const word = `ledger${stamp}`;
    const note = await createNoteViaApi(alice, `E2E reference search ${stamp}`);
    await appendMarkdown(alice, note.id, "Notes on the budget.");

    const filed = await alice.request.post("/api/spaces/me/items/files", {
      headers: { Origin: E2E_ORIGIN },
      multipart: { file: { name: `budget-${word}.txt`, mimeType: "text/plain", buffer: Buffer.from("Budget lines\n") } },
    });
    expect(filed.status(), await filed.text()).toBe(201);
    const { item } = (await filed.json()) as { item: { id: string } };

    expect(matchesOf(await search(alice, word), note.id), "no reference yet, so no hit").toBeNull();

    const referenced = await alice.request.post(`/api/notes/${note.id}/references`, { data: { targets: [{ kind: "item", itemId: item.id }] } });
    expect(referenced.status(), `POST references → HTTP ${referenced.status()} ${await referenced.text()}`).toBe(201);

    const result = await search(alice, word);
    const hit = result.hits.find((h) => h.note.id === note.id);
    expect(hit, JSON.stringify(result)).toBeDefined();
    expect(hit!.matchedOn).toBe("body");
    expect(hit!.matches).toEqual([
      expect.objectContaining({ sectionId: "_refs", heading: "", reference: { itemId: item.id, name: `budget-${word}.txt` } }),
    ]);
    expect(hit!.matches[0]!.attachment).toBeUndefined();
  } finally {
    await alice.context().close();
    await admin.context().close();
  }
});
