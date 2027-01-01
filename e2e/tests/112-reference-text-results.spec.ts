import { expect, test, type Browser, type BrowserContextOptions, type Locator, type Page } from "@playwright/test";
import { E2E_ORIGIN } from "../ports.js";
import { ADMIN, createUserViaInvite, loginAs, randomEmail, searchGroups } from "./helpers.js";
import { pdfWithStubPages } from "./upload-fixtures.js";

// #712. The reader is never a member of the library the file is in: a member's click opens the file by itself, anyone else's goes
// through a note that references it. A library file's text becomes searchable once the extraction that follows the upload has finished, so the first hit
// is polled for, with room for slow CI machines. Fresh users per test: the search limiter (60 per minute per user) is shared
// by the polling and the sidebar.

const PASSWORD = "e2e-reference-results-pw";
const DESKTOP = { width: 1400, height: 1000 };
const PHONE = { width: 390, height: 844 };
type Created = { id: string; title: string; slug: string; ownerHandle: string };
type FlashEntry = { id: string | null; shown: boolean; inReferences: boolean; hostScrolls: boolean; hostPositioned: boolean; searchShown: boolean };

const pathOf = (n: Created) => `/n/${n.ownerHandle}/${n.slug}`;

async function adminPage(browser: Browser): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await loginAs(page, ADMIN.email, ADMIN.password);
  await expect(page).toHaveURL(/\/$/);
  return page;
}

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

async function shareWith(owner: Page, noteId: string, reader: Page): Promise<void> {
  const me = (await (await reader.request.get("/api/auth/me")).json()) as { email: string };
  const res = await owner.request.put(`/api/notes/${noteId}/shares`, { data: { email: me.email, role: "editor" } });
  expect(res.ok(), await res.text()).toBe(true);
}

async function referenceMinutes(owner: Page, reader: Page, noteId: string, word: string): Promise<string> {
  const uploaded = await owner.request.post(`/api/notes/${noteId}/references/files`, {
    headers: { Origin: E2E_ORIGIN },
    multipart: {
      file: {
        name: "minutes.pdf",
        mimeType: "application/pdf",
        buffer: pdfWithStubPages([
          { text: "Opening page.", source: "text_layer" },
          { text: `Second page names ${word}.`, source: "text_layer" },
        ]),
      },
    },
  });
  expect(uploaded.status(), await uploaded.text()).toBe(201);
  const itemId = ((await uploaded.json()) as { item: { id: string } }).item.id;
  await expect
    .poll(
      async () => {
        const file = (await searchGroups(reader, word))?.library.results.find((r) => r.id === itemId);
        return file?.kind === "library" ? { space: file.space, via: file.viaNote?.id, page: file.places[0]?.part?.number } : null;
      },
      { intervals: [1_000, 2_000], timeout: 60_000, message: "the referenced file's second page never became searchable" },
    )
    .toEqual({ space: null, via: noteId, page: 2 });
  return itemId;
}

const fileRow = (scope: Locator, itemId: string) => scope.locator(`a[data-file-preview][href*="/api/space-items/${itemId}/file"]`);

const hitRow = (scope: Page | Locator, itemId: string) =>
  scope.getByRole("region", { name: "Search results" }).locator(`li[data-testid="search-hit"][data-node-id="${itemId}"]`);

const searchShownNow = (page: Page) => page.evaluate(() => (window as unknown as { __searchShown: () => boolean }).__searchShown());

// The flash lasts two seconds and the viewer may cover it, so each one is recorded as it is added, with where it was placed.
// A positioned scroll container is what makes the flash scroll with the list.
function recordFlashes(): void {
  const log: unknown[] = [];
  const searchShown = () => Array.from(document.querySelectorAll<HTMLInputElement>('input[aria-label="Search notes"]')).some((i) => i.checkVisibility());
  (window as unknown as { __flashLog: unknown[]; __searchShown: () => boolean }).__flashLog = log;
  (window as unknown as { __flashLog: unknown[]; __searchShown: () => boolean }).__searchShown = searchShown;
  new MutationObserver((records) => {
    for (const r of records)
      for (const n of r.addedNodes) {
        if (!(n instanceof Element) || !n.hasAttribute("data-anchor-flash")) continue;
        const host = n.parentElement;
        log.push({
          id: n.getAttribute("data-anchor-flash"),
          // A row still behind the change log is display: none, so its flash would have no size.
          shown: n.checkVisibility() && n.getBoundingClientRect().height > 0,
          inReferences: n.closest('[data-testid="references-panel"], [data-testid="references-sheet"]') !== null,
          hostScrolls: host !== null && getComputedStyle(host).overflowY === "auto",
          hostPositioned: host !== null && getComputedStyle(host).position !== "static",
          searchShown: searchShown(),
        });
      }
  }).observe(document, { childList: true, subtree: true });
}

const flashLog = (page: Page) => page.evaluate(() => (window as unknown as { __flashLog: FlashEntry[] }).__flashLog.slice());

async function expectRowFlashed(page: Page, itemId: string): Promise<FlashEntry> {
  await expect.poll(async () => (await flashLog(page)).some((e) => e.id === itemId), { timeout: 15_000, message: "the file's row never flashed" }).toBe(true);
  const entry = (await flashLog(page)).find((e) => e.id === itemId)!;
  expect(entry, JSON.stringify(entry)).toMatchObject({ shown: true, inReferences: true, hostScrolls: true, hostPositioned: true });
  return entry;
}

// Coordinates, as in 108: Playwright's own scroll-into-view before a click could move the phone page under test.
async function clickAt(page: Page, target: Locator): Promise<void> {
  const box = await target.boundingBox();
  expect(box, "target has no box").not.toBeNull();
  await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
}

// The viewer sets the rest of the page aria-hidden, so role locators outside it are used only once it is closed.
async function expectViewerAtPage2(page: Page, itemId: string, note: Created): Promise<void> {
  const viewer = page.getByRole("dialog", { name: "minutes.pdf" });
  await expect(viewer).toBeVisible({ timeout: 20_000 });
  await expect(viewer.locator("iframe")).toHaveAttribute("src", new RegExp(`/api/space-items/${itemId}/file\\?note=${note.id}#page=2$`));
  await viewer.getByRole("button", { name: "Close", exact: true }).click();
  await expect(viewer).toHaveCount(0);
}

test("112-1 a match in a referenced file's text names the file and page, and opens the References panel and the file at that page", async ({ browser }) => {
  test.setTimeout(240_000);
  const admin = await adminPage(browser);
  const alice = await newUserPage(browser, admin, "E2E Reference Results Alice");
  const bob = await newUserPage(browser, admin, "E2E Reference Results Bob", { viewport: DESKTOP });
  try {
    await bob.addInitScript(recordFlashes);
    const stamp = Date.now();
    const word = `kestrel${stamp}`;
    const note = await createNoteViaApi(alice, `E2E reference results ${stamp}`, "Quarterly papers.");
    await shareWith(alice, note.id, bob);
    const itemId = await referenceMinutes(alice, bob, note.id, word);

    await bob.goto("/");
    const sidebar = bob.getByRole("complementary");
    await sidebar.getByRole("textbox", { name: "Search notes" }).fill(word);
    const row = hitRow(sidebar, itemId);
    await expect(row).toHaveCount(1, { timeout: 15_000 });
    await expect(row.getByText("Page 2", { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(row.getByTestId("body-match")).toContainText(word);
    await expect(row.getByText(`In note “${note.title}”`, { exact: true })).toBeVisible();
    await expect(row.getByTestId("body-match")).toHaveAttribute("href", pathOf(note));
    await expect(sidebar.getByRole("region", { name: "Search results" }).locator('a[href*="#b-"]')).toHaveCount(0);

    await row.getByTestId("body-match").click();
    await bob.waitForURL((u) => u.pathname === pathOf(note) && u.hash === "", { timeout: 15_000 });
    await expectViewerAtPage2(bob, itemId, note);
    await expect(bob.getByRole("textbox", { name: "Note title" })).toHaveValue(note.title, { timeout: 15_000 });
    const panel = bob.getByTestId("references-panel");
    await expect(panel).toBeVisible({ timeout: 15_000 });
    await expect(panel.getByTestId("references-category-file").locator("button[aria-expanded]")).toHaveAttribute("aria-expanded", "true");
    await expect(fileRow(panel, itemId)).toBeVisible();
    await expectRowFlashed(bob, itemId);
  } finally {
    await alice.context().close();
    await bob.context().close();
    await admin.context().close();
  }
});

test("112-2 with the Files category folded, the click still finds the file's row", async ({ browser }) => {
  test.setTimeout(240_000);
  const admin = await adminPage(browser);
  const alice = await newUserPage(browser, admin, "E2E Reference Folded Alice");
  const bob = await newUserPage(browser, admin, "E2E Reference Folded Bob", { viewport: DESKTOP });
  try {
    await bob.addInitScript(recordFlashes);
    const stamp = Date.now();
    const word = `plover${stamp}`;
    const note = await createNoteViaApi(alice, `E2E reference folded ${stamp}`, "Quarterly papers.");
    await shareWith(alice, note.id, bob);
    const itemId = await referenceMinutes(alice, bob, note.id, word);

    await bob.goto(pathOf(note));
    await expect(bob.getByRole("textbox", { name: "Note title" })).toHaveValue(note.title, { timeout: 15_000 });
    await bob.getByTestId("references-bubble").click();
    const panel = bob.getByTestId("references-panel");
    const filesHeader = panel.getByTestId("references-category-file").locator("button[aria-expanded]");
    await expect(filesHeader).toHaveAttribute("aria-expanded", "true", { timeout: 15_000 });
    await filesHeader.click();
    await expect(filesHeader).toHaveAttribute("aria-expanded", "false");
    await expect(fileRow(panel, itemId)).toHaveCount(0);

    await bob.goto("/");
    const sidebar = bob.getByRole("complementary");
    await sidebar.getByRole("textbox", { name: "Search notes" }).fill(word);
    const row = hitRow(sidebar, itemId);
    await expect(row.getByText("Page 2", { exact: true })).toBeVisible({ timeout: 15_000 });
    await row.getByTestId("body-match").click();
    await bob.waitForURL((u) => u.pathname === pathOf(note), { timeout: 15_000 });
    await expectViewerAtPage2(bob, itemId, note);
    await expect(bob.getByRole("textbox", { name: "Note title" })).toHaveValue(note.title, { timeout: 15_000 });
    await expect(filesHeader).toHaveAttribute("aria-expanded", "true");
    await expect(fileRow(panel, itemId)).toBeVisible();
    await expectRowFlashed(bob, itemId);
  } finally {
    await alice.context().close();
    await bob.context().close();
    await admin.context().close();
  }
});

test("112-3 a click while the open note's References panel shows the change log goes back to the list and flashes the file's row", async ({ browser }) => {
  test.setTimeout(240_000);
  const admin = await adminPage(browser);
  const alice = await newUserPage(browser, admin, "E2E Reference Log Alice");
  const bob = await newUserPage(browser, admin, "E2E Reference Log Bob", { viewport: DESKTOP });
  try {
    await bob.addInitScript(recordFlashes);
    const stamp = Date.now();
    const word = `avocet${stamp}`;
    const note = await createNoteViaApi(alice, `E2E reference log ${stamp}`, "Quarterly papers.");
    await shareWith(alice, note.id, bob);
    const itemId = await referenceMinutes(alice, bob, note.id, word);

    await bob.goto(pathOf(note));
    await expect(bob.getByRole("textbox", { name: "Note title" })).toHaveValue(note.title, { timeout: 15_000 });
    await bob.getByTestId("references-bubble").click();
    const panel = bob.getByTestId("references-panel");
    await expect(fileRow(panel, itemId)).toBeVisible({ timeout: 15_000 });
    const logButton = panel.getByRole("button", { name: "Change log", exact: true });
    await logButton.click();
    await expect(logButton).toHaveAttribute("aria-pressed", "true");
    await expect(fileRow(panel, itemId)).toBeHidden();

    const sidebar = bob.getByRole("complementary");
    await sidebar.getByRole("textbox", { name: "Search notes" }).fill(word);
    const row = hitRow(sidebar, itemId);
    await expect(row.getByText("Page 2", { exact: true })).toBeVisible({ timeout: 15_000 });
    const historyLength = await bob.evaluate(() => history.length);
    await row.getByTestId("body-match").click();
    await expectViewerAtPage2(bob, itemId, note);
    expect(new URL(bob.url()).pathname).toBe(pathOf(note));
    expect(await bob.evaluate(() => history.length)).toBe(historyLength);
    await expect(logButton).toHaveAttribute("aria-pressed", "false");
    await expect(fileRow(panel, itemId)).toBeVisible();
    await expectRowFlashed(bob, itemId);
  } finally {
    await alice.context().close();
    await bob.context().close();
    await admin.context().close();
  }
});

test("112-4 phone: the tap closes the search layer before the file's row in the References sheet flashes, and no viewer opens", async ({ browser }) => {
  test.setTimeout(240_000);
  const admin = await adminPage(browser);
  const alice = await newUserPage(browser, admin, "E2E Reference Phone Alice");
  const bob = await newUserPage(browser, admin, "E2E Reference Phone Bob", { viewport: PHONE });
  try {
    await bob.addInitScript(recordFlashes);
    const stamp = Date.now();
    const word = `curlew${stamp}`;
    const target = await createNoteViaApi(alice, `E2E reference phone target ${stamp}`, "Quarterly papers.");
    const start = await createNoteViaApi(bob, `E2E reference phone start ${stamp}`, "Nothing referenced here.");
    await shareWith(alice, target.id, bob);
    const itemId = await referenceMinutes(alice, bob, target.id, word);

    await bob.goto(pathOf(start));
    await expect(bob.getByRole("textbox", { name: "Note title" })).toHaveValue(start.title, { timeout: 15_000 });
    await clickAt(bob, bob.getByTestId("note-browse-bar").getByRole("button", { name: "Search notes", exact: true }));
    const input = bob.getByRole("textbox", { name: "Search notes", exact: true });
    await expect(input).toBeFocused();
    await input.fill(word);
    const match = hitRow(bob.getByRole("complementary"), itemId).getByTestId("body-match");
    await expect(match.getByText("Page 2", { exact: true })).toBeVisible({ timeout: 15_000 });
    expect(await searchShownNow(bob), "the probe sees the open search layer").toBe(true);
    await clickAt(bob, match);

    await expect(input).toBeHidden();
    await bob.waitForURL((u) => u.pathname === pathOf(target) && u.hash === "", { timeout: 15_000 });
    const sheet = bob.getByTestId("references-sheet");
    await expect(sheet).toBeVisible({ timeout: 15_000 });
    await expect(fileRow(sheet, itemId)).toBeVisible({ timeout: 15_000 });
    const flash = await expectRowFlashed(bob, itemId);
    expect(flash.searchShown, JSON.stringify(flash)).toBe(false);
    // Nothing to wait for: this checks that no viewer opens afterwards.
    await bob.waitForTimeout(1_000);
    await expect(bob.getByRole("dialog", { name: "minutes.pdf" })).toHaveCount(0);
  } finally {
    await alice.context().close();
    await bob.context().close();
    await admin.context().close();
  }
});
