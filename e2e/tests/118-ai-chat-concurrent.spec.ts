import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { ADMIN, loginAs } from "./helpers.js";
import { RUN, apiCreateNote, createAccount, openAs, waitForNoteTitle, type Account } from "./knowledge-helpers.js";

/**
 * Unread answers in the conversation lists (#739). The chat model is `/chat` of e2e/stubs/ai-stub.mjs: `E2E-SLOW` streams 20 parts
 * 300 ms apart, anything else answers at once. Chat is a site-wide switch and later specs count six sidebar tabs, so `afterAll`
 * puts the switch back and disables the provider made here.
 */

test.describe.configure({ mode: "serial" });
test.use({ actionTimeout: 15_000 });

const DESKTOP = { width: 1280, height: 800 };
const PROVIDER = `E2E chat unread provider ${RUN}`;
const NOTE_TITLE = `Tide table ${RUN}`;
const UNREAD = "New answer";
const RELATED = "Conversations with this note";

let alice: Account;
let admin: { context: BrowserContext; page: Page };
let desk: { context: BrowserContext; page: Page };
let chatWasOn: boolean;
let note: { id: string; path: string };
let chatA: string;
let chatB: string;

const sidebarOf = (page: Page) => page.getByRole("complementary").filter({ has: page.getByRole("tablist", { name: "Sidebar sections" }) });
const chatInput = (page: Page) => page.getByRole("textbox", { name: "Ask a question…", exact: true });
const chatPanel = (page: Page) => page.getByTestId("chat-panel");
const rowIn = (scope: Locator, id: string) => scope.locator(`li[data-node-kind="conversation"][data-node-id="${id}"]`);

async function showChatTab(page: Page): Promise<Locator> {
  const sidebar = sidebarOf(page);
  const tab = sidebar.getByRole("tablist", { name: "Sidebar sections" }).getByRole("tab", { name: "Chat", exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  return sidebar.getByRole("tabpanel");
}

async function startConversation(page: Page, previous?: string): Promise<string> {
  const panel = await showChatTab(page);
  await panel.getByRole("button", { name: "New chat", exact: true }).click();
  await page.waitForURL((url) => /^\/chat\/[0-9a-f-]{36}$/.test(url.pathname) && url.pathname !== `/chat/${previous}`);
  const id = new URL(page.url()).pathname.split("/")[2]!;
  // The address changes before the new conversation is drawn; its row turns current in the same render as its view, so the box is then its own.
  await expect(rowIn(panel, id).getByRole("link")).toHaveAttribute("aria-current", "page");
  await expect(chatInput(page)).toBeVisible();
  return id;
}

async function ask(input: Locator, question: string): Promise<void> {
  await input.fill(question);
  await input.press("Enter");
}

async function expectUnread(row: Locator): Promise<void> {
  await expect(row.locator("[data-chat-unread]")).toHaveCount(1);
  await expect(row).toContainText(UNREAD);
}

async function expectRead(row: Locator): Promise<void> {
  await expect(row).toBeVisible();
  await expect(row.locator("[data-chat-unread]")).toHaveCount(0);
  await expect(row).not.toContainText(UNREAD);
}

async function listedUnread(page: Page, id: string): Promise<boolean | undefined> {
  const res = await page.request.get("/api/ai/chat/conversations");
  expect(res.status(), await res.text()).toBe(200);
  const { conversations } = (await res.json()) as { conversations: Array<{ id: string; unread: boolean }> };
  return conversations.find((c) => c.id === id)?.unread;
}

async function answerStatuses(page: Page, id: string): Promise<string[]> {
  const res = await page.request.get(`/api/ai/chat/conversations/${id}`);
  expect(res.status(), await res.text()).toBe(200);
  const { messages } = (await res.json()) as { messages: Array<{ role: string; status: string }> };
  return messages.filter((m) => m.role === "assistant").map((m) => m.status);
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  alice = await createAccount(browser, "alice");
  const adminContext = await browser.newContext({ viewport: DESKTOP });
  const adminPage = await adminContext.newPage();
  admin = { context: adminContext, page: adminPage };
  await loginAs(adminPage, ADMIN.email, ADMIN.password);
  const settings = await adminPage.request.get("/api/admin/ai/chat/settings");
  expect(settings.status(), await settings.text()).toBe(200);
  chatWasOn = ((await settings.json()) as { enabled: boolean }).enabled;

  const provider = await adminPage.request.post("/api/admin/ai/providers", { data: { name: PROVIDER, type: "openai_compatible", baseUrl: "http://ai-stub:9500/chat" } });
  expect(provider.ok(), await provider.text()).toBe(true);
  const { id: providerId } = (await provider.json()) as { id: string };
  const model = await adminPage.request.post("/api/admin/ai/models", {
    data: { providerId, modelId: "e2e-chat-unread-model", displayName: `E2E chat unread model ${RUN}`, isDefault: false },
  });
  expect(model.ok(), await model.text()).toBe(true);
  const { id: modelId } = (await model.json()) as { id: string };
  const check = await adminPage.request.post(`/api/admin/ai/models/${modelId}/tool-check`, { timeout: 30_000 });
  expect(check.status(), await check.text()).toBe(200);
  expect(((await check.json()) as { result: string }).result).toBe("supported");
  const on = await adminPage.request.patch("/api/admin/ai/chat/settings", { data: { enabled: true } });
  expect(on.status(), await on.text()).toBe(200);

  desk = await openAs(browser, alice, { viewport: DESKTOP });
  note = await apiCreateNote(desk.page, NOTE_TITLE, "High tide comes twice a day.\n");
  const status = await desk.page.request.get("/api/ai/chat/status");
  expect(await status.json()).toMatchObject({ enabled: true, available: true });
});

test.afterAll(async ({ browser }) => {
  await desk?.context.close();
  await admin?.context.close();
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await loginAs(page, ADMIN.email, ADMIN.password);
    const restored = await page.request.patch("/api/admin/ai/chat/settings", { data: { enabled: chatWasOn ?? false } });
    expect(restored.status(), await restored.text()).toBe(200);
    const listed = await page.request.get("/api/admin/ai/providers");
    expect(listed.status()).toBe(200);
    const { providers } = (await listed.json()) as { providers: Array<{ id: string; name: string }> };
    for (const provider of providers.filter((p) => p.name === PROVIDER)) {
      const disabled = await page.request.patch(`/api/admin/ai/providers/${provider.id}`, { data: { enabled: false } });
      expect(disabled.status(), await disabled.text()).toBe(200);
    }
  } finally {
    await context.close();
  }
});

test("an answer that ends while another conversation is open marks its row New answer; opening it clears the mark, also after a reload and on another device", async ({ browser }) => {
  test.setTimeout(120_000);
  const page = desk.page;
  await page.goto("/");
  chatB = await startConversation(page);
  chatA = await startConversation(page, chatB);
  await ask(chatInput(page), "E2E-SLOW while B is open");
  await expect(page.getByRole("region", { name: "Chat", exact: true })).toContainText("s01");

  const panel = await showChatTab(page);
  await rowIn(panel, chatB).getByRole("link").click();
  await page.waitForURL((url) => url.pathname === `/chat/${chatB}`);
  await expect(chatInput(page)).toBeVisible();
  await expect.poll(() => answerStatuses(page, chatA), { timeout: 20_000 }).toEqual(["complete"]);
  await expectUnread(rowIn(panel, chatA));
  await expectRead(rowIn(panel, chatB));
  expect(await listedUnread(page, chatA)).toBe(true);

  await rowIn(panel, chatA).getByRole("link").click();
  await page.waitForURL((url) => url.pathname === `/chat/${chatA}`);
  await expect(rowIn(panel, chatA).getByRole("link")).toHaveAttribute("aria-current", "page");
  await expectRead(rowIn(panel, chatA));
  await expect.poll(() => listedUnread(page, chatA), { timeout: 10_000 }).toBe(false);

  // Reloaded on B, so A isn't on screen and only the server's state can hide its mark.
  await rowIn(panel, chatB).getByRole("link").click();
  await expect(rowIn(panel, chatB).getByRole("link")).toHaveAttribute("aria-current", "page");
  await page.reload();
  await expect(chatInput(page)).toBeVisible();
  await expectRead(rowIn(await showChatTab(page), chatA));

  const other = await openAs(browser, alice, { viewport: DESKTOP });
  try {
    await other.page.goto("/");
    await expectRead(rowIn(await showChatTab(other.page), chatA));
  } finally {
    await other.context.close();
  }
});

test("an answer that ends while its conversation stays on screen doesn't mark it", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  const panel = await showChatTab(page);
  await rowIn(panel, chatB).getByRole("link").click();
  await page.waitForURL((url) => url.pathname === `/chat/${chatB}`);
  const chat = page.getByRole("region", { name: "Chat", exact: true });
  // B has no message yet: its empty text shows once its own content has loaded, and the box then belongs to B.
  await expect(chat.getByText(/^Ask about any note you can read/)).toBeVisible();
  await ask(chatInput(page), "E2E-SLOW while B is on screen");
  await expect(chat).toContainText("s01");
  await expect(chat).toContainText("s20", { timeout: 20_000 });
  await expect.poll(() => answerStatuses(page, chatB), { timeout: 20_000 }).toEqual(["complete"]);
  await expect.poll(() => listedUnread(page, chatB), { timeout: 10_000 }).toBe(false);
  await expectRead(rowIn(panel, chatB));
});

test("an answer that ends in the chat panel beside a note doesn't mark its conversation", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  const added = await page.request.post(`/api/ai/chat/conversations/${chatB}/references`, { data: { targets: [{ kind: "note", noteId: note.id }] } });
  expect(added.status(), await added.text()).toBe(200);
  await page.goto(note.path);
  await waitForNoteTitle(page, NOTE_TITLE);
  await page.getByTestId("chat-bubble").click();
  const panel = chatPanel(page);
  await expect(panel.getByRole("heading", { level: 2 })).toHaveText(RELATED);
  await expectRead(rowIn(panel, chatB));
  await rowIn(panel, chatB).getByRole("button").click();
  const input = panel.getByRole("textbox", { name: "Ask a question…", exact: true });
  await expect(panel.getByRole("heading", { level: 2 })).toHaveText("E2E-SLOW while B is on screen");
  await expect(panel).toContainText("s20");
  await ask(input, "E2E-SLOW in the panel");
  await expect.poll(() => answerStatuses(page, chatB), { timeout: 30_000 }).toEqual(["complete", "complete"]);
  await expect.poll(() => listedUnread(page, chatB), { timeout: 10_000 }).toBe(false);
  await expectRead(rowIn(await showChatTab(page), chatB));

  await panel.getByRole("button", { name: "Back to list", exact: true }).click();
  await expect(panel.getByRole("heading", { level: 2 })).toHaveText(RELATED);
  await expectRead(rowIn(panel, chatB));
});

test("in select mode an unread row keeps its mark, and its check box says New answer after the title", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  // Answered over the API before the page loads, so the list the page reads already has the answer.
  const answered = await page.request.post("/api/ai/chat/questions", { data: { conversation_id: chatA, question: "Anything new?" } });
  expect(answered.status(), await answered.text()).toBe(200);
  expect(await listedUnread(page, chatA)).toBe(true);
  await page.goto("/");

  const panel = await showChatTab(page);
  await expectUnread(rowIn(panel, chatA));
  await expectRead(rowIn(panel, chatB));
  await panel.getByRole("button", { name: "Select", exact: true }).click();
  await expect(rowIn(panel, chatA).getByRole("checkbox")).toBeVisible();
  await expectUnread(rowIn(panel, chatA));
  await expectRead(rowIn(panel, chatB));
  await expect(rowIn(panel, chatA).getByRole("checkbox", { name: /^E2E-SLOW while B is open.*New answer$/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel.getByRole("checkbox")).toHaveCount(0);
  expect(await listedUnread(page, chatA)).toBe(true);
});
