import { expect, test, type Browser, type BrowserContextOptions, type Locator, type Page } from "@playwright/test";
import type { NoteSearchResultDto } from "../../packages/shared/src/note-search.js";
import { E2E_ORIGIN } from "../ports.js";
import { ADMIN, createUserViaInvite, loginAs, randomEmail } from "./helpers.js";
import { pdfWithStubPages } from "./upload-fixtures.js";

// #664. Attachment text reaches the search index only after extraction and the background attachment index sync, so the
// first hit is polled for, with room for slow CI machines. Fresh users per test: the search limiter (60 per minute per user)
// is shared by the polling and the sidebar.

const PASSWORD = "e2e-attachment-results-pw";
const PHONE = { width: 390, height: 844 };
type Created = { id: string; title: string; slug: string; ownerHandle: string };
type Upload = { id: string; url: string };
type ScrollEntry = { call: "scrollTo"; y: number | null } | { call: "scrollIntoView"; id: string | null } | { call: "flash"; id: string | null };

const pathOf = (n: Created) => `/n/${n.ownerHandle}/${n.slug}`;

async function adminPage(browser: Browser): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await loginAs(page, ADMIN.email, ADMIN.password);
  await expect(page).toHaveURL(/\/$/);
  return page;
}

// Signed in through the API: the sign-in form follows the context's locale.
async function newUserPage(browser: Browser, admin: Page, displayName: string, options: BrowserContextOptions = {}): Promise<Page> {
  const email = randomEmail();
  await createUserViaInvite(admin, { email, password: PASSWORD, displayName });
  const context = await browser.newContext(options);
  const login = await context.request.post("/api/auth/login", { data: { email, password: PASSWORD } });
  expect(login.status(), `POST /api/auth/login → HTTP ${login.status()}`).toBe(200);
  return context.newPage();
}

async function createNoteViaApi(page: Page, title: string, content: string): Promise<Created> {
  const res = await page.request.post("/api/notes", { data: { title, content } });
  expect(res.status(), `POST /api/notes → ${res.status()} ${await res.text()}`).toBe(201);
  return (await res.json()) as Created;
}

async function appendMarkdown(page: Page, noteId: string, markdown: string): Promise<void> {
  const res = await page.request.post(`/api/notes/${noteId}/edits`, { data: { op: "append", markdown } });
  expect(res.status(), `POST edits → ${res.status()} ${await res.text()}`).toBe(201);
}

async function attachReport(page: Page, noteId: string, pages: Parameters<typeof pdfWithStubPages>[0], after = ""): Promise<Upload> {
  const uploaded = await page.request.post(`/api/notes/${noteId}/uploads`, {
    headers: { Origin: E2E_ORIGIN },
    multipart: { file: { name: "report.pdf", mimeType: "application/pdf", buffer: pdfWithStubPages(pages) } },
  });
  expect(uploaded.status(), await uploaded.text()).toBe(201);
  const upload = (await uploaded.json()) as Upload;
  await appendMarkdown(page, noteId, `<embed src="${upload.url}" data-name="report.pdf">${after === "" ? "" : `\n\n${after}`}`);
  return upload;
}

async function search(page: Page, q: string): Promise<NoteSearchResultDto> {
  const res = await page.request.get(`/api/search?q=${encodeURIComponent(q)}&match=body`);
  expect(res.status(), `GET /api/search → ${res.status()} ${await res.text()}`).toBe(200);
  return (await res.json()) as NoteSearchResultDto;
}

async function waitForAttachmentPage(page: Page, q: string, noteId: string, uploadId: string, number: number): Promise<void> {
  await expect
    .poll(
      async () =>
        (await search(page, q)).hits.find((h) => h.note.id === noteId)?.matches.find((m) => m.attachment?.uploadId === uploadId)?.attachment?.number ?? null,
      { intervals: [1_000, 2_000], timeout: 60_000, message: "the attachment page never became searchable" },
    )
    .toBe(number);
}

function filler(prefix: string, n: number): string {
  return Array.from({ length: n }, (_, i) => `${prefix} filler ${i + 1}`).join("\n\n");
}

const hitRow = (scope: Page | Locator, noteId: string) =>
  scope.getByRole("region", { name: /^(Search results|搜尋結果)$/ }).locator(`li[data-testid="search-hit"][data-node-id="${noteId}"]`);

async function fileBlockId(page: Page, uploadId: string): Promise<string> {
  const handle = await page.waitForFunction(
    (id) => {
      const link = Array.from(document.querySelectorAll<HTMLAnchorElement>('.bn-block-content[data-content-type="file"] .bn-file-name a[href]')).find((a) =>
        (a.getAttribute("href") ?? "").toLowerCase().endsWith(`/api/uploads/${id}`.toLowerCase()),
      );
      return link?.closest(".bn-block-outer[data-id]")?.getAttribute("data-id") ?? null;
    },
    uploadId,
    { timeout: 15_000 },
  );
  return (await handle.jsonValue()) as string;
}

function recordScrolls(): void {
  const log: unknown[] = [];
  (window as unknown as { __scrollLog: unknown[] }).__scrollLog = log;
  const scrollTo = window.scrollTo.bind(window) as (...args: unknown[]) => void;
  window.scrollTo = ((...args: unknown[]) => {
    const first = args[0];
    log.push({ call: "scrollTo", y: typeof first === "object" && first !== null ? ((first as ScrollToOptions).top ?? null) : ((args[1] as number | undefined) ?? null) });
    scrollTo(...args);
  }) as typeof window.scrollTo;
  const scrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function (this: Element, arg?: boolean | ScrollIntoViewOptions) {
    log.push({ call: "scrollIntoView", id: this.getAttribute("data-id") });
    scrollIntoView.call(this, arg);
  };
  new MutationObserver((records) => {
    for (const r of records)
      for (const n of r.addedNodes) if (n instanceof Element && n.hasAttribute("data-anchor-flash")) log.push({ call: "flash", id: n.getAttribute("data-anchor-flash") });
  }).observe(document, { childList: true, subtree: true });
}

const scrollLog = (page: Page) => page.evaluate(() => (window as unknown as { __scrollLog: ScrollEntry[] }).__scrollLog.slice());
const clearScrollLog = (page: Page) => page.evaluate(() => void ((window as unknown as { __scrollLog: ScrollEntry[] }).__scrollLog.length = 0));

// Coordinates, so Playwright's own scroll-into-view before a click doesn't move the page under test.
async function clickAt(page: Page, target: Locator): Promise<void> {
  const box = await target.boundingBox();
  expect(box, "target has no box").not.toBeNull();
  await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
}

const blockRect = (page: Page, blockId: string) =>
  page.evaluate((id) => {
    const r = document.querySelector(`.bn-block-outer[data-id="${id}"]`)!.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, innerHeight: window.innerHeight, scrollY: window.scrollY };
  }, blockId);

async function expectBlockInView(page: Page, blockId: string, timeout: number): Promise<{ top: number; scrollY: number }> {
  let seen = { top: Number.NaN, scrollY: Number.NaN };
  await expect
    .poll(
      async () => {
        const r = await blockRect(page, blockId);
        seen = r;
        return r.top >= 0 && r.top < r.innerHeight;
      },
      { intervals: [50], timeout, message: `block ${blockId} never came into view` },
    )
    .toBe(true);
  return seen;
}

// Jumps to a block on a phone leave it just under the pinned note header, as a heading-outline jump does.
async function expectBlockUnderHeader(page: Page, blockId: string): Promise<void> {
  const gap = () =>
    page.evaluate((id) => {
      const block = document.querySelector(`.bn-block-outer[data-id="${id}"]`)!.getBoundingClientRect();
      const header = document.querySelector("[data-note-header-slot]")!.getBoundingClientRect();
      return Math.round(block.top - header.bottom);
    }, blockId);
  await expect.poll(gap, { timeout: 5_000, message: "file block top minus the pinned header's bottom (px)" }).toBeGreaterThanOrEqual(-2);
  await expect.poll(gap, { timeout: 5_000, message: "file block top minus the pinned header's bottom (px)" }).toBeLessThanOrEqual(4);
}

async function openPhoneSearch(page: Page, word: string): Promise<Locator> {
  await clickAt(page, page.getByTestId("note-browse-bar").getByRole("button", { name: "Search notes", exact: true }));
  const input = page.getByRole("textbox", { name: "Search notes", exact: true });
  await expect(input).toBeFocused();
  await input.fill(word);
  return input;
}

test("108-1 a match on a page of an attached PDF shows the file and page, and opens the viewer at that page", async ({ browser }) => {
  test.setTimeout(240_000);
  const admin = await adminPage(browser);
  const alice = await newUserPage(browser, admin, "E2E Results Alice", { locale: "zh-TW", viewport: { width: 1400, height: 1000 } });
  try {
    const stamp = Date.now();
    const layerWord = `kestrel${stamp}`;
    const ocrWord = `osprey${stamp}`;
    const note = await createNoteViaApi(alice, `E2E attachment results ${stamp}`, "Quarterly papers.");
    const path = pathOf(note);
    const upload = await attachReport(alice, note.id, [
      { text: `Board minutes mention ${layerWord} once.`, source: "text_layer" },
      { text: `A scanned page that names ${ocrWord}.`, source: "ocr" },
    ]);
    await waitForAttachmentPage(alice, ocrWord, note.id, upload.id, 2);

    const sidebar = alice.getByRole("complementary");
    const searchBox = sidebar.getByRole("textbox", { name: "搜尋筆記" });
    const row = hitRow(sidebar, note.id);
    const viewer = alice.getByRole("dialog", { name: "report.pdf" });
    const titleBox = alice.getByRole("textbox", { name: "筆記標題" });

    // The viewer sets the app root aria-hidden, so the title box is checked only once the viewer is closed.
    await test.step("from home, the OCR page's match opens the note and the viewer at page 2", async () => {
      await alice.goto("/");
      await searchBox.fill(ocrWord);
      await expect(row).toHaveCount(1, { timeout: 15_000 });
      await expect(row.getByText("在附件「report.pdf」第 2 頁", { exact: true })).toBeVisible();
      await expect(row.getByText("機器辨識", { exact: true })).toBeVisible();
      const clickedAt = Date.now();
      await row.getByTestId("body-match").click();
      await alice.waitForURL((u) => u.pathname === path && u.hash === "", { timeout: 15_000 });
      await expect(viewer).toBeVisible({ timeout: 20_000 });
      await expect(viewer.locator("iframe")).toHaveAttribute("src", /#page=2$/);
      console.log(`[108] click to viewer: ${Date.now() - clickedAt} ms`);
      await viewer.getByRole("button", { name: "關閉", exact: true }).click();
      await expect(viewer).toHaveCount(0);
      await expect(titleBox).toHaveValue(note.title, { timeout: 15_000 });
    });

    await test.step("in the open note, the text layer's match opens the viewer at page 1 without a new history entry", async () => {
      await searchBox.fill(layerWord);
      await expect(row.getByText("在附件「report.pdf」第 1 頁", { exact: true })).toBeVisible({ timeout: 15_000 });
      await expect(row).toHaveCount(1);
      await expect(row.getByText("機器辨識", { exact: true })).toHaveCount(0);
      const historyLength = await alice.evaluate(() => history.length);
      await row.getByTestId("body-match").click();
      await expect(viewer).toBeVisible({ timeout: 15_000 });
      await expect(viewer.locator("iframe")).toHaveAttribute("src", /#page=1$/);
      const url = new URL(alice.url());
      expect(url.pathname).toBe(path);
      expect(url.hash).toBe("");
      expect(await alice.evaluate(() => history.length)).toBe(historyLength);
      await viewer.getByRole("button", { name: "關閉", exact: true }).click();
      await expect(viewer).toHaveCount(0);
      await expect(titleBox).toHaveValue(note.title);
    });
  } finally {
    await alice.context().close();
    await admin.context().close();
  }
});

test("108-2 a match on a referenced file's name opens the note with its References panel", async ({ browser }) => {
  test.setTimeout(120_000);
  const admin = await adminPage(browser);
  const alice = await newUserPage(browser, admin, "E2E Results Reference Alice");
  try {
    const stamp = Date.now();
    const word = `ledger${stamp}`;
    const note = await createNoteViaApi(alice, `E2E reference result ${stamp}`, "Notes on the budget.");
    const filed = await alice.request.post("/api/spaces/me/items/files", {
      headers: { Origin: E2E_ORIGIN },
      multipart: { file: { name: `budget-${word}.txt`, mimeType: "text/plain", buffer: Buffer.from("Budget lines\n") } },
    });
    expect(filed.status(), await filed.text()).toBe(201);
    const { item } = (await filed.json()) as { item: { id: string } };
    const referenced = await alice.request.post(`/api/notes/${note.id}/references`, { data: { targets: [{ kind: "item", itemId: item.id }] } });
    expect(referenced.status(), `POST references → HTTP ${referenced.status()} ${await referenced.text()}`).toBe(201);
    const hit = (await search(alice, word)).hits.find((h) => h.note.id === note.id);
    expect(hit?.matches, "the reference is searchable at once").toEqual([expect.objectContaining({ reference: { itemId: item.id, name: `budget-${word}.txt` } })]);

    await alice.goto("/");
    const sidebar = alice.getByRole("complementary");
    await sidebar.getByRole("textbox", { name: "Search notes" }).fill(word);
    const row = hitRow(sidebar, note.id);
    await expect(row.getByText(`Referenced file “budget-${word}.txt”`, { exact: true })).toBeVisible({ timeout: 15_000 });
    await row.getByTestId("body-match").click();
    await alice.waitForURL((u) => u.pathname === pathOf(note), { timeout: 15_000 });
    await expect(alice.getByRole("textbox", { name: "Note title" })).toHaveValue(note.title, { timeout: 15_000 });
    await expect(alice.getByTestId("references-panel")).toBeVisible({ timeout: 15_000 });
  } finally {
    await alice.context().close();
    await admin.context().close();
  }
});

test("108-3 phone: an attachment match of the open note closes the search layer and scrolls to the file block after the note's position is restored", async ({ browser }) => {
  test.setTimeout(240_000);
  const admin = await adminPage(browser);
  const alice = await newUserPage(browser, admin, "E2E Results Phone Alice", { viewport: PHONE });
  try {
    await alice.addInitScript(recordScrolls);
    const stamp = Date.now();
    const word = `osprey${stamp}`;
    const note = await createNoteViaApi(alice, `E2E phone attachment ${stamp}`, filler("before", 80));
    const path = pathOf(note);
    const upload = await attachReport(alice, note.id, [{ text: `A scanned page that names ${word}.`, source: "ocr" }], filler("after", 40));
    await waitForAttachmentPage(alice, word, note.id, upload.id, 1);

    await alice.goto(path);
    await expect(alice.getByRole("textbox", { name: "Note title" })).toHaveValue(note.title, { timeout: 15_000 });
    const blockId = await fileBlockId(alice, upload.id);
    const block = alice.locator(`.bn-block-outer[data-id="${blockId}"]`);
    // Resolves on the scroll event, which is what AppShell records the note's position from.
    await alice.evaluate(
      () =>
        new Promise<void>((resolve) => {
          window.addEventListener("scroll", () => resolve(), { once: true });
          window.scrollTo(0, 900);
        }),
    );
    expect(await alice.evaluate(() => window.scrollY)).toBe(900);
    await expect(block).not.toBeInViewport();
    const startTop = (await blockRect(alice, blockId)).top;
    const historyLength = await alice.evaluate(() => history.length);

    const input = await openPhoneSearch(alice, word);
    const match = hitRow(alice.getByRole("complementary"), note.id).getByTestId("body-match");
    await expect(match.getByText("In attachment “report.pdf”, page 1", { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(match).toBeInViewport();
    await clearScrollLog(alice);
    const tappedAt = Date.now();
    await clickAt(alice, match);

    await expect(input).toBeHidden();
    const inView = await expectBlockInView(alice, blockId, 3_000);
    const inViewMs = Date.now() - tappedAt;
    await expectBlockUnderHeader(alice, blockId);
    const url = new URL(alice.url());
    expect(url.pathname).toBe(path);
    expect(url.hash).toBe("");
    expect(await alice.evaluate(() => history.length)).toBe(historyLength);
    expect(inView.scrollY).not.toBe(900);

    const log = await scrollLog(alice);
    console.log(`[108] phone same note: block top ${Math.round(startTop)} at scrollY 900, in view after ${inViewMs} ms at scrollY ${inView.scrollY}, top ${Math.round(inView.top)};${JSON.stringify(log)}`);
    const restore = log.findLastIndex((e) => e.call === "scrollTo" && e.y === 900);
    const toBlock = log.findIndex((e) => e.call === "scrollIntoView" && e.id === blockId);
    expect(restore, JSON.stringify(log)).not.toBe(-1);
    expect(toBlock, JSON.stringify(log)).toBeGreaterThan(restore);
    expect(log.some((e) => e.call === "flash" && e.id === blockId), JSON.stringify(log)).toBe(true);

    // Nothing to wait for: this checks that no later restore moves the page.
    await alice.waitForTimeout(1_000);
    expect(await alice.evaluate(() => window.scrollY)).toBe(inView.scrollY);
    await expect(block).toBeInViewport();
    await expect(alice.getByRole("dialog")).toHaveCount(0);
  } finally {
    await alice.context().close();
    await admin.context().close();
  }
});

test("108-4 phone: an attachment match of another note opens it at the file block without the viewer", async ({ browser }) => {
  test.setTimeout(240_000);
  const admin = await adminPage(browser);
  const alice = await newUserPage(browser, admin, "E2E Results Phone Other Alice", { viewport: PHONE });
  try {
    await alice.addInitScript(recordScrolls);
    const stamp = Date.now();
    const word = `osprey${stamp}`;
    const target = await createNoteViaApi(alice, `E2E phone attachment target ${stamp}`, filler("before", 80));
    const other = await createNoteViaApi(alice, `E2E phone attachment start ${stamp}`, "Nothing attached here.");
    const upload = await attachReport(alice, target.id, [{ text: `A scanned page that names ${word}.`, source: "ocr" }], filler("after", 40));
    await waitForAttachmentPage(alice, word, target.id, upload.id, 1);

    await alice.goto(pathOf(other));
    await expect(alice.getByRole("textbox", { name: "Note title" })).toHaveValue(other.title, { timeout: 15_000 });
    const input = await openPhoneSearch(alice, word);
    const match = hitRow(alice.getByRole("complementary"), target.id).getByTestId("body-match");
    await expect(match.getByText("In attachment “report.pdf”, page 1", { exact: true })).toBeVisible({ timeout: 15_000 });
    await clickAt(alice, match);

    await expect(input).toBeHidden();
    await alice.waitForURL((u) => u.pathname === pathOf(target) && u.hash === "", { timeout: 15_000 });
    await expect(alice.getByRole("textbox", { name: "Note title" })).toHaveValue(target.title, { timeout: 15_000 });
    const blockId = await fileBlockId(alice, upload.id);
    const inView = await expectBlockInView(alice, blockId, 15_000);
    await expectBlockUnderHeader(alice, blockId);
    const log = await scrollLog(alice);
    expect(log.some((e) => e.call === "flash" && e.id === blockId), JSON.stringify(log)).toBe(true);
    // Nothing to wait for: this checks that the page stays put and no viewer opens afterwards.
    await alice.waitForTimeout(1_000);
    expect(await alice.evaluate(() => window.scrollY)).toBe(inView.scrollY);
    await expect(alice.getByRole("dialog")).toHaveCount(0);
  } finally {
    await alice.context().close();
    await admin.context().close();
  }
});
