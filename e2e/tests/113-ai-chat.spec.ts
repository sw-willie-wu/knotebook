import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { E2E_ORIGIN } from "../ports.js";
import { ADMIN, adminNav, chooseSelectOption, editorLocator, loginAs, openSiteAdmin, showSidebarTab } from "./helpers.js";
import { RUN, apiCreateGroup, apiCreateNote, createAccount, openAs, waitForNoteTitle, type Account } from "./knowledge-helpers.js";

/**
 * The chat model is `/chat` of e2e/stubs/ai-stub.mjs, which acts on keywords in the question. Chat is a site-wide switch and
 * specs after this one count six sidebar tabs, so `afterAll` puts the switch back and disables both providers made here; the
 * models are never the default, so the quick actions of later specs don't resolve to them either.
 */

test.describe.configure({ mode: "serial" });
test.use({ actionTimeout: 15_000 });

const DESKTOP = { width: 1280, height: 800 };
const TABLET = { width: 1024, height: 768 };
const PHONE = { width: 390, height: 844 };
const PROVIDER = `E2E chat provider ${RUN}`;
const MODEL = `E2E chat model ${RUN}`;
const NOTOOLS_PROVIDER = `E2E no-tools provider ${RUN}`;
const NOTOOLS_MODEL = `E2E no-tools model ${RUN}`;
// FINAL_CONTENT and the last word of SLOW_CONTENT in e2e/stubs/ai-stub.mjs; the marker is in every reasoning_content it sends.
const FINAL_CONTENT = "E2E rewritten text";
const SLOW_LAST_WORD = "s20";
const REASONING_MARKER = "internal reasoning";
const KEYWORD = `harvest${RUN}`;
const SEARCH_TITLE = `Harvest log ${RUN}`;
const REF_TITLE = `Orchard plan ${RUN}`;
const FIRST_QUESTION = `E2E-SEARCH ${KEYWORD}`;
const EMPTY_LIST = "No conversations yet. Use New chat above, or Chat beside a note, to start one.";
const PASTE_HINT = "When you paste into a note, the Markdown is converted by the editor's paste rules, so images and links in it become real images and links.";

let alice: Account;
let admin: { context: BrowserContext; page: Page };
let desk: { context: BrowserContext; page: Page };
let searchNote: { id: string; path: string };
let searchSectionId: string;
let refNote: { id: string; path: string };
let firstChat: string;
let secondChat: string;
const offSite: string[] = [];

function recordOffSite(context: BrowserContext): void {
  context.on("request", (request) => {
    const url = new URL(request.url());
    if ((url.protocol === "http:" || url.protocol === "https:") && url.origin !== E2E_ORIGIN) offSite.push(request.url());
  });
}

function sidebarOf(page: Page): Locator {
  return page.getByRole("complementary").filter({ has: page.getByRole("tablist", { name: "Sidebar sections" }) });
}

async function showChatTab(sidebar: Locator): Promise<Locator> {
  const tab = sidebar.getByRole("tablist", { name: "Sidebar sections" }).getByRole("tab", { name: "Chat", exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  return sidebar.getByRole("tabpanel");
}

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
const conversationRows = (panel: Locator) => panel.locator('li[data-node-kind="conversation"]');

async function startConversation(page: Page, sidebar: Locator, previous?: string): Promise<string> {
  const panel = await showChatTab(sidebar);
  await panel.getByRole("button", { name: "New chat", exact: true }).click();
  await page.waitForURL((url) => /^\/chat\/[0-9a-f-]{36}$/.test(url.pathname) && url.pathname !== `/chat/${previous}`);
  await expect(chatInput(page)).toBeVisible();
  return new URL(page.url()).pathname.split("/")[2]!;
}

async function ask(page: Page, question: string): Promise<void> {
  const input = chatInput(page);
  await input.fill(question);
  await input.press("Enter");
}

async function searchHit(page: Page, q: string, noteId: string): Promise<{ sectionId: string; heading: string } | null> {
  let found: { sectionId: string; heading: string } | null = null;
  await expect
    .poll(
      async () => {
        const res = await page.request.get(`/api/search?q=${encodeURIComponent(q)}`);
        if (res.status() !== 200) return false;
        const { hits } = (await res.json()) as { hits: Array<{ note: { id: string }; matches: Array<{ sectionId: string; heading: string }> }> };
        const hit = hits.find((h) => h.note.id === noteId);
        found = hit?.matches[0] ?? null;
        return hit !== undefined;
      },
      { intervals: [500, 1000], timeout: 20_000 },
    )
    .toBe(true);
  return found;
}

async function openAiAgents(page: Page): Promise<void> {
  await openSiteAdmin(page);
  await adminNav(page, "AI agents");
}

function modelRow(page: Page, provider: string, model: string): Locator {
  return page.getByRole("table", { name: `Models – ${provider}`, exact: true }).getByRole("row", { name: model, exact: true });
}

async function checkChatSupport(page: Page, provider: string, model: string): Promise<void> {
  await page.getByRole("table", { name: `Models – ${provider}`, exact: true }).getByRole("button", { name: `Check chat support: ${model}`, exact: true }).click();
}

function filler(prefix: string, n: number): string {
  return Array.from({ length: n }, (_, i) => `${prefix} filler ${i + 1}`).join("\n\n");
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  alice = await createAccount(browser, "alice");

  const adminContext = await browser.newContext({ viewport: DESKTOP });
  recordOffSite(adminContext);
  const adminPage = await adminContext.newPage();
  admin = { context: adminContext, page: adminPage };
  await loginAs(adminPage, ADMIN.email, ADMIN.password);

  desk = await openAs(browser, alice, { viewport: DESKTOP });
  recordOffSite(desk.context);
  await desk.context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: E2E_ORIGIN });

  searchNote = await apiCreateNote(desk.page, SEARCH_TITLE, `## Harvest\n\nThe ${KEYWORD} is kept here.\n`);
  const groupId = await apiCreateGroup(desk.page, `E2E chat group ${RUN}`);
  refNote = await apiCreateNote(desk.page, REF_TITLE, `## Intro\n\n${filler("orchard", 60)}\n\n## Target section\n\nThe plan ends here.\n`, { groupId });
  const hit = await searchHit(desk.page, KEYWORD, searchNote.id);
  expect(hit?.heading).toBe("Harvest");
  searchSectionId = hit!.sectionId;
  await searchHit(desk.page, REF_TITLE, refNote.id);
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
    const listed = await page.request.get("/api/admin/ai/providers");
    expect(listed.status()).toBe(200);
    const { providers } = (await listed.json()) as { providers: Array<{ id: string; name: string }> };
    for (const provider of providers.filter((p) => p.name === PROVIDER || p.name === NOTOOLS_PROVIDER)) {
      const disabled = await page.request.patch(`/api/admin/ai/providers/${provider.id}`, { data: { enabled: false } });
      expect(disabled.status(), await disabled.text()).toBe(200);
    }
  } finally {
    await context.close();
  }
});

test("an admin adds a model with tool calling, the chat check says supported, and chat is turned on", async () => {
  test.setTimeout(120_000);
  const page = admin.page;
  await openAiAgents(page);

  await page.getByRole("button", { name: "Add provider", exact: true }).click();
  const providerDialog = page.getByRole("dialog", { name: "Add provider" });
  await providerDialog.locator("#ai-provider-name").fill(PROVIDER);
  await chooseSelectOption(page, providerDialog.locator("#ai-provider-type"), "OpenAI-compatible");
  await providerDialog.locator("#ai-provider-base-url").fill("http://ai-stub:9500/chat");
  await providerDialog.getByRole("button", { name: "Create", exact: true }).click();
  await expect(providerDialog).not.toBeVisible();

  await page.getByRole("row", { name: `${PROVIDER} details`, exact: true }).getByRole("button", { name: "Add model", exact: true }).click();
  const modelDialog = page.getByRole("dialog", { name: "Add model" });
  await modelDialog.getByLabel("Model ID", { exact: true }).fill("e2e-chat-model");
  await modelDialog.getByLabel("Display name", { exact: true }).fill(MODEL);
  await expect(modelDialog.getByLabel("Default model", { exact: true })).not.toBeChecked();
  await modelDialog.getByRole("button", { name: "Create", exact: true }).click();
  await expect(modelDialog).not.toBeVisible();

  const row = modelRow(page, PROVIDER, MODEL);
  await expect(row).toContainText("Chat: not checked");
  await checkChatSupport(page, PROVIDER, MODEL);
  await expect(row).toContainText("Chat: supported", { timeout: 30_000 });

  const chatSwitch = page.getByRole("switch", { name: "Turn on AI chat", exact: true });
  await expect(chatSwitch).not.toBeChecked();
  await chatSwitch.click();
  await expect(chatSwitch).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/$/);

  const status = await desk.page.request.get("/api/ai/chat/status");
  expect(status.status()).toBe(200);
  expect(await status.json()).toMatchObject({ enabled: true, available: true });
});

test("New chat in the Chat tab opens a conversation; a question shows its search step and an answer whose only links are the note's", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  await page.goto("/");
  const sidebar = sidebarOf(page);
  const panel = await showChatTab(sidebar);
  await expect(panel.getByText(EMPTY_LIST, { exact: true })).toBeVisible();

  firstChat = await startConversation(page, sidebar);
  await expect(chatInput(page)).toBeFocused();
  await expect(conversationRows(panel)).toHaveCount(1);
  await expect(panel.getByRole("link", { name: /^New chat/ })).toHaveAttribute("aria-current", "page");

  await ask(page, FIRST_QUESTION);
  const chat = chatRegion(page);
  await expect(chat.getByRole("log").last()).toContainText(`Searched “${KEYWORD}” — 1 note`);
  await expect(chat).toContainText("More at [the guide](https://example.invalid/guide).");
  await expect(chat.getByText("AI-generated; may contain mistakes", { exact: true })).toBeVisible();
  const links = chat.locator("a");
  await expect(links).toHaveCount(2);
  await expect(chat.getByRole("link", { name: "Harvest", exact: true })).toHaveAttribute("href", `/notes/${searchNote.id}#b-${searchSectionId}`);
  await expect(chat.getByRole("link", { name: `/notes/${searchNote.id}`, exact: true })).toHaveAttribute("href", `/notes/${searchNote.id}`);
  await expect(chat).toContainText("![x](https://images.invalid/x.png)");
  await expect(chat.locator("img")).toHaveCount(0);
  await expect(chat.getByRole("region", { name: "Table", exact: true }).locator("table")).toHaveCount(1);
  await expect(chat.locator("table strong")).toHaveText("1");
  await expect(chat.locator("table code")).toHaveText("2");
  const outerList = chat.locator("ul", { hasText: "first" });
  const nestedList = outerList.locator("ul");
  await expect(nestedList).toHaveCount(1);
  expect(await outerList.evaluate((el) => parseFloat(getComputedStyle(el).paddingInlineStart))).toBeGreaterThan(0);
  expect(await outerList.evaluate((el) => getComputedStyle(el).listStyleType)).toBe("disc");
  const [outerBox, nestedBox] = [await outerList.boundingBox(), await nestedList.boundingBox()];
  expect(nestedBox!.x).toBeGreaterThan(outerBox!.x);
  await expect(chat).not.toContainText("**");
  await expect(chat).not.toContainText(REASONING_MARKER);
});

test("Copy puts the answer's text on the clipboard as written, with the bare note path as a Markdown link", async () => {
  const page = desk.page;
  const chat = chatRegion(page);
  await chat.getByRole("button", { name: "Copy", exact: true }).click();
  await expect(chat.getByText(PASTE_HINT, { exact: true })).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  const path = `/notes/${searchNote.id}`;
  expect(copied).toBe(
    `Found in [Harvest](${path}#b-${searchSectionId}). The whole note: [${path}](${path})\n![x](https://images.invalid/x.png)\nMore at [the guide](https://example.invalid/guide).\n\n| a | b |\n|---|---|\n| **1** | \`2\` |\n\n- first\n  - nested\n- second`,
  );
});

test("a note from a group added to the conversation's references is read next; its source opens the note at that section and Back shows the saved answer", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  await chooseFromChatMenu(page, "References (0)");
  const references = page.getByRole("complementary", { name: "References", exact: true });
  await expect(references).toBeVisible();
  await references.getByRole("button", { name: "Pick from notes you can read", exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Pick from notes you can read" });
  await picker.getByRole("searchbox", { name: "Search" }).fill(REF_TITLE);
  await picker.getByText(REF_TITLE, { exact: true }).click();
  await picker.getByRole("button", { name: "Add (1)", exact: true }).click();
  await expect(picker).toHaveCount(0);
  await expect(references.getByText(REF_TITLE, { exact: true })).toBeVisible();
  await expectReferencesCount(page, 1);

  await ask(page, "E2E-REFS");
  const chat = chatRegion(page);
  const steps = chat.getByRole("log").last();
  await expect(steps).toContainText("Read this conversation's references: 1 note.");
  await expect(steps).toContainText(`Read the outline of ‹${REF_TITLE}›`);
  const source = chat.getByRole("link", { name: "Target section", exact: true });
  await expect(source).toHaveAttribute("href", new RegExp(`^/notes/${refNote.id}#b-[A-Za-z0-9_-]+$`));
  await expect(chat.getByRole("link", { name: REF_TITLE, exact: true })).toHaveAttribute("href", `/notes/${refNote.id}`);
  const sectionId = (await source.getAttribute("href"))!.split("#b-")[1]!;

  await source.click();
  await waitForNoteTitle(page, REF_TITLE);
  const target = editorLocator(page).locator(`.bn-block-outer[data-id="${sectionId}"]`);
  await expect(target).toContainText("Target section");
  await expect(target).toBeInViewport();
  await expect(editorLocator(page).getByText("Intro", { exact: true })).not.toBeInViewport();

  await page.goBack();
  await expect(chatInput(page)).toBeVisible();
  expect(new URL(page.url()).pathname).toBe(`/chat/${firstChat}`);
  await expect(chat.getByRole("link", { name: "Target section", exact: true })).toBeVisible();
  await expect(chat.getByText("Read for this answer", { exact: true })).toBeVisible();
  await expect(chat.getByRole("link", { name: REF_TITLE, exact: true })).toBeVisible();
});

test("between 640 and 1279 wide the floating references panel starts below the conversation's top bar", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await openAs(browser, alice, { viewport: TABLET });
  recordOffSite(context);
  try {
    await page.goto(`/chat/${firstChat}`);
    await expect(chatInput(page)).toBeVisible({ timeout: 15_000 });
    await chooseFromChatMenu(page, "References (1)");
    const references = page.getByRole("complementary", { name: "References", exact: true });
    await expect(references.getByText(REF_TITLE, { exact: true })).toBeVisible();
    const topBar = page.locator("header").filter({ has: page.getByRole("textbox", { name: "Conversation title", exact: true }) });
    await expect(topBar.getByRole("textbox", { name: "Conversation title", exact: true })).toHaveValue(FIRST_QUESTION);
    // The panel's top border lies on the top bar's bottom border, so the bar ends, for this check, inside that border.
    const bar = await topBar.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { bottom: r.bottom, border: parseFloat(getComputedStyle(el).borderBottomWidth) };
    });
    const panelTop = (await references.boundingBox())!.y;
    expect(panelTop, JSON.stringify(bar)).toBeGreaterThanOrEqual(bar.bottom - bar.border - 0.5);
    const more = (await topBar.getByRole("button", { name: "More", exact: true }).boundingBox())!;
    expect(more.y + more.height).toBeLessThanOrEqual(panelTop + 0.5);
  } finally {
    await context.close();
  }
});

test("an answer keeps streaming while another note is open, and is complete, not stopped, when its conversation is opened again", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  const sidebar = sidebarOf(page);
  secondChat = await startConversation(page, sidebar, firstChat);
  await ask(page, "E2E-SLOW while away");
  const chat = chatRegion(page);
  await expect(chat).toContainText("s01");

  const notes = await showSidebarTab(page, "My notes", sidebar);
  await notes.getByRole("link", { name: new RegExp(`^${SEARCH_TITLE}`) }).click();
  await waitForNoteTitle(page, SEARCH_TITLE);

  const panel = await showChatTab(sidebar);
  await panel.getByRole("link", { name: /^E2E-SLOW while away/ }).click();
  await expect(chatInput(page)).toBeVisible();
  expect(new URL(page.url()).pathname).toBe(`/chat/${secondChat}`);
  await expect(chat).toContainText(SLOW_LAST_WORD, { timeout: 20_000 });
  await expect(chat.getByRole("button", { name: "Copy", exact: true })).toBeVisible();
  await expect(chat.getByText("Stopped", { exact: true })).toHaveCount(0);
});

test("Stop ends an answer as stopped and a reload shows the same saved answer stopped; an upper-case address opens it with the Chat tab selected", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  const chat = chatRegion(page);
  const slowAnswers = chat.getByText(/^s01\b/);
  await expect(slowAnswers).toHaveCount(1);
  await ask(page, "E2E-SLOW then stop");
  await expect(slowAnswers).toHaveCount(2);
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(chat.getByText("Stopped", { exact: true }).first()).toBeVisible();
  await expect
    .poll(
      async () => {
        const res = await page.request.get(`/api/ai/chat/conversations/${secondChat}`);
        const { messages } = (await res.json()) as { messages: Array<{ role: string; status: string }> };
        return messages.filter((m) => m.role === "assistant").map((m) => m.status);
      },
      { timeout: 10_000 },
    )
    .toEqual(["complete", "stopped"]);

  await page.reload();
  await expect(chatInput(page)).toBeVisible();
  await expect(slowAnswers).toHaveCount(2);
  await expect(chat.getByText("Stopped", { exact: true })).toHaveCount(1);

  const sidebar = sidebarOf(page);
  await showSidebarTab(page, "My notes", sidebar);
  await page.goto(`/chat/${secondChat.toUpperCase()}`);
  await page.waitForURL((url) => url.pathname === `/chat/${secondChat}`);
  await expect(chatInput(page)).toBeVisible();
  await expect(sidebar.getByRole("tablist", { name: "Sidebar sections" }).getByRole("tab", { name: "Chat", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(sidebar.getByRole("tabpanel").getByRole("link", { name: /^E2E-SLOW while away/ })).toHaveAttribute("aria-current", "page");
});

test("the Chat tab lists conversations newest first; deleting one removes it, and deleting the open one goes home", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  const panel = await showChatTab(sidebarOf(page));
  const rows = conversationRows(panel);
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toHaveAttribute("data-node-id", secondChat);
  await expect(rows.nth(1)).toHaveAttribute("data-node-id", firstChat);

  await rows.nth(1).hover();
  await panel.getByRole("button", { name: `Delete ‹${FIRST_QUESTION}›`, exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "Delete this conversation?" });
  await confirm.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toHaveAttribute("data-node-id", secondChat);
  expect(new URL(page.url()).pathname).toBe(`/chat/${secondChat}`);

  await chooseFromChatMenu(page, "Delete conversation");
  await confirm.getByRole("button", { name: "Delete", exact: true }).click();
  await page.waitForURL((url) => url.pathname === "/");
  await expect(panel.getByText(EMPTY_LIST, { exact: true })).toBeVisible();
  const left = await page.request.get("/api/ai/chat/conversations");
  expect(((await left.json()) as { conversations: unknown[] }).conversations).toEqual([]);
});

test("with chat on, the seven sidebar tabs fit with the sidebar at its narrowest", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await openAs(browser, alice, { viewport: DESKTOP });
  recordOffSite(context);
  try {
    const sidebar = page.getByRole("complementary");
    const tablist = sidebar.getByRole("tablist", { name: "Sidebar sections" });
    await expect(tablist.getByRole("tab", { name: "Chat", exact: true })).toBeVisible({ timeout: 15_000 });
    const handle = page.getByRole("separator", { name: "Resize sidebar" });
    const box = (await handle.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 100, y, { steps: 5 });
    await page.mouse.move(x - 300, y, { steps: 5 });
    await page.mouse.up();
    await expect.poll(async () => (await sidebar.boundingBox())!.width, { timeout: 5_000 }).toBeLessThanOrEqual(201);

    const tabs = tablist.getByRole("tab");
    await expect(tabs).toHaveCount(7);
    const listBox = (await tablist.boundingBox())!;
    for (let i = 0; i < 7; i += 1) {
      const tabBox = (await tabs.nth(i).boundingBox())!;
      const name = await tabs.nth(i).getAttribute("aria-label") ?? await tabs.nth(i).innerText();
      expect(tabBox.x, `tab ${i} (${name}) left`).toBeGreaterThanOrEqual(listBox.x - 0.5);
      expect(tabBox.x + tabBox.width, `tab ${i} (${name}) right`).toBeLessThanOrEqual(listBox.x + listBox.width + 0.5);
      expect(tabBox.width, `tab ${i} (${name}) width`).toBeGreaterThanOrEqual(24);
    }
  } finally {
    await context.close();
  }
});

test("on a phone the conversation page replaces the list: Enter adds a line, Send asks, the input stays on screen, and Back returns to the list", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await openAs(browser, alice, { viewport: PHONE, hasTouch: true, isMobile: true });
  recordOffSite(context);
  try {
    const list = page.getByRole("complementary");
    await expect(list).toBeVisible({ timeout: 15_000 });
    const tablist = list.getByRole("tablist", { name: "Sidebar sections" });
    await expect(tablist.getByRole("tab")).toHaveCount(7);
    const overflow = await tablist.evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
    expect(overflow.scrollWidth, JSON.stringify(overflow)).toBeLessThanOrEqual(overflow.clientWidth);

    const panel = await showChatTab(list);
    await panel.getByRole("button", { name: "New chat", exact: true }).click();
    await page.waitForURL((url) => /^\/chat\/[0-9a-f-]{36}$/.test(url.pathname));
    const input = chatInput(page);
    await expect(input).toBeVisible();
    await expect(list).toBeHidden();

    await input.fill("E2E phone question");
    await input.press("Enter");
    await expect(input).toHaveValue("E2E phone question\n");
    await input.pressSequentially("second line");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const chat = chatRegion(page);
    await expect(chat).toContainText(FINAL_CONTENT);
    await expect(chat.getByRole("button", { name: "Copy", exact: true })).toBeVisible();

    const inputBox = (await input.boundingBox())!;
    expect(inputBox.y).toBeGreaterThanOrEqual(0);
    expect(inputBox.y + inputBox.height).toBeLessThanOrEqual(PHONE.height);
    const scroll = await page.evaluate(() => ({ scrollHeight: document.scrollingElement!.scrollHeight, innerHeight: window.innerHeight }));
    expect(scroll.scrollHeight, JSON.stringify(scroll)).toBeLessThanOrEqual(scroll.innerHeight);

    await page.getByRole("button", { name: "Back to notes", exact: true }).click();
    await expect(list).toBeVisible();
    await panel.getByRole("link", { name: /^E2E phone question second line/ }).click();
    await expect(input).toBeVisible();
    await expect(list).toBeHidden();
    await expect(chat).toContainText(FINAL_CONTENT);
    await page.getByRole("button", { name: "Back to notes", exact: true }).click();
    await expect(list).toBeVisible();
  } finally {
    await context.close();
  }
});

test("a model whose server refuses tool definitions fails the chat check", async () => {
  test.setTimeout(120_000);
  const page = admin.page;
  const provider = await page.request.post("/api/admin/ai/providers", { data: { name: NOTOOLS_PROVIDER, type: "openai_compatible", baseUrl: "http://ai-stub:9500/notools" } });
  expect(provider.ok(), await provider.text()).toBe(true);
  const { id: providerId } = (await provider.json()) as { id: string };
  const model = await page.request.post("/api/admin/ai/models", { data: { providerId, modelId: "e2e-notools-model", displayName: NOTOOLS_MODEL, isDefault: false, enabled: false } });
  expect(model.ok(), await model.text()).toBe(true);

  await openAiAgents(page);
  const row = modelRow(page, NOTOOLS_PROVIDER, NOTOOLS_MODEL);
  await expect(row).toContainText("Chat: not checked");
  await checkChatSupport(page, NOTOOLS_PROVIDER, NOTOOLS_MODEL);
  await expect(row).toContainText("Chat: not supported", { timeout: 30_000 });
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/$/);
});

test("no request in these tests left the site", () => {
  expect(offSite).toEqual([]);
});
