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
const NO_REFERENCES_NOTICE = "This conversation has no references to read yet. You can still ask: answers then come from the model's own knowledge.";
const WITHOUT_REFERENCES = "There were no references to read, so no note or file was read for this answer. It comes from the model's own knowledge.";
const REFERENCES_HINT = "Answers look only in this conversation's references. Click to look in all notes.";
const NOW_REFERENCES = "From the next question, answers look only in this conversation's references.";
const NOW_ALL = "From the next question, answers look in every note you can read.";
const OUT_OF_SCOPE_STEP = "A note or file that isn't in this conversation's references";
const HOME_LIMITED = "The new conversation looks only in its references.";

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
  // Send stays off until the conversation has loaded, and Enter does nothing while it is.
  await expect(questionForm(page).getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  await input.press("Enter");
}

/** Opens the record of what was read for the newest answer. */
async function openRecord(chat: Locator, name: string): Promise<Locator> {
  const button = chat.getByRole("button", { name: /^Looked things up/ }).last();
  await expect(button).toHaveAccessibleName(name);
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await button.click();
  await expect(button).toHaveAttribute("aria-expanded", "true");
  return chat.page().locator(`[id="${await button.getAttribute("aria-controls")}"]`);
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
  await expect(chat).toContainText("More at [the guide](https://example.invalid/guide).");
  await expect(page.getByText("AI can make mistakes. Check important information.", { exact: true })).toBeVisible();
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
  await expect(chat.getByRole("log").last()).toHaveText("Answer complete");
  await expect(chat.getByText(`Searched “${KEYWORD}” — 1 note`, { exact: true })).toHaveCount(0);
  const record = await openRecord(chat, "Looked things up 1 time");
  await expect(record).toHaveText(`Searched “${KEYWORD}” — 1 note`);
  await expect(chat).not.toContainText(REASONING_MARKER);
});

test("Copy puts the answer's text on the clipboard as written, with the bare note path as a Markdown link", async () => {
  const page = desk.page;
  const chat = chatRegion(page);
  await chat.getByRole("button", { name: "Copy", exact: true }).click();
  await expect(page.getByText(PASTE_HINT, { exact: true })).toBeVisible();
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
  const source = chat.getByRole("link", { name: "Target section", exact: true });
  await expect(source).toHaveAttribute("href", new RegExp(`^/notes/${refNote.id}#b-[A-Za-z0-9_-]+$`));
  await expect(chat.getByRole("link", { name: REF_TITLE, exact: true })).toHaveAttribute("href", `/notes/${refNote.id}`);
  const record = await openRecord(chat, "Looked things up 2 times");
  await expect(record.locator("li")).toHaveText(["Read this conversation's references: 1 note.", `Read the outline of ‹${REF_TITLE}›`]);
  const textSize = (el: Element) => [getComputedStyle(el).fontSize, getComputedStyle(el).lineHeight];
  const answerSize = await source.evaluate(textSize);
  const sectionId = (await source.getAttribute("href"))!.split("#b-")[1]!;

  await source.click();
  await waitForNoteTitle(page, REF_TITLE);
  const target = editorLocator(page).locator(`.bn-block-outer[data-id="${sectionId}"]`);
  await expect(target).toContainText("Target section");
  await expect(target).toBeInViewport();
  await expect(editorLocator(page).getByText("Intro", { exact: true })).not.toBeInViewport();
  expect(answerSize).toEqual(await editorLocator(page).getByText("The plan ends here.", { exact: true }).evaluate(textSize));

  await page.goBack();
  await expect(chatInput(page)).toBeVisible();
  expect(new URL(page.url()).pathname).toBe(`/chat/${firstChat}`);
  await expect(chat.getByRole("link", { name: "Target section", exact: true })).toBeVisible();
  await expect(chat.getByText("Read for this answer", { exact: true })).toBeVisible();
  await expect(chat.getByRole("link", { name: REF_TITLE, exact: true })).toBeVisible();
});

test("a reload keeps the record of what was read, and a note that is no longer shared shows no title in it", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  const title = `Lent note ${RUN}`;
  const lent = await apiCreateNote(admin.page, title, "## Lent\n\nFor a while.\n");
  const shares = `/api/notes/${lent.id}/shares`;
  const shared = await admin.page.request.put(shares, { data: { email: alice.email, role: "viewer" } });
  expect(shared.ok(), await shared.text()).toBe(true);

  await ask(page, `E2E-READ ${lent.id}`);
  const chat = chatRegion(page);
  await expect(chat).toContainText(`Read: ${title}`);
  await expect(chat.getByRole("log").last()).toHaveText("Answer complete");
  const references = "Read this conversation's references: 1 note.";
  await expect((await openRecord(chat, "Looked things up 2 times")).locator("li")).toHaveText([references, `Read the outline of ‹${title}›`]);

  await page.reload();
  await expect(chat).toContainText(`Read: ${title}`);
  await expect(chat.getByRole("button", { name: /^Looked things up/ })).toHaveCount(3);
  await expect((await openRecord(chat, "Looked things up 2 times")).locator("li")).toHaveText([references, `Read the outline of ‹${title}›`]);

  const { userId } = (await shared.json()) as { userId: string };
  const removed = await admin.page.request.delete(`${shares}/${userId}`);
  expect(removed.ok(), await removed.text()).toBe(true);
  await page.reload();
  await expect(chat).toContainText("1 more note you can't open now");
  await expect((await openRecord(chat, "Looked things up 2 times")).locator("li")).toHaveText([references, "Read a note you can't open now"]);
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
  const progress = page.getByTestId("run-progress");
  await expect(progress).toContainText("Writing the answer…");

  const notes = await showSidebarTab(page, "My notes", sidebar);
  await notes.getByRole("link", { name: new RegExp(`^${SEARCH_TITLE}`) }).click();
  await waitForNoteTitle(page, SEARCH_TITLE);

  const panel = await showChatTab(sidebar);
  await panel.getByRole("link", { name: /^E2E-SLOW while away/ }).click();
  await expect(chatInput(page)).toBeVisible();
  expect(new URL(page.url()).pathname).toBe(`/chat/${secondChat}`);
  await expect(chat).toContainText(SLOW_LAST_WORD, { timeout: 20_000 });
  await expect(chat.getByRole("button", { name: "Copy", exact: true })).toBeVisible();
  await expect(progress).toHaveText("");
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

test("the References button on the chat page is where a note has it, clear of the text and the question box, and opens the panel and gets the focus back; a phone has it only in the menu", async ({ browser }) => {
  test.setTimeout(180_000);
  const { context, page } = await openAs(browser, alice, { viewport: DESKTOP });
  recordOffSite(context);
  try {
    const bubble = page.getByRole("button", { name: "References (1)", exact: true });
    const toggle = page.getByTestId("corner-toggle");
    const stack = page.getByTestId("corner-stack");
    const references = page.getByRole("complementary", { name: "References", exact: true });
    const closeReferences = references.getByRole("button", { name: "Close references", exact: true });
    const send = page.getByRole("button", { name: "Send", exact: true });
    const chat = chatRegion(page);
    // A box of one line ends below the stack and would stay clear of it at any width.
    const severalLines = Array.from({ length: 6 }, (_, i) => `line ${i + 1}`).join("\n");
    const sizes = [{ width: 1440, height: 900 }, DESKTOP, { width: 800, height: 800 }, { width: 640, height: 800 }];

    // Read until it stops moving: the page can still be laying itself out after a load.
    const settledBox = async (target: Locator) => {
      let last = "";
      let same = 0;
      await expect
        .poll(
          async () => {
            const now = JSON.stringify(await target.boundingBox());
            same = now === last && now !== "null" ? same + 1 : 0;
            last = now;
            return same;
          },
          { intervals: [100], timeout: 10_000 },
        )
        .toBeGreaterThanOrEqual(3);
      return JSON.parse(last) as { x: number; y: number; width: number; height: number };
    };
    const onNote = new Map<number, { x: number; y: number; width: number; height: number }>();
    for (const size of sizes) {
      await page.setViewportSize(size);
      await page.goto(refNote.path);
      await waitForNoteTitle(page, REF_TITLE);
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      onNote.set(size.width, await settledBox(toggle));
    }

    const created = await page.request.post("/api/ai/chat/conversations", { data: { note_id: refNote.id } });
    expect(created.status(), await created.text()).toBe(201);
    const { id } = (await created.json()) as { id: string };
    await page.goto(`/chat/${id}`);
    await expect(chatInput(page)).toBeVisible({ timeout: 15_000 });
    await ask(page, `E2E-SLOW ${"orchard ".repeat(60).trim()}`);
    await expect(chat).toContainText(SLOW_LAST_WORD, { timeout: 20_000 });
    await expect(chat.getByRole("button", { name: "Copy", exact: true })).toHaveCount(1);

    const expectClearOfBox = async (when: string) => {
      const s = await settledBox(stack);
      const form = await chatInput(page).evaluate((el) => {
        const { x, y, width, height } = el.closest("form")!.getBoundingClientRect();
        return { x, y, width, height };
      });
      const button = (await send.boundingBox())!;
      for (const [name, box] of [["question box", form], ["Send", button]] as const) {
        const apart = s.x >= box.x + box.width || box.x >= s.x + s.width || s.y >= box.y + box.height || box.y >= s.y + s.height;
        expect(apart, `the stack overlaps ${name} ${when}: ${JSON.stringify({ stack: s, box })}`).toBe(true);
      }
    };
    const expectRightOfText = async (when: string) => {
      // The list of messages is as wide as the column; the text itself is measured too, in case something runs out of it.
      const textRight = await chat.evaluate((el) => {
        let right = el.querySelector("ol")!.getBoundingClientRect().right;
        const texts = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        const range = document.createRange();
        while (texts.nextNode()) {
          range.selectNodeContents(texts.currentNode);
          for (const line of range.getClientRects()) right = Math.max(right, line.right);
        }
        return right;
      });
      expect((await stack.boundingBox())!.x, `right of the text ${when}`).toBeGreaterThanOrEqual(textRight);
    };

    for (const size of sizes) {
      const closed = `at ${size.width} with the panel closed`;
      const open = `at ${size.width} with the panel open`;
      await page.setViewportSize(size);
      await expect(bubble).toHaveAttribute("aria-pressed", "false");
      await chatInput(page).fill(severalLines);
      const here = await settledBox(toggle);
      const note = onNote.get(size.width)!;
      for (const side of ["x", "y", "width", "height"] as const) expect(here[side], `${side} of the arrow button, as on a note, ${closed}`).toBeCloseTo(note[side], 0);
      await expectClearOfBox(closed);
      await expectRightOfText(closed);

      await bubble.click();
      await expect(references.getByText(REF_TITLE, { exact: true })).toBeVisible();
      await expect(bubble).toHaveAttribute("aria-pressed", "true");
      await expectClearOfBox(open);
      const [stackBox, panelBox] = [await settledBox(stack), await settledBox(references)];
      expect(stackBox.x + stackBox.width, `left of the panel ${open}`).toBeLessThanOrEqual(panelBox.x);
      if (size.width === 800) {
        await send.click();
        await expect(chat.getByText(FINAL_CONTENT, { exact: true })).toBeVisible();
        await expect(chat.getByRole("button", { name: "Copy", exact: true })).toHaveCount(2);
      }

      await closeReferences.click();
      await expect(references).toHaveCount(0);
      await expect(bubble).toBeFocused();
      await bubble.click();
      await expect(references).toBeVisible();
      await bubble.click();
      await expect(references).toHaveCount(0);
    }

    await page.setViewportSize(PHONE);
    await expect(bubble).toHaveCount(0);
    await expect(toggle).toHaveCount(0);
    await chooseFromChatMenu(page, "References (1)");
    await expect(page.getByTestId("references-sheet").getByText(REF_TITLE, { exact: true })).toBeVisible();
  } finally {
    await context.close();
  }
});

test("a conversation limited to its references finds and reads only them, answers without any from the model's own knowledge and says so, and Settings makes that the default", async ({ browser }) => {
  test.setTimeout(180_000);
  const { context, page } = await openAs(browser, alice, { viewport: DESKTOP });
  recordOffSite(context);
  try {
    await page.goto("/");
    const sidebar = sidebarOf(page);
    const limitedChat = await startConversation(page, sidebar);
    const chat = chatRegion(page);
    const allNotes = page.getByRole("button", { name: "Looking in: All notes", exact: true });
    const referencesOnly = page.getByRole("button", { name: "Looking in: References only", exact: true });
    const notice = page.getByText(NO_REFERENCES_NOTICE, { exact: true });
    const withoutReferences = chat.getByText(WITHOUT_REFERENCES, { exact: true });
    const copyButtons = chat.getByRole("button", { name: "Copy", exact: true });

    await expect(allNotes).toBeVisible();
    await expect(notice).toHaveCount(0);
    await allNotes.click();
    await expect(referencesOnly).toBeVisible();
    await expect(allNotes).toHaveCount(0);
    await expect(page.getByText(NOW_REFERENCES, { exact: true })).toBeVisible();
    await expect(notice).toBeVisible();
    await page.mouse.move(0, 0);
    await chatInput(page).focus();
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await referencesOnly.focus();
    await expect(page.getByRole("tooltip")).toHaveText(REFERENCES_HINT);

    await ask(page, FIRST_QUESTION);
    await expect(copyButtons).toHaveCount(1);
    await expect(chat.getByText("No note matched.", { exact: true })).toHaveCount(1);
    await expect(withoutReferences).toHaveCount(1);
    await page.reload();
    await expect(chatInput(page)).toBeVisible({ timeout: 15_000 });
    await expect(chat.getByText("No note matched.", { exact: true })).toHaveCount(1);
    await expect(withoutReferences).toHaveCount(1);

    await expect(notice).toBeVisible();
    await page.getByRole("button", { name: "Pick notes", exact: true }).click();
    const picker = page.getByRole("dialog", { name: "Pick from notes you can read" });
    await picker.getByRole("searchbox", { name: "Search" }).fill(REF_TITLE);
    await picker.getByText(REF_TITLE, { exact: true }).click();
    await picker.getByRole("button", { name: "Add (1)", exact: true }).click();
    await expect(picker).toHaveCount(0);
    await expect(notice).toHaveCount(0);
    await expectReferencesCount(page, 1);

    await ask(page, FIRST_QUESTION);
    await expect(copyButtons).toHaveCount(2);
    await expect(chat.getByText("No note matched.", { exact: true })).toHaveCount(2);
    await expect(await openRecord(chat, "Looked things up 2 times")).toContainText(`Searched “${KEYWORD}” — 0 notes`);
    await expect(withoutReferences).toHaveCount(1);

    await ask(page, `E2E-READ ${searchNote.id}`);
    await expect(copyButtons).toHaveCount(3);
    await expect(chat.getByText("Not read: out_of_scope", { exact: true })).toBeVisible();
    await expect(await openRecord(chat, "Looked things up 2 times")).toContainText(OUT_OF_SCOPE_STEP);
    await expect(chat).not.toContainText(SEARCH_TITLE);

    await ask(page, `E2E-READ ${refNote.id}`);
    await expect(copyButtons).toHaveCount(4);
    await expect(chat.getByText(`Read: ${REF_TITLE}`, { exact: true })).toBeVisible();
    await expect(withoutReferences).toHaveCount(1);

    await page.reload();
    await expect(chatInput(page)).toBeVisible({ timeout: 15_000 });
    await expect(referencesOnly).toBeVisible();
    await referencesOnly.click();
    await expect(allNotes).toBeVisible();
    await expect(page.getByText(NOW_ALL, { exact: true })).toBeVisible();
    await expect(copyButtons).toHaveCount(4);
    await ask(page, FIRST_QUESTION);
    await expect(copyButtons).toHaveCount(5);
    await expect(chat.getByRole("link", { name: "Harvest", exact: true })).toHaveAttribute("href", `/notes/${searchNote.id}#b-${searchSectionId}`);

    await page.getByRole("button", { name: alice.displayName, exact: true }).click();
    await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("navigation", { name: "Settings" }).getByRole("link", { name: "Chat", exact: true }).click();
    await expect(page).toHaveURL(/\/settings\/chat$/);
    const byDefault = settings.getByRole("switch", { name: "New conversations look only in their references", exact: true });
    await expect(byDefault).not.toBeChecked();
    await byDefault.click();
    await expect(byDefault).toBeChecked();
    await expect(byDefault).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);

    const newChat = await startConversation(page, sidebar, limitedChat);
    await expect(referencesOnly).toBeVisible();
    await expect(notice).toBeVisible();

    await page.goto("/");
    await expect(chatInput(page)).toBeFocused({ timeout: 15_000 });
    await expect(page.getByRole("main").getByText(HOME_LIMITED, { exact: true })).toBeVisible();
    await expect(referencesOnly).toBeVisible();
    await ask(page, "E2E home question");
    await page.waitForURL((url) => /^\/chat\/[0-9a-f-]{36}$/.test(url.pathname) && url.pathname !== `/chat/${newChat}`);
    await expect(referencesOnly).toBeVisible();
    await expect(chat.getByText(FINAL_CONTENT, { exact: true })).toBeVisible();
    await expect(withoutReferences).toHaveCount(1);
  } finally {
    const restored = await page.request.patch("/api/ai/chat/preferences", { data: { references_only_by_default: false } });
    // Soft, so it can't hide the failure that ended the test.
    expect.soft(restored.status()).toBe(200);
    await context.close();
  }
});

const questionForm = (page: Page) => page.locator("form").filter({ has: chatInput(page) });
const scopeButton = (page: Page) => questionForm(page).getByRole("button", { name: /^Looking in: / });
const modeButton = (page: Page) => questionForm(page).getByRole("button", { name: /^Writing notes: / });

type WriteMode = "Ask" | "Automatic" | "Custom";

async function chooseMode(page: Page, mode: WriteMode): Promise<void> {
  const now = questionForm(page).getByRole("button", { name: `Writing notes: ${mode}`, exact: true });
  if ((await now.count()) === 1) return;
  await modeButton(page).click();
  // Its name is the mode alone; the hint is its description.
  await page.getByRole("menuitemradio", { name: mode, exact: true }).click();
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(now).toBeEnabled();
}

async function newConversation(page: Page, data: { note_id?: string } = {}): Promise<string> {
  const created = await page.request.post("/api/ai/chat/conversations", { data });
  expect(created.status(), await created.text()).toBe(201);
  return ((await created.json()) as { id: string }).id;
}

async function openInPanel(page: Page, id: string): Promise<void> {
  await page.goto(refNote.path);
  await waitForNoteTitle(page, REF_TITLE);
  await page.getByTestId("chat-bubble").click();
  await page.getByTestId("chat-panel").locator(`li[data-node-kind="conversation"][data-node-id="${id}"]`).getByRole("button").click();
}

interface BoxControl {
  left: number;
  right: number;
  top: number;
  bottom: number;
  tap: { left: number; right: number; top: number; bottom: number };
}

/** The controls in document order: "+", the field, the tools, then Send or Stop. A button's tap area is its `::after`. */
function boxControls(form: Locator): Promise<BoxControl[]> {
  return form.evaluate((el) =>
    [...el.querySelectorAll("button, textarea")].map((control) => {
      const { left, right, top, bottom } = control.getBoundingClientRect();
      const after = getComputedStyle(control, "::after");
      const inset = (side: "left" | "right" | "top" | "bottom") => (after.position === "absolute" ? parseFloat(after[side]) : 0);
      return { left, right, top, bottom, tap: { left: left + inset("left"), right: right - inset("right"), top: top + inset("top"), bottom: bottom - inset("bottom") } };
    }),
  );
}

test("the question box and its buttons stay where they are while the conversation loads, while typing and when Send becomes Stop, on the page, on a phone and beside a note", async ({ browser }) => {
  test.setTimeout(180_000);
  const { context, page } = await openAs(browser, alice, { viewport: DESKTOP });
  recordOffSite(context);
  try {
    for (const where of ["page", "phone", "panel"] as const) {
      await test.step(where, async () => {
        const id = await newConversation(page, { note_id: refNote.id });
        await page.setViewportSize(where === "phone" ? PHONE : DESKTOP);
        let load!: () => void;
        const held = new Promise<void>((resolve) => (load = resolve));
        const content = `**/api/ai/chat/conversations/${id}`;
        await page.route(content, async (route) => {
          if (route.request().method() === "GET") await held;
          await route.fallback();
        });
        if (where === "panel") await openInPanel(page, id);
        else await page.goto(`/chat/${id}`);
        const form = questionForm(page);
        await expect(chatInput(page)).toBeVisible({ timeout: 15_000 });
        await expect(scopeButton(page)).toBeDisabled();
        await expect(modeButton(page)).toBeDisabled();
        const box = (await form.boundingBox())!;
        expect(box.height, "one row in a wide box, two in a narrow one").toBeCloseTo(where === "page" ? 50 : 84, 0);

        // Every frame, so a jump that corrects itself is caught too.
        await form.evaluate(async (el) => {
          const shape = () =>
            JSON.stringify(
              [el, ...el.querySelectorAll("button, textarea")].map((part) => {
                const { x, y, width, height } = part.getBoundingClientRect();
                return [x, y, width, height].map((n) => Math.round(n * 10) / 10);
              }),
            );
          const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
          for (let last = "", same = 0; same < 10; ) {
            await frame();
            const now = shape();
            same = now === last ? same + 1 : 0;
            last = now;
          }
          const seen = new Set<string>();
          (window as unknown as { boxShapes: Set<string> }).boxShapes = seen;
          const sample = () => {
            seen.add(shape());
            requestAnimationFrame(sample);
          };
          sample();
        });
        const shapes = () => page.evaluate(() => [...(window as unknown as { boxShapes: Set<string> }).boxShapes]);

        const send = form.getByRole("button", { name: "Send", exact: true });
        await chatInput(page).pressSequentially("a");
        await chatInput(page).press("Enter");
        await expect(send).toBeDisabled();
        await expect(chatInput(page)).toHaveValue("a");
        expect(await shapes(), "after a character and Enter while loading").toHaveLength(1);
        load();
        await expect(send).toBeEnabled();
        await expect(scopeButton(page)).toBeEnabled();
        await expect(modeButton(page)).toBeEnabled();
        await expect(chatInput(page)).toHaveValue("a");
        await expect(chatRegion(page).getByRole("listitem")).toHaveCount(0);
        expect(await shapes(), "after loading").toHaveLength(1);
        await chatInput(page).pressSequentially("b");
        expect(await shapes(), "after another character").toHaveLength(1);
        await ask(page, "E2E-SLOW how is the orchard?");
        const stop = form.getByRole("button", { name: "Stop", exact: true });
        await expect(stop).toBeVisible();
        await expect(chatRegion(page)).toContainText("s03", { timeout: 20_000 });
        await stop.click();
        await expect(send).toBeVisible();
        expect(await shapes(), "after Send became Stop and came back").toHaveLength(1);
        await page.unroute(content);
      });
    }
  } finally {
    await context.close();
  }
});

/** Where the box's icons and circle are drawn, in CSS px of the page: their strokes don't fill the elements. */
async function drawnBox(page: Page, reader: Page, scale: number) {
  const form = questionForm(page);
  // Off the box, so nothing is hovered, and past the circles' fade.
  await page.mouse.move(0, 0);
  await expect
    .poll(() => form.evaluate((el) => el.getAnimations({ subtree: true }).length))
    .toBe(0);
  const parts = await form.evaluate((el) => {
    const rect = (part: Element) => {
      const { left, top, width, height } = part.getBoundingClientRect();
      return { left, top, width, height };
    };
    const box = rect(el);
    const buttons = [...el.querySelectorAll("button")];
    const field = el.querySelector("textarea")!;
    return {
      box,
      drawn: buttons.map((button, i) => rect(i === buttons.length - 1 ? button : button.querySelector("svg")!)),
      // Chromium paints an element's edge on a whole pixel, wherever the layout has it.
      edges: { left: Math.round(box.left), right: Math.round(box.left + box.width) },
      textStart: field.getBoundingClientRect().left + parseFloat(getComputedStyle(field).paddingLeft),
      sideBySide: Math.abs(field.getBoundingClientRect().bottom - buttons[0]!.getBoundingClientRect().bottom) < 1,
    };
  });
  const clip = { x: Math.floor(parts.box.left), y: Math.floor(parts.box.top), width: Math.ceil(parts.box.width) + 1, height: Math.ceil(parts.box.height) + 1 };
  const png = (await page.screenshot({ clip })).toString("base64");
  const ink = await reader.evaluate(
    async ({ png, drawn, scale, clip }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const drawing = canvas.getContext("2d")!;
      drawing.drawImage(image, 0, 0);
      return drawn.map((part, n) => {
        const [x, y, w, h] = [part.left - clip.x - 1, part.top - clip.y - 1, part.width + 2, part.height + 2].map((n) => Math.round(n * scale)) as [number, number, number, number];
        const { data } = drawing.getImageData(x, y, w, h);
        const ink = { left: w, right: 0, top: h, bottom: 0 };
        for (let j = 0; j < h; j++) {
          for (let i = 0; i < w; i++) {
            // The box's own rounded border runs through the corner around the circle.
            if (n === drawn.length - 1 && Math.abs(i - w / 2) > w / 4 && Math.abs(j - h / 2) > h / 4) continue;
            const at = 4 * (j * w + i);
            if (Math.abs(data[at]! - data[0]!) + Math.abs(data[at + 1]! - data[1]!) + Math.abs(data[at + 2]! - data[2]!) <= 24) continue;
            ink.left = Math.min(ink.left, i);
            ink.right = Math.max(ink.right, i + 1);
            ink.top = Math.min(ink.top, j);
            ink.bottom = Math.max(ink.bottom, j + 1);
          }
        }
        return { left: clip.x + (x + ink.left) / scale, right: clip.x + (x + ink.right) / scale, middle: clip.y + (y + (ink.top + ink.bottom) / 2) / scale };
      });
    },
    { png, drawn: parts.drawn, scale, clip },
  );
  type Ink = (typeof ink)[number];
  const [plus, funnel, mode, send] = ink as [Ink, Ink, Ink, Ink];
  return { ...parts, plus, funnel, mode, send };
}

test("the question box's icons are drawn at even distances and their tap areas touch without overlapping, in one row and in two, with Send and with Stop, in every mode for writing notes", async ({ browser }) => {
  test.setTimeout(180_000);
  const scale = 8;
  const { context, page } = await openAs(browser, alice, { viewport: DESKTOP, deviceScaleFactor: scale });
  recordOffSite(context);
  const reader = await context.newPage();
  await page.bringToFront();
  const near = (actual: number, expected: number, what: string) => expect(Math.abs(actual - expected), `${what}: ${actual}, not ${expected}`).toBeLessThanOrEqual(0.5);

  // The hand is drawn wider than the lightning and the sliders, inside an icon of the same size.
  const modes: Record<WriteMode, { fromFunnel: number; toCircle: number }> = {
    Ask: { fromFunnel: 16.3, toCircle: 16.6 },
    Automatic: { fromFunnel: 16.9, toCircle: 17.3 },
    Custom: { fromFunnel: 16.9, toCircle: 17.3 },
  };

  const check = async (surface: string, writeMode: WriteMode, oneRow: boolean) => {
    const where = `${surface}, ${writeMode}`;
    const drawn = await drawnBox(page, reader, scale);
    const { plus, funnel, mode, send } = drawn;
    expect(drawn.sideBySide, where).toBe(oneRow);
    near(plus.left - drawn.edges.left, 18.3, `${where}: + from the box's left edge`);
    if (oneRow) near(drawn.textStart - plus.right, 15.3, `${where}: + to where the text starts`);
    else near(drawn.textStart - drawn.edges.left, 17, `${where}: where the text starts`);
    near(mode.left - funnel.right, modes[writeMode].fromFunnel, `${where}: funnel to mode`);
    near(send.left - mode.right, modes[writeMode].toCircle, `${where}: mode to the circle`);
    near(send.right - send.left, 36, `${where}: the circle`);
    near(drawn.edges.right - send.right, 7, `${where}: the circle to the box's right edge`);
    for (const icon of [plus, funnel, mode]) near(icon.middle, send.middle, `${where}: an icon's middle`);

    const [add, field, scope, write, last] = (await boxControls(questionForm(page))) as [BoxControl, BoxControl, BoxControl, BoxControl, BoxControl];
    for (const button of [add, scope, write, last]) near(button.tap.bottom - button.tap.top, 44, `${where}: height of a tap area`);
    near(add.right - add.left, 40, `${where}: +`);
    near(scope.right - scope.left, 40, `${where}: funnel`);
    near(last.tap.right - last.tap.left, 42, `${where}: Send's tap area`);
    near(write.right - write.left, 40, `${where}: mode`);
    near(write.tap.left, scope.tap.right, `${where}: the funnel's tap area ends where the mode's begins`);
    near(last.tap.left, write.tap.right, `${where}: the mode's tap area ends where Send's begins`);
    expect(add.tap.right, where).toBeLessThanOrEqual(scope.tap.left);
    if (oneRow) {
      near(field.left, add.tap.right, `${where}: the field begins where the tap area of + ends`);
      near(field.right, scope.tap.left, `${where}: the field ends where the funnel's tap area begins`);
    } else {
      expect(field.bottom, where).toBeLessThanOrEqual(Math.min(add.top, scope.top, write.top, last.top) + 0.5);
    }
  };

  try {
    await page.goto("/");
    await chatInput(page).fill("What is left to do?");
    for (const mode of ["Ask", "Automatic", "Custom"] as const) {
      await chooseMode(page, mode);
      await chatInput(page).focus();
      await check("home page", mode, true);
    }

    const questions = "**/api/ai/chat/questions";
    for (const where of ["page", "phone", "panel"] as const) {
      const id = await newConversation(page, { note_id: refNote.id });
      await page.setViewportSize(where === "phone" ? PHONE : DESKTOP);
      if (where === "panel") {
        await openInPanel(page, id);
        expect((await page.getByTestId("chat-panel").boundingBox())!.width).toBeCloseTo(320, 0);
      } else await page.goto(`/chat/${id}`);
      await expect(scopeButton(page)).toBeEnabled({ timeout: 15_000 });
      for (const mode of ["Ask", "Automatic", "Custom"] as const) {
        await chooseMode(page, mode);
        await chatInput(page).fill("What is left to do?");
        await check(`${where}, Send`, mode, where === "page");
        let answer!: () => void;
        const held = new Promise<void>((resolve) => (answer = resolve));
        await page.route(questions, async (route) => {
          await held;
          await route.abort().catch(() => undefined);
        });
        await chatInput(page).press("Enter");
        // Stop has the focus now, and its ring would be measured as part of the circle.
        await questionForm(page).getByRole("button", { name: "Stop", exact: true }).blur();
        await check(`${where}, Stop`, mode, where === "page");
        answer();
        await expect(questionForm(page).getByRole("button", { name: "Send", exact: true })).toBeVisible();
        await page.unroute(questions);
      }
    }
  } finally {
    await context.close();
  }
});

test("the circle behind +, the funnel and the mode is centred on the icon and shows only under the pointer and with keyboard focus, not while the menu is open", async ({ browser }) => {
  const { context, page } = await openAs(browser, alice, { viewport: DESKTOP });
  recordOffSite(context);
  try {
    await page.goto(`/chat/${await newConversation(page)}`);
    // The open menu hides the rest of the page from assistive technology.
    const plus = page.getByRole("button", { name: "Add references", exact: true, includeHidden: true });
    const funnel = scopeButton(page);
    const mode = page.getByRole("button", { name: /^Writing notes: /, includeHidden: true });
    await expect(funnel).toBeEnabled({ timeout: 15_000 });
    const circle = (button: Locator) =>
      button.evaluate((el) => {
        const before = getComputedStyle(el, "::before");
        const [box, icon] = [el.getBoundingClientRect(), el.querySelector("svg")!.getBoundingClientRect()];
        const size = parseFloat(before.width);
        return {
          size,
          shown: before.backgroundColor !== "rgba(0, 0, 0, 0)",
          offX: box.left + parseFloat(before.left) + size / 2 - (icon.left + icon.width / 2),
          offY: box.top + parseFloat(before.top) + size / 2 - (icon.top + icon.height / 2),
        };
      });
    const centred = (shown: boolean) => ({ size: 28, shown, offX: 0, offY: 0 });
    for (const button of [plus, funnel, mode]) {
      await page.mouse.move(0, 0);
      await chatInput(page).focus();
      await expect.poll(() => circle(button)).toEqual(centred(false));
      await button.hover();
      await expect.poll(() => circle(button)).toEqual(centred(true));
    }
    await page.mouse.move(0, 0);
    await chatInput(page).focus();
    await page.keyboard.press("Tab");
    await expect(funnel).toBeFocused();
    await expect.poll(() => circle(funnel)).toEqual(centred(true));
    await page.keyboard.press("Tab");
    await expect(mode).toBeFocused();
    await expect.poll(() => circle(mode)).toEqual(centred(true));
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(plus).toBeFocused();
    await expect.poll(() => circle(plus)).toEqual(centred(true));

    for (const button of [plus, mode]) {
      await button.click();
      await expect(page.getByRole("menu")).toBeVisible();
      await expect.poll(() => circle(button)).toEqual(centred(false));
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);
    }
  } finally {
    await context.close();
  }
});

/** Chat reads its status again when the window gets the focus back. */
const windowBack = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));

async function setChatProviderEnabled(enabled: boolean): Promise<void> {
  const listed = await admin.page.request.get("/api/admin/ai/providers");
  const { providers } = (await listed.json()) as { providers: Array<{ id: string; name: string }> };
  const provider = providers.find((p) => p.name === PROVIDER)!;
  const saved = await admin.page.request.patch(`/api/admin/ai/providers/${provider.id}`, { data: { enabled } });
  expect(saved.status(), await saved.text()).toBe(200);
}

test("while chat can't answer, someone with conversations keeps the tab and a disabled question box with what was typed; everything comes back when it answers again", async ({ browser }) => {
  test.setTimeout(180_000);
  const { context, page } = await openAs(browser, alice, { viewport: DESKTOP });
  recordOffSite(context);
  try {
    const id = await newConversation(page, { note_id: refNote.id });
    await page.goto(`/chat/${id}`);
    const form = questionForm(page);
    const sidebar = sidebarOf(page);
    const tab = sidebar.getByRole("tab", { name: "Chat", exact: true });
    await chatInput(page).fill("Half a question");
    await expect(form.getByRole("button", { name: "Send", exact: true })).toBeEnabled({ timeout: 15_000 });

    await setChatProviderEnabled(false);
    await windowBack(page);
    await expect(chatInput(page)).toBeDisabled();
    await expect(chatInput(page)).toHaveValue("Half a question");
    await expect(page.getByRole("status").filter({ hasText: /^Chat isn't available right now\. .+/ })).toBeVisible();
    await expect(tab).toHaveAttribute("aria-selected", "true");
    const start = sidebar.getByRole("button", { name: "New conversation (chat isn't available right now)", exact: true });
    await expect(start).toHaveAttribute("aria-disabled", "true");
    await start.focus();
    await expect(page.getByRole("tooltip")).toHaveText(/^Chat isn't available right now\. .+/);
    await page.keyboard.press("Enter");
    expect(new URL(page.url()).pathname).toBe(`/chat/${id}`);

    const other = await context.newPage();
    await other.goto(`/chat/${id}`);
    await expect(chatInput(other)).toBeDisabled({ timeout: 15_000 });
    await expect(chatInput(other)).toHaveAttribute("placeholder", "Chat isn't available right now");
    await other.goto(refNote.path);
    await waitForNoteTitle(other, REF_TITLE);
    await expect(other.getByTestId("references-bubble")).toBeVisible();
    await expect(other.getByTestId("chat-bubble")).toHaveCount(0);
    await other.goto("/");
    await expect(other.getByRole("button", { name: "New personal note", exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(chatInput(other)).toHaveCount(0);
    await other.close();

    await setChatProviderEnabled(true);
    await windowBack(page);
    await expect(chatInput(page)).toBeEnabled();
    await expect(chatInput(page)).toHaveValue("Half a question");
    await expect(form.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
    await expect(sidebar.getByRole("button", { name: "New conversation", exact: true })).toBeEnabled();
  } finally {
    await setChatProviderEnabled(true);
    await context.close();
  }
});

test("while chat can't answer, someone without a conversation finds no way into chat, and deleting the last conversation takes the tab away", async ({ browser }) => {
  test.setTimeout(180_000);
  const bob = await createAccount(browser, "bob");
  const { context, page } = await openAs(browser, bob, { viewport: DESKTOP });
  recordOffSite(context);
  try {
    const note = await apiCreateNote(page, `Bob's list ${RUN}`, "One line.\n");
    const theirs = await newConversation(desk.page);
    await setChatProviderEnabled(false);
    await page.evaluate(() => localStorage.setItem("sidebar.tab", "chat"));
    await page.goto("/");
    const sidebar = sidebarOf(page);
    const tab = sidebar.getByRole("tab", { name: "Chat", exact: true });
    await expect(sidebar.getByRole("tab", { name: "My notes", exact: true })).toHaveAttribute("aria-selected", "true", { timeout: 15_000 });
    await expect(tab).toHaveCount(0);
    await expect(chatInput(page)).toHaveCount(0);

    await page.goto(note.path);
    await waitForNoteTitle(page, `Bob's list ${RUN}`);
    await expect(page.getByTestId("references-bubble")).toBeVisible();
    await expect(page.getByTestId("chat-bubble")).toHaveCount(0);

    await page.goto(`/chat/${theirs}`);
    await expect(page.getByRole("main").getByText("Conversation not found.", { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(chatInput(page)).toHaveCount(0);
    await expect(tab).toHaveCount(0);

    await page.goto("/settings/chat");
    const settings = page.getByRole("dialog", { name: "Settings" });
    await expect(settings.getByText("Chat isn't available right now.", { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(settings.getByRole("navigation", { name: "Settings" }).getByRole("link", { name: "Chat", exact: true })).toHaveCount(0);

    const own = await newConversation(page);
    await page.goto(`/chat/${own}`);
    await expect(chatInput(page)).toBeDisabled({ timeout: 15_000 });
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await chooseFromChatMenu(page, "Delete conversation");
    await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click();
    await page.waitForURL((url) => url.pathname === "/");
    await expect(tab).toHaveCount(0);
    await expect(sidebar.getByRole("tab", { name: "My notes", exact: true })).toHaveAttribute("aria-selected", "true");
  } finally {
    await setChatProviderEnabled(true);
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
