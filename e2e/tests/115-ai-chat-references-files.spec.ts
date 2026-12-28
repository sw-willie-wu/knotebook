import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import type { ExtractionStatusDto } from "../../packages/shared/src/extraction.js";
import { ADMIN, loginAs } from "./helpers.js";
import { RUN, createAccount, openAs, type Account } from "./knowledge-helpers.js";
import { pdfBytes } from "./upload-fixtures.js";

/**
 * Files and links as a conversation's references (#699). The chat model is `/chat` of e2e/stubs/ai-stub.mjs: on `E2E-FILE` it
 * reads the first file of the references listed before the question and answers with the start of its text. Chat is a site-wide
 * switch and later specs count six sidebar tabs, so `afterAll` turns it off and disables the provider made here.
 */

test.describe.configure({ mode: "serial" });
test.use({ actionTimeout: 15_000 });

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };
const PROVIDER = `E2E chat files provider ${RUN}`;
const MODEL = `E2E chat files model ${RUN}`;
const MARKER = `quokka${RUN}`;
const FIRST_FILE = `brief-${RUN}.txt`;
const SECOND_FILE = `ledger-${RUN}.txt`;
const PDF_FILE = `scan-${RUN}.pdf`;
const LINK_URL = `https://example.com/handbook-${RUN}`;
const LINK_TITLE = `Team handbook ${RUN}`;
const PHONE_LINK_URL = `https://example.com/phone-${RUN}`;
const PHONE_LINK_TITLE = `Phone link ${RUN}`;

const NOT_ADDED = "Saved in your personal space's library, but not added to this conversation. Use “Pick from the space library” to add it.";
const LINK_REUSED = "That address is already in the library, so the existing link was kept.";
const REMOVE = "Remove reference (does not delete)";
const PICK_LIBRARY = "Pick from the space library";

let alice: Account;
let admin: { context: BrowserContext; page: Page };
let desk: { context: BrowserContext; page: Page };
let conversationId: string;

const chatInput = (page: Page) => page.getByRole("textbox", { name: "Ask a question…", exact: true });
const chatRegion = (page: Page) => page.getByRole("region", { name: "Chat", exact: true });

// The conversation page's top bar: the title field, then the one ⋮ button whose menu holds References (N) and Delete conversation.
const chatMore = (page: Page) =>
  page
    .locator("header")
    .filter({ has: page.getByRole("textbox", { name: "Conversation title", exact: true }) })
    .getByRole("button", { name: "More", exact: true });

async function chooseFromChatMenu(page: Page, name: string): Promise<void> {
  await chatMore(page).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}

async function expectReferencesCount(page: Page, count: number): Promise<void> {
  await chatMore(page).click();
  await expect(page.getByRole("menuitem", { name: `References (${count})`, exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
}
const referencesPanel = (page: Page) => page.getByRole("complementary", { name: "References", exact: true });
const category = (scope: Locator, kind: "note" | "file" | "link") => scope.getByTestId(`references-category-${kind}`);

/** The rows of the reference list, not the upload rows above it, which have no remove button. */
function listed(scope: Locator): Locator {
  return scope.getByRole("listitem").filter({ has: scope.page().getByRole("button", { name: REMOVE, exact: true }) });
}

function listedRow(scope: Locator, name: string): Locator {
  return listed(scope).filter({ has: scope.page().getByText(name, { exact: true }) });
}

async function ask(page: Page, question: string): Promise<void> {
  const input = chatInput(page);
  await input.fill(question);
  // Send stays off until the conversation has loaded, and Enter does nothing while it is.
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  await input.press("Enter");
}

async function extractionCounts(page: Page): Promise<ExtractionStatusDto["counts"]> {
  const res = await page.request.get("/api/admin/extraction");
  expect(res.status(), `GET /api/admin/extraction → HTTP ${res.status()}`).toBe(200);
  return ((await res.json()) as ExtractionStatusDto).counts;
}

/** Earlier files may still be queued; starting from an empty queue makes the expected count exact. */
async function settledCounts(page: Page): Promise<ExtractionStatusDto["counts"]> {
  await expect.poll(async () => (await extractionCounts(page)).pending, { timeout: 60_000 }).toBe(0);
  return extractionCounts(page);
}

async function libraryItems(page: Page, kind: "file" | "link"): Promise<Array<{ id: string; fileName?: string | null; url?: string; title?: string | null }>> {
  const res = await page.request.get(`/api/spaces/me/items?kind=${kind}`);
  expect(res.status(), await res.text()).toBe(200);
  return ((await res.json()) as { items: Array<{ id: string; fileName?: string | null; url?: string; title?: string | null }> }).items;
}

async function conversationItemIds(page: Page): Promise<string[]> {
  const res = await page.request.get(`/api/ai/chat/conversations/${conversationId}/references`);
  expect(res.status(), await res.text()).toBe(200);
  const { references } = (await res.json()) as { references: Array<{ kind: string; itemId?: string }> };
  return references.flatMap((r) => (r.kind !== "note" && r.itemId !== undefined ? [r.itemId] : []));
}

async function uploadText(page: Page, name: string, text: string): Promise<void> {
  await page.getByTestId("references-file-input").setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(text, "utf8") });
}

async function pickFromLibrary(page: Page, scope: Locator, name: string): Promise<void> {
  await scope.getByRole("button", { name: PICK_LIBRARY, exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Pick files from the space library" });
  const row = picker.locator("label").filter({ hasText: name });
  await expect(row).toBeVisible();
  await expect(row).not.toContainText("Added");
  await picker.getByText(name, { exact: true }).click();
  await picker.getByRole("button", { name: "Add (1)", exact: true }).click();
  await expect(picker).toHaveCount(0);
  await expect(listedRow(scope, name)).toHaveCount(1);
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  alice = await createAccount(browser, "alice");
  const adminContext = await browser.newContext({ viewport: DESKTOP });
  const adminPage = await adminContext.newPage();
  admin = { context: adminContext, page: adminPage };
  await loginAs(adminPage, ADMIN.email, ADMIN.password);
  desk = await openAs(browser, alice, { viewport: DESKTOP });
});

test.afterAll(async ({ browser }) => {
  await desk?.context.close();
  await admin?.context.close();
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await loginAs(page, ADMIN.email, ADMIN.password);
    const restored = await page.request.patch("/api/admin/ai/chat/settings", { data: { enabled: false } });
    expect(restored.status(), await restored.text()).toBe(200);
    const listedProviders = await page.request.get("/api/admin/ai/providers");
    expect(listedProviders.status()).toBe(200);
    const { providers } = (await listedProviders.json()) as { providers: Array<{ id: string; name: string }> };
    for (const provider of providers.filter((p) => p.name === PROVIDER)) {
      const disabled = await page.request.patch(`/api/admin/ai/providers/${provider.id}`, { data: { enabled: false } });
      expect(disabled.status(), await disabled.text()).toBe(200);
    }
  } finally {
    await context.close();
  }
});

test("an admin adds a model with tool calling through the API, it passes the chat check, and chat is turned on", async () => {
  const request = admin.page.request;
  const provider = await request.post("/api/admin/ai/providers", { data: { name: PROVIDER, type: "openai_compatible", baseUrl: "http://ai-stub:9500/chat" } });
  expect(provider.ok(), await provider.text()).toBe(true);
  const { id: providerId } = (await provider.json()) as { id: string };
  const model = await request.post("/api/admin/ai/models", { data: { providerId, modelId: "e2e-chat-files-model", displayName: MODEL, isDefault: false } });
  expect(model.ok(), await model.text()).toBe(true);
  const { id: modelId } = (await model.json()) as { id: string };
  const check = await request.post(`/api/admin/ai/models/${modelId}/tool-check`, { timeout: 30_000 });
  expect(check.status(), await check.text()).toBe(200);
  expect(((await check.json()) as { result: string }).result).toBe("supported");
  const on = await request.patch("/api/admin/ai/chat/settings", { data: { enabled: true } });
  expect(on.status(), await on.text()).toBe(200);

  const status = await desk.page.request.get("/api/ai/chat/status");
  expect(status.status()).toBe(200);
  expect(await status.json()).toMatchObject({ enabled: true, available: true });
});

test("a text file uploaded in the conversation's references is read by chat, and its extracted text reaches the model", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  await page.goto("/");
  const sidebar = page.getByRole("complementary").filter({ has: page.getByRole("tablist", { name: "Sidebar sections" }) });
  const chatTab = sidebar.getByRole("tablist", { name: "Sidebar sections" }).getByRole("tab", { name: "Chat", exact: true });
  await chatTab.click();
  await expect(chatTab).toHaveAttribute("aria-selected", "true");
  await sidebar.getByRole("tabpanel").getByRole("button", { name: "New chat", exact: true }).click();
  await page.waitForURL((url) => /^\/chat\/[0-9a-f-]{36}$/.test(url.pathname));
  await expect(chatInput(page)).toBeVisible();
  conversationId = new URL(page.url()).pathname.split("/")[2]!;

  await chooseFromChatMenu(page, "References (0)");
  const panel = referencesPanel(page);
  const files = category(panel, "file");
  const links = category(panel, "link");
  await expect(files.getByText("Nothing referenced yet", { exact: true })).toBeVisible();
  await expect(links.getByText("Nothing referenced yet", { exact: true })).toBeVisible();
  await expect(files.getByText(/saved in your personal space/)).toHaveCount(0);
  await expect(links.getByText(/doesn't open links/)).toHaveCount(0);

  const before = await settledCounts(admin.page);
  await uploadText(page, FIRST_FILE, `The ${MARKER} report is filed here.\nA second line the answer does not quote.\n`);
  await expect(listedRow(files, FIRST_FILE)).toHaveCount(1, { timeout: 20_000 });
  await expect(files.getByRole("list", { name: "Upload", exact: true })).toHaveCount(0);
  await expectReferencesCount(page, 1);
  await expect
    .poll(async () => {
      const counts = await extractionCounts(admin.page);
      return { pending: counts.pending, done: counts.done };
    }, { timeout: 60_000 })
    .toEqual({ pending: 0, done: before.done + 1 });

  await ask(page, "E2E-FILE what does the brief say?");
  const chat = chatRegion(page);
  const record = chat.getByRole("button", { name: "Looked things up 2 times", exact: true }).last();
  await record.click();
  const steps = page.locator(`[id="${await record.getAttribute("aria-controls")}"]`);
  await expect(steps).toContainText("Read this conversation's references: 1 file.");
  await expect(steps).toContainText(`Read the file “${FIRST_FILE}” in this conversation's references`);
  await expect(chat).toContainText(`File text: The ${MARKER} report`);
  await expect(page.getByText("AI can make mistakes. Check important information.", { exact: true })).toBeVisible();
  await expect(chat).not.toContainText("can't read");
  await expect(chat).not.toContainText("can't be read");
});

test("removing the file only takes it off the conversation; it stays in the personal library and can be picked again", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  const files = category(referencesPanel(page), "file");
  const item = (await libraryItems(page, "file")).find((i) => i.fileName === FIRST_FILE);
  expect(item, "the uploaded file is in the personal library").toBeDefined();

  await listedRow(files, FIRST_FILE).getByRole("button", { name: REMOVE, exact: true }).click();
  await expect(listed(files)).toHaveCount(0);
  await expectReferencesCount(page, 0);
  expect((await libraryItems(page, "file")).map((i) => i.id)).toContain(item!.id);
  expect(await conversationItemIds(page)).toEqual([]);

  await pickFromLibrary(page, files, FIRST_FILE);
  expect(await conversationItemIds(page)).toEqual([item!.id]);
});

test("a link added in the conversation is saved in the personal library; adding the same address again reuses it and keeps one row", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  const links = category(referencesPanel(page), "link");
  await links.getByRole("button", { name: "Add link", exact: true }).click();
  await links.getByLabel("Address").fill(LINK_URL);
  await links.getByLabel("Title (optional)").fill(LINK_TITLE);
  await links.getByRole("button", { name: "Add", exact: true }).click();
  await expect(links.getByLabel("Address")).toHaveCount(0);
  await expect(listedRow(links, LINK_TITLE)).toHaveCount(1);
  const saved = (await libraryItems(page, "link")).filter((i) => i.url === LINK_URL);
  expect(saved).toHaveLength(1);
  expect(saved[0]!.title).toBe(LINK_TITLE);

  await links.getByRole("button", { name: "Add link", exact: true }).click();
  await links.getByLabel("Address").fill(LINK_URL);
  await links.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.getByText(LINK_REUSED, { exact: true })).toBeVisible();
  await expect(links.getByLabel("Address")).toHaveCount(0);
  await expect(listed(links)).toHaveCount(1);
  expect((await libraryItems(page, "link")).filter((i) => i.url === LINK_URL)).toHaveLength(1);
  expect((await conversationItemIds(page)).filter((id) => id === saved[0]!.id)).toHaveLength(1);
});

test("when adding to the conversation fails after the upload, the row says the file is in the library, and it can be picked from there", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  const files = category(referencesPanel(page), "file");
  const pattern = "**/api/ai/chat/conversations/*/references";
  let refused = 0;
  // Only the browser's one request is answered here; the server never sees it.
  await page.route(pattern, async (route) => {
    if (route.request().method() !== "POST" || refused > 0) return route.fallback();
    refused += 1;
    await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "internal", message: "Injected by the test." }) });
  });
  try {
    await uploadText(page, SECOND_FILE, `The ledger for ${RUN}.\n`);
    await expect(files.getByRole("alert")).toHaveText(`${SECOND_FILE}: ${NOT_ADDED}`, { timeout: 20_000 });
  } finally {
    await page.unroute(pattern);
  }
  expect(refused).toBe(1);

  const item = (await libraryItems(page, "file")).find((i) => i.fileName === SECOND_FILE);
  expect(item, "the file is in the personal library").toBeDefined();
  await expect(listedRow(files, SECOND_FILE)).toHaveCount(0);
  await expect(listed(files)).toHaveCount(1);

  await files.getByRole("button", { name: `Dismiss: ${SECOND_FILE}`, exact: true }).click();
  await expect(files.getByRole("alert")).toHaveCount(0);
  await files.getByRole("button", { name: PICK_LIBRARY, exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Pick files from the space library" });
  await expect(picker.locator("label").filter({ hasText: FIRST_FILE })).toContainText("Added");
  await picker.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(picker).toHaveCount(0);
  await pickFromLibrary(page, files, SECOND_FILE);
  expect(await conversationItemIds(page)).toContain(item!.id);
});

test("a file whose text extraction failed is shown in the step list as unreadable", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  const files = category(referencesPanel(page), "file");
  const before = await settledCounts(admin.page);
  // The extractor stub answers 422 when the segments line after `%%EOF` isn't a JSON array.
  const pdf = Buffer.concat([Buffer.from(pdfBytes()), Buffer.from("KNOTEBOOK-E2E-SEGMENTS not-json\n", "utf8")]);
  await page.getByTestId("references-file-input").setInputFiles({ name: PDF_FILE, mimeType: "application/pdf", buffer: pdf });
  await expect(listedRow(files, PDF_FILE)).toHaveCount(1, { timeout: 20_000 });
  await expect
    .poll(async () => {
      const counts = await extractionCounts(admin.page);
      return { pending: counts.pending, failed: counts.failed };
    }, { timeout: 60_000 })
    .toEqual({ pending: 0, failed: before.failed + 1 });

  // The stub reads the first file listed, so the PDF has to be the only one left.
  for (const name of [FIRST_FILE, SECOND_FILE]) {
    await listedRow(files, name).getByRole("button", { name: REMOVE, exact: true }).click();
    await expect(listedRow(files, name)).toHaveCount(0);
  }
  await expect(listed(files)).toHaveCount(1);

  await ask(page, "E2E-FILE read the scan");
  const chat = chatRegion(page);
  await expect(chat).toContainText("File not read: not_extracted");
  const record = chat.getByRole("button", { name: "Looked things up 2 times", exact: true }).last();
  await record.click();
  const steps = page.locator(`[id="${await record.getAttribute("aria-controls")}"]`);
  await expect(steps).toContainText("Read this conversation's references: 1 file; 1 link, address and title only.");
  await expect(steps).toContainText(`The text of the file “${PDF_FILE}” can't be read (extraction failed)`);
  await expect(steps).not.toContainText(`Read the file “${PDF_FILE}”`);
});

test("on a phone the references sheet adds a link", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await openAs(browser, alice, { viewport: PHONE, hasTouch: true, isMobile: true });
  try {
    await page.goto(`/chat/${conversationId}`);
    await expect(chatInput(page)).toBeVisible({ timeout: 15_000 });
    await chooseFromChatMenu(page, "References (2)");
    const sheet = page.getByTestId("references-sheet");
    await expect(sheet).toBeVisible();
    await expect(page.getByTestId("references-panel")).toHaveCount(0);
    const links = category(sheet, "link");
    await expect(listed(links)).toHaveCount(1);
    await links.getByRole("button", { name: "Add link", exact: true }).click();
    await links.getByLabel("Address").fill(PHONE_LINK_URL);
    await links.getByLabel("Title (optional)").fill(PHONE_LINK_TITLE);
    await links.getByRole("button", { name: "Add", exact: true }).click();
    await expect(links.getByLabel("Address")).toHaveCount(0);
    await expect(listed(links)).toHaveCount(2);
    await expect(listedRow(links, PHONE_LINK_TITLE)).toHaveCount(1);
    await sheet.getByRole("button", { name: "Back", exact: true }).click();
    await expect(sheet).toHaveCount(0);
    await expectReferencesCount(page, 3);
  } finally {
    await context.close();
  }
});
