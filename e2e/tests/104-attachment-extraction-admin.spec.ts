import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import type { ExtractionStatusDto, FileTextStateDto, NoteFileTextStatesDto } from "../../packages/shared/src/extraction.js";
import type { NoteSearchResultDto } from "../../packages/shared/src/note-search.js";
import type { SpaceItemsPageDto } from "../../packages/shared/src/references.js";
import { E2E_ORIGIN } from "../ports.js";
import { pdfWithStubPages } from "./upload-fixtures.js";
import { ADMIN, adminNav, chooseSelectOption, createNote, createUserViaInvite, editorLocator, loginAs, noteIdFromUrl, openSiteAdmin, randomEmail } from "./helpers.js";

// The OCR setting is shared by the whole stack, so each case resets it through the API before and after.
async function resetOcrMode(request: APIRequestContext): Promise<void> {
  const login = await request.post("/api/auth/login", { data: { email: ADMIN.email, password: ADMIN.password } });
  expect(login.status(), `POST /api/auth/login → HTTP ${login.status()}`).toBe(200);
  const res = await request.patch("/api/admin/extraction", { data: { ocrMode: "sidecar" } });
  expect(res.status(), `PATCH /api/admin/extraction → HTTP ${res.status()} ${await res.text()}`).toBe(200);
}

async function extractionStatus(request: APIRequestContext): Promise<ExtractionStatusDto> {
  const res = await request.get("/api/admin/extraction");
  expect(res.status(), `GET /api/admin/extraction → HTTP ${res.status()}`).toBe(200);
  return (await res.json()) as ExtractionStatusDto;
}

async function openPlugins(page: Page) {
  await page.goto("/");
  await openSiteAdmin(page);
  await adminNav(page, "Plugins");
  return page.getByRole("region", { name: "Attachment text extraction" });
}

test.beforeEach(async ({ request }) => {
  await resetOcrMode(request);
});

test.afterEach(async ({ request }) => {
  await resetOcrMode(request);
});

test("104-1 the plugins page shows the stub extractor as connected with OCR available", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  const region = await openPlugins(page);

  await expect(region.getByText("Connected", { exact: true })).toBeVisible();
  await expect(region.getByText(/^OCR image · version /)).toBeVisible();
  const ocr = region.getByRole("switch", { name: "Recognise scanned pages (OCR)" });
  await expect(ocr).toBeChecked();
  await expect(ocr).toBeEnabled();
  await expect(region.getByText("This extractor image has no OCR", { exact: false })).toHaveCount(0);
});

test("104-2 turning OCR off survives a reload", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  const region = await openPlugins(page);
  const ocr = region.getByRole("switch", { name: "Recognise scanned pages (OCR)" });
  await expect(ocr).toBeChecked();

  await ocr.click();
  await expect(ocr).not.toBeChecked();
  await expect(ocr).not.toHaveAttribute("aria-disabled", "true");
  await expect(region.getByRole("alert")).toHaveCount(0);

  await page.reload();
  await expect(ocr).not.toBeChecked();
  expect((await extractionStatus(page.request)).ocrMode).toBe("off");
});

test("104-3 an uploaded text attachment is extracted by the stub and counted on the plugins page", async ({ page }) => {
  // The server starts a round every 30 seconds, so waiting for the queue to drain and then for this file can take two rounds.
  test.setTimeout(150_000);
  await loginAs(page, ADMIN.email, ADMIN.password);
  // Earlier specs may have left attachments in the queue; counting from an empty queue makes the expected total exact.
  await expect.poll(async () => (await extractionStatus(page.request)).counts.pending, { timeout: 60_000 }).toBe(0);
  const before = (await extractionStatus(page.request)).counts;

  const created = await page.request.post("/api/notes", { headers: { Origin: E2E_ORIGIN }, data: { title: `Extraction ${Date.now()}` } });
  expect(created.status(), await created.text()).toBe(201);
  const { id: noteId } = (await created.json()) as { id: string };
  const upload = await page.request.post(`/api/notes/${noteId}/uploads`, {
    headers: { Origin: E2E_ORIGIN },
    multipart: { file: { name: "minutes.txt", mimeType: "text/plain", buffer: Buffer.from("Quarterly review minutes\n") } },
  });
  expect(upload.status(), await upload.text()).toBe(201);

  await expect
    .poll(async () => (await extractionStatus(page.request)).counts, { timeout: 60_000 })
    .toEqual({ ...before, done: before.done + 1 });

  const region = await openPlugins(page);
  const progress = region.getByRole("group", { name: "Extraction progress" });
  await expect(progress.getByText(`Extracted: ${before.done + 1}`, { exact: true })).toBeVisible();
  await expect(progress.getByText("Not yet extracted: 0", { exact: true })).toBeVisible();
});

const READING = "Reading the text in this file. You can search it once this is done.";
const OVER_1_MB = "This file is larger than 1 MB, the most this site reads text from, so you can't search its text. The file itself is fine.";

async function setExtractFileMaxMib(page: Page, value: number | null): Promise<void> {
  const res = await page.request.patch("/api/admin/limits", { data: { set: { extractFileMaxMib: value } } });
  expect(res.status(), `PATCH /api/admin/limits → HTTP ${res.status()} ${await res.text()}`).toBe(200);
}

// Not `getByRole("tooltip")`: that is a visually hidden copy for screen readers, which counts as visible wherever the tooltip is.
const tooltip = (page: Page) => page.locator("[data-radix-popper-content-wrapper]");

test("104-4 a file being read has a spinner that goes by itself; one over the size limit has a warning that says why, also in the viewer and by touch", async ({ browser, page }) => {
  // As in 104-3, the queue can take a round of 30 seconds to drain.
  test.setTimeout(150_000);
  await loginAs(page, ADMIN.email, ADMIN.password);
  await expect.poll(async () => (await extractionStatus(page.request)).counts.pending, { timeout: 60_000 }).toBe(0);
  try {
    const title = `Extraction state ${Date.now()}`;
    await createNote(page, title);
    const editor = editorLocator(page);

    await test.step("a file block shows the spinner, and loses it without a reload once the text is read", async () => {
      await editor.click();
      await page.keyboard.type("/file");
      await page.locator(".bn-suggestion-menu-item").filter({ hasText: /^File/ }).first().click();
      await page.getByLabel("Choose a document or text file to upload").setInputFiles({
        name: "agenda.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("Agenda for Monday\nKNOTEBOOK-E2E-DELAY-MS 6000\n"),
      });
      const block = editor.locator('.bn-block-content[data-content-type="file"]');
      await expect(block.locator(".bn-file-name")).toHaveText("agenda.txt", { timeout: 20_000 });
      await expect(block.getByRole("button", { name: READING, exact: true })).toBeVisible();
      // The announcement tells a file whose text was read from one whose state was lost.
      await expect(page.getByRole("status").filter({ hasText: /^Finished reading the text in agenda\.txt\.$/ })).toHaveCount(1, { timeout: 60_000 });
      await expect(block.locator("[data-file-text-state]")).toHaveCount(0);
      await expect(block.locator(".bn-file-name")).toHaveText("agenda.txt");
    });

    await setExtractFileMaxMib(page, 1);
    await test.step("a reference over the limit shows the warning, its reason on hover and the same sentence in the viewer", async () => {
      await page.getByTestId("references-bubble").click();
      const files = page.getByTestId("references-panel").getByTestId("references-category-file");
      await expect(files.getByText("Nothing referenced yet")).toBeVisible({ timeout: 15_000 });
      await page.getByTestId("references-file-input").setInputFiles({ name: "survey.txt", mimeType: "text/plain", buffer: Buffer.from("Survey answers\n".repeat(84_000)) });
      const row = files.getByRole("listitem").filter({ has: page.getByRole("link", { name: "Open", exact: true }) });
      await expect(row.getByText("survey.txt", { exact: true })).toBeVisible({ timeout: 20_000 });
      const warning = row.getByRole("button", { name: OVER_1_MB, exact: true });
      await expect(warning).toBeVisible({ timeout: 60_000 });
      await expect(tooltip(page)).toHaveCount(0);
      await warning.hover();
      await expect(tooltip(page)).toContainText(OVER_1_MB);
      await expect(tooltip(page)).toBeInViewport();

      await row.getByRole("link", { name: "Open", exact: true }).click();
      const viewer = page.getByRole("dialog", { name: "survey.txt" });
      await expect(viewer.locator("[data-file-preview-text-state]")).toHaveText(OVER_1_MB);
      await viewer.getByRole("button", { name: "Close", exact: true }).click();
      await expect(viewer).toHaveCount(0);
    });

    await test.step("on a phone, a tap on the icon shows the reason", async () => {
      const phone = await browser.newContext({ storageState: await page.context().storageState(), viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      try {
        const phonePage = await phone.newPage();
        await phonePage.goto(new URL(page.url()).pathname);
        await expect(phonePage.getByRole("textbox", { name: "Note title" })).toHaveValue(title, { timeout: 15_000 });
        await phonePage.getByRole("button", { name: "More", exact: true }).tap();
        await phonePage.getByRole("menuitem", { name: "References" }).tap();
        const warning = phonePage.getByTestId("references-sheet").getByRole("button", { name: OVER_1_MB, exact: true });
        await expect(warning).toBeVisible({ timeout: 15_000 });
        await expect(tooltip(phonePage)).toHaveCount(0);
        await warning.tap();
        await expect(tooltip(phonePage)).toContainText(OVER_1_MB);
        await expect(tooltip(phonePage)).toBeInViewport();
      } finally {
        await phone.close();
      }
    });
  } finally {
    await setExtractFileMaxMib(page, null);
  }
});

// The stub reports 16 MiB, less than the site's default of 128 MiB.
const BODY_LIMIT = "The extractor accepts files up to 16 MiB, so that is the limit in effect. To raise it, change the extractor's own settings.";

test("104-5 the largest file to extract says when the extractor accepts less, while typing and after a reload", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  await setExtractFileMaxMib(page, null);
  try {
    await expect.poll(async () => (await extractionStatus(page.request)).sidecar?.maxBodyBytes, { timeout: 60_000 }).toBe(16 * 1_048_576);
    const region = await openPlugins(page);
    const row = region.getByRole("group", { name: "Largest file to extract", exact: true });
    const input = row.getByRole("textbox");
    const note = row.getByText(BODY_LIMIT);
    const save = async () => {
      const saved = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/admin/limits" && r.request().method() === "PATCH");
      await region.getByRole("button", { name: "Save", exact: true }).click();
      expect((await saved).status()).toBe(200);
    };

    await test.step("the default is above what the extractor accepts, so the note is there and belongs to the input", async () => {
      await expect(input).toHaveValue("128");
      await expect(row.getByText("Default 128 MiB · Recommended 16 MiB–1 GiB", { exact: true })).toBeVisible();
      await expect(note).toBeVisible();
      await expect(input).toHaveAccessibleDescription(new RegExp("The extractor accepts files up to 16 MiB"));
      await expect(note.getByRole("link", { name: "Setup guide" })).toHaveAttribute("href", /self-hosting\.md#larger-files$/);
    });

    await test.step("it goes at the extractor's own limit and comes back above it, without saving", async () => {
      await input.fill("16");
      await expect(note).toHaveCount(0);
      await input.fill("17");
      await expect(note).toBeVisible();
    });

    await test.step("a value above the maximum isn't saved and names both ends", async () => {
      await input.fill("4097");
      await region.getByRole("button", { name: "Save", exact: true }).click();
      await expect(row.getByRole("alert")).toHaveText("Enter a whole number from 1 to 4096.");
    });

    await test.step("a saved value within the extractor's limit stays without the note after a reload", async () => {
      await input.fill("16");
      await save();
      await expect(row.getByText("Adjusted")).toBeVisible();
      await page.reload();
      await expect(input).toHaveValue("16");
      await expect(note).toHaveCount(0);
    });
  } finally {
    await setExtractFileMaxMib(page, null);
  }
});

// Over the 1 MiB limit set below. The stub reads the page after the PDF's end marker, so the filler goes behind it.
const bigPdf = (word: string) => Buffer.concat([pdfWithStubPages([{ text: `Minutes mention ${word}.`, source: "text_layer" }]), Buffer.alloc(1_300_000, 0x20)]);

async function searchHits(page: Page, q: string): Promise<number> {
  const res = await page.request.get(`/api/search?q=${encodeURIComponent(q)}&match=body`);
  expect(res.status(), `GET /api/search → HTTP ${res.status()} ${await res.text()}`).toBe(200);
  return ((await res.json()) as NoteSearchResultDto).hits.length;
}

async function libraryFileState(page: Page, fileName: string): Promise<FileTextStateDto | undefined> {
  const res = await page.request.get("/api/spaces/me/items?kind=file&limit=100");
  expect(res.status(), `GET items → HTTP ${res.status()}`).toBe(200);
  const item = ((await res.json()) as SpaceItemsPageDto).items.find((i) => i.kind === "file" && i.fileName === fileName);
  return item?.kind === "file" ? item.textState : undefined;
}

async function attachmentState(page: Page, noteId: string, uploadId: string): Promise<FileTextStateDto | undefined> {
  const res = await page.request.get(`/api/notes/${noteId}/file-text-states?ids=${uploadId}`);
  expect(res.status(), `GET file-text-states → HTTP ${res.status()}`).toBe(200);
  return ((await res.json()) as NoteFileTextStatesDto).files.find((f) => f.uploadId === uploadId)?.textState;
}

test("104-6 a file over the limit can be read again once the limit is raised, from the library list and from the viewer, and is then searchable", async ({ browser, page: adminPage }) => {
  test.setTimeout(300_000);
  await loginAs(adminPage, ADMIN.email, ADMIN.password);
  await expect.poll(async () => (await extractionStatus(adminPage.request)).counts.pending, { timeout: 60_000 }).toBe(0);
  const password = "e2e-text-retry-pw";
  const email = randomEmail();
  await createUserViaInvite(adminPage, { email, password, displayName: "E2E Retry Alice" });
  const alice = await (await browser.newContext()).newPage();
  const stamp = Date.now();
  const libraryWord = `kestrel${stamp}`;
  const noteWord = `osprey${stamp}`;
  try {
    await loginAs(alice, email, password);
    await expect(alice).toHaveURL(/\/$/);
    await setExtractFileMaxMib(adminPage, 1);

    const title = `Text retry ${stamp}`;
    await createNote(alice, title);
    const noteId = await noteIdFromUrl(alice);
    const notePath = new URL(alice.url()).pathname;
    let uploadId = "";

    await test.step("a 1.3 MB file fails in a note and in the library, while a small one is read", async () => {
      const editor = editorLocator(alice);
      await editor.click();
      await alice.keyboard.type("/file");
      await alice.locator(".bn-suggestion-menu-item").filter({ hasText: /^File/ }).first().click();
      await alice.getByLabel("Choose a document or text file to upload").setInputFiles({ name: "minutes.pdf", mimeType: "application/pdf", buffer: bigPdf(noteWord) });
      const nameLink = editor.locator('.bn-block-content[data-content-type="file"] .bn-file-name a');
      await expect(nameLink).toHaveText("minutes.pdf", { timeout: 20_000 });
      uploadId = /\/api\/uploads\/([0-9a-f-]{36})/.exec((await nameLink.getAttribute("href")) ?? "")?.[1] ?? "";
      expect(uploadId).not.toBe("");

      await alice.goto("/settings/references");
      const dialog = alice.getByRole("dialog", { name: "Settings" });
      const input = dialog.getByTestId("library-file-input");
      await input.setInputFiles({ name: "survey.pdf", mimeType: "application/pdf", buffer: bigPdf(libraryWord) });
      await expect(dialog.getByRole("link", { name: "survey.pdf", exact: true })).toBeVisible({ timeout: 20_000 });
      await input.setInputFiles({ name: "short.txt", mimeType: "text/plain", buffer: Buffer.from("A short file\n") });
      await expect(dialog.getByRole("link", { name: "short.txt", exact: true })).toBeVisible({ timeout: 20_000 });

      const items = await alice.request.get("/api/spaces/me/items?kind=file");
      const itemIds = ((await items.json()) as SpaceItemsPageDto).items.filter((i) => i.kind === "file" && i.fileName === "survey.pdf").map((i) => i.id);
      expect(itemIds).toHaveLength(1);
      const referenced = await alice.request.post(`/api/notes/${noteId}/references`, { data: { targets: [{ kind: "item", itemId: itemIds[0] }] } });
      expect(referenced.status(), await referenced.text()).toBe(201);

      const failed = { state: "failed", reason: "too_large" };
      await expect.poll(() => libraryFileState(alice, "survey.pdf"), { timeout: 90_000 }).toMatchObject(failed);
      await expect.poll(() => attachmentState(alice, noteId, uploadId), { timeout: 90_000 }).toMatchObject(failed);
      await expect.poll(() => libraryFileState(alice, "short.txt"), { timeout: 90_000 }).toEqual({ state: "done" });
      expect(await searchHits(alice, libraryWord)).toBe(0);
      expect(await searchHits(alice, noteWord)).toBe(0);
    });

    await test.step("the list of files not fully read shows the big file only, and offers no Retry for a file over the limit", async () => {
      await alice.goto("/settings/references");
      const dialog = alice.getByRole("dialog", { name: "Settings" });
      await chooseSelectOption(alice, dialog.getByRole("combobox", { name: "Text", exact: true }), "Text not fully read");
      await expect(dialog.getByRole("link", { name: "survey.pdf", exact: true })).toBeVisible();
      await expect(dialog.getByRole("link", { name: "short.txt", exact: true })).toHaveCount(0);
      await expect(dialog.getByRole("button", { name: /^Read the text again/ })).toHaveCount(0);
    });

    await test.step("the viewer of the attachment has the warning and no Retry button", async () => {
      const viewer = await openAttachmentViewer(alice, notePath, "minutes.pdf");
      await expect(viewer.locator("[data-file-preview-text-state]")).toBeVisible();
      await expect(viewer.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
      await viewer.getByRole("button", { name: "Close", exact: true }).click();
      await expect(viewer).toHaveCount(0);
    });

    await setExtractFileMaxMib(adminPage, null);

    await test.step("with the limit raised, Retry in the list reads the library file, which leaves the list and is found by search", async () => {
      await alice.goto("/settings/references");
      const dialog = alice.getByRole("dialog", { name: "Settings" });
      await chooseSelectOption(alice, dialog.getByRole("combobox", { name: "Text", exact: true }), "Text not fully read");
      const retry = dialog.getByRole("button", { name: "Read the text again: survey.pdf", exact: true });
      await expect(retry).toBeVisible({ timeout: 15_000 });
      await retry.click();
      await expect.poll(() => libraryFileState(alice, "survey.pdf"), { timeout: 90_000 }).toEqual({ state: "done" });
      await expect(dialog.getByRole("link", { name: "survey.pdf", exact: true })).toHaveCount(0, { timeout: 30_000 });
      await expect.poll(() => searchHits(alice, libraryWord), { intervals: [1_000, 2_000], timeout: 60_000 }).toBe(1);
    });

    await test.step("Retry in the viewer reads the attachment, which is then found by search", async () => {
      const viewer = await openAttachmentViewer(alice, notePath, "minutes.pdf");
      const retry = viewer.getByRole("button", { name: "Retry", exact: true });
      await expect(retry).toBeVisible({ timeout: 15_000 });
      await retry.click();
      await expect.poll(() => attachmentState(alice, noteId, uploadId), { timeout: 90_000 }).toEqual({ state: "done" });
      await expect(retry).toHaveCount(0, { timeout: 30_000 });
      await expect.poll(() => searchHits(alice, noteWord), { intervals: [1_000, 2_000], timeout: 60_000 }).toBe(1);
    });
  } finally {
    await setExtractFileMaxMib(adminPage, null);
    await alice.context().close();
  }
});

// The stub cuts the five pages after page 2 on the first read and answers `from_page` with the pages from there on; its echo word
// carries the page the server asked for into the text, where search finds it.
test("104-7 Retry goes on with a scan that was cut short at the page where it stopped, and the text of both goes is searchable", async ({ browser, page: adminPage }) => {
  test.setTimeout(300_000);
  await loginAs(adminPage, ADMIN.email, ADMIN.password);
  await expect.poll(async () => (await extractionStatus(adminPage.request)).counts.pending, { timeout: 60_000 }).toBe(0);
  const password = "e2e-scan-resume-pw";
  const email = randomEmail();
  await createUserViaInvite(adminPage, { email, password, displayName: "E2E Resume Alice" });
  const alice = await (await browser.newContext()).newPage();
  const stamp = Date.now();
  const firstWord = `heron${stamp}`;
  const secondWord = `plover${stamp}`;
  const echo = `scan${stamp}`;
  const scan = pdfWithStubPages(
    [
      { text: `Opening ${firstWord}`, source: "ocr" },
      { text: "Second page", source: "ocr" },
      { text: `Third page ${secondWord}`, source: "ocr" },
      { text: "Fourth page", source: "ocr" },
      { text: "Fifth page", source: "ocr" },
    ],
    { cutAfter: 2, echo },
  );
  try {
    await loginAs(alice, email, password);
    await expect(alice).toHaveURL(/\/$/);
    await createNote(alice, `Scan resume ${stamp}`);
    const noteId = await noteIdFromUrl(alice);

    await test.step("a library file the stub cuts after page 2 is partly read, and only its first pages are searchable", async () => {
      await alice.goto("/settings/references");
      const dialog = alice.getByRole("dialog", { name: "Settings" });
      await dialog.getByTestId("library-file-input").setInputFiles({ name: "scan.pdf", mimeType: "application/pdf", buffer: scan });
      await expect(dialog.getByRole("link", { name: "scan.pdf", exact: true })).toBeVisible({ timeout: 20_000 });
      const items = await alice.request.get("/api/spaces/me/items?kind=file");
      const itemIds = ((await items.json()) as SpaceItemsPageDto).items.filter((i) => i.kind === "file" && i.fileName === "scan.pdf").map((i) => i.id);
      expect(itemIds).toHaveLength(1);
      const referenced = await alice.request.post(`/api/notes/${noteId}/references`, { data: { targets: [{ kind: "item", itemId: itemIds[0] }] } });
      expect(referenced.status(), await referenced.text()).toBe(201);

      await expect
        .poll(() => libraryFileState(alice, "scan.pdf"), { timeout: 90_000 })
        .toMatchObject({ state: "partial", reason: "time", readPages: 2, pageCount: 5 });
      expect(await searchHits(alice, firstWord)).toBe(1);
      expect(await searchHits(alice, secondWord)).toBe(0);
    });

    await test.step("Retry reads the pages after the last one read, and the file leaves the list of files not fully read", async () => {
      await alice.goto("/settings/references");
      const dialog = alice.getByRole("dialog", { name: "Settings" });
      await chooseSelectOption(alice, dialog.getByRole("combobox", { name: "Text", exact: true }), "Text not fully read");
      const retry = dialog.getByRole("button", { name: "Read the text again: scan.pdf", exact: true });
      await expect(retry).toBeVisible({ timeout: 15_000 });
      await retry.click();
      await expect.poll(() => libraryFileState(alice, "scan.pdf"), { timeout: 90_000 }).toEqual({ state: "done" });
      await expect(dialog.getByRole("link", { name: "scan.pdf", exact: true })).toHaveCount(0, { timeout: 30_000 });
    });

    await test.step("the request asked for page 3, and the text of the first and of the second go is found", async () => {
      await expect.poll(() => searchHits(alice, `${echo}from3`), { intervals: [1_000, 2_000], timeout: 60_000 }).toBe(1);
      for (const wrong of [1, 2, 4]) expect(await searchHits(alice, `${echo}from${wrong}`)).toBe(0);
      expect(await searchHits(alice, firstWord)).toBe(1);
      expect(await searchHits(alice, secondWord)).toBe(1);
    });
  } finally {
    await alice.context().close();
  }
});

async function openAttachmentViewer(page: Page, notePath: string, fileName: string) {
  await page.goto(notePath);
  const link = editorLocator(page).locator('.bn-block-content[data-content-type="file"] .bn-file-name a');
  await expect(link).toHaveText(fileName, { timeout: 20_000 });
  await link.click();
  const viewer = page.getByRole("dialog", { name: fileName });
  await expect(viewer).toBeVisible();
  return viewer;
}
