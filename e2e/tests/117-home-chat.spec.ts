import { readFileSync } from "node:fs";
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { ADMIN, loginAs, reEscape, setUploadMaxMib, showSidebarTab } from "./helpers.js";
import { PASSWORD, RUN, apiCreateNote, createAccount, openAs, waitForNoteTitle, type Account } from "./knowledge-helpers.js";

/**
 * Starting conversations and adding references from the chat entry points (#731): the sidebar's New conversation button, the
 * phone's floating one, the + menu in the question box, the home page's question box and the phone's ask bar. The model is the
 * `/chat` stub of e2e/stubs/ai-stub.mjs. Chat is a site-wide switch and later specs count six sidebar tabs, so `afterAll` puts
 * the switch back and disables the provider made here; the tests that turn chat off turn it back on before they end.
 */

test.describe.configure({ mode: "serial" });
test.use({ actionTimeout: 15_000 });

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };
const PROVIDER = `E2E home chat provider ${RUN}`;
const NOTE_TITLES = {
  open: `Orchard log ${RUN}`,
  second: `Harbour tide table ${RUN}`,
  third: `Kiln schedule ${RUN}`,
  fourth: `Lantern repairs ${RUN}`,
};
const SHARED_TITLE = `Quarry survey ${RUN}`;
const ADDED = "Added to this conversation's references.";
const ADD_REFERENCES = "Add references";
const PICK_NOTES_DIALOG = "Pick from notes you can read";
const MENU_ITEMS = ["Upload a file", "Pick from your space library", "Add a link", "Pick notes"];
const NEW_CONVERSATION = "New conversation";
const NEW_PERSONAL_NOTE = "New personal note";
const ASK = "Ask a question…";
const UPLOAD_THEN_START = "A new conversation opens when the upload finishes. What you typed stays.";
const NO_NOTES = "No notes yet.";
const NEW_NOTE_TITLE = "Untitled";
// The `/chat` stub's answer to a question without a keyword (e2e/stubs/ai-stub.mjs).
const FINAL_CONTENT = "E2E rewritten text";
const CHAT_CHUNK = /\/assets\/ChatLazy-[^/]*\.js$/;
const PHONE_DEVICE = { viewport: PHONE, hasTouch: true, isMobile: true };
// Read from the strings file, not quoted: the home page's heading and description may still be reworded.
const HOME_STRINGS = JSON.parse(readFileSync(new URL("../../apps/web/src/i18n/en.json", import.meta.url), "utf8")) as {
  home: { ask: { title: string; description: string } };
};

let alice: Account;
let admin: { context: BrowserContext; page: Page };
let desk: { context: BrowserContext; page: Page };
let notes: Record<keyof typeof NOTE_TITLES, { id: string; path: string }>;
let chatWasOn: boolean;
let conversationId: string;
let sharedNote: { id: string; path: string };

const chatInput = (page: Page) => page.getByRole("textbox", { name: "Ask a question…", exact: true });
const chatPanel = (page: Page) => page.getByTestId("chat-panel");
const plusButton = (scope: Page | Locator) => scope.getByRole("button", { name: ADD_REFERENCES, exact: true });
const addedToast = (page: Page) => page.getByText(ADDED, { exact: true });
const referencesPanel = (page: Page) => page.getByRole("complementary", { name: "References", exact: true });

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

async function showChatTab(sidebar: Locator): Promise<Locator> {
  const tab = sidebar.getByRole("tablist", { name: "Sidebar sections" }).getByRole("tab", { name: "Chat", exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  return sidebar.getByRole("tabpanel");
}

const sidebarOf = (page: Page) => page.getByRole("complementary").filter({ has: page.getByRole("tablist", { name: "Sidebar sections" }) });

async function conversationIds(page: Page): Promise<string[]> {
  const res = await page.request.get("/api/ai/chat/conversations");
  expect(res.status(), await res.text()).toBe(200);
  return ((await res.json()) as { conversations: Array<{ id: string }> }).conversations.map((c) => c.id);
}

async function referenceCount(page: Page, id: string): Promise<number> {
  const res = await page.request.get(`/api/ai/chat/conversations/${id}/references`);
  expect(res.status(), await res.text()).toBe(200);
  return ((await res.json()) as { references: unknown[] }).references.length;
}

/** + menu → Pick notes → pick one note by title → Add (1). */
async function pickNote(page: Page, scope: Page | Locator, title: string): Promise<void> {
  await plusButton(scope).click();
  await page.getByRole("menuitem", { name: "Pick notes", exact: true }).click();
  const picker = page.getByRole("dialog", { name: PICK_NOTES_DIALOG });
  await picker.getByRole("searchbox", { name: "Search" }).fill(title);
  await picker.getByText(title, { exact: true }).click();
  await picker.getByRole("button", { name: "Add (1)", exact: true }).click();
  await expect(picker).toHaveCount(0);
}

function textFile(name: string): { name: string; mimeType: string; buffer: Buffer } {
  return { name, mimeType: "text/plain", buffer: Buffer.from(`Notes about ${name}, kept for a test.\n`, "utf8") };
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
    data: { providerId, modelId: "e2e-home-chat-model", displayName: `E2E home chat model ${RUN}`, isDefault: false, enabled: true },
  });
  expect(model.ok(), await model.text()).toBe(true);
  const { id: modelId } = (await model.json()) as { id: string };
  const check = await adminPage.request.post(`/api/admin/ai/models/${modelId}/tool-check`, { timeout: 30_000 });
  expect(check.status(), await check.text()).toBe(200);
  expect(((await check.json()) as { result: string }).result).toBe("supported");
  const on = await adminPage.request.patch("/api/admin/ai/chat/settings", { data: { enabled: true } });
  expect(on.status(), await on.text()).toBe(200);

  desk = await openAs(browser, alice, { viewport: DESKTOP });
  const created = {} as typeof notes;
  for (const key of Object.keys(NOTE_TITLES) as Array<keyof typeof NOTE_TITLES>) {
    created[key] = await apiCreateNote(desk.page, NOTE_TITLES[key], `${NOTE_TITLES[key]} is written down here.\n`);
  }
  notes = created;
  const bob = await createAccount(browser, "bob");
  const owner = await openAs(browser, bob, { viewport: DESKTOP });
  try {
    sharedNote = await apiCreateNote(owner.page, SHARED_TITLE, `${SHARED_TITLE} is written down here.\n`);
    const shared = await owner.page.request.put(`/api/notes/${sharedNote.id}/shares`, { data: { email: alice.email, role: "viewer" } });
    expect(shared.ok(), await shared.text()).toBe(true);
  } finally {
    await owner.context.close();
  }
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

test("New conversation at the foot of the Chat tab opens an empty conversation with the question box focused", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  await page.goto("/");
  const sidebar = sidebarOf(page);
  await showChatTab(sidebar);
  const before = await conversationIds(page);

  await sidebar.getByRole("button", { name: NEW_CONVERSATION, exact: true }).click();
  await page.waitForURL((url) => /^\/chat\/[0-9a-f-]{36}$/.test(url.pathname));
  conversationId = new URL(page.url()).pathname.split("/")[2]!;
  await expect(chatInput(page)).toBeFocused();
  await expect(chatInput(page)).toHaveValue("");
  await expect(page.getByRole("region", { name: "Chat", exact: true }).getByText(/^Ask about any note you can read/)).toBeVisible();
  const after = await conversationIds(page);
  expect(after).toContain(conversationId);
  expect(after).toHaveLength(before.length + 1);
  await expectReferencesCount(page, 0);
});

test("a double click on New conversation creates one conversation", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  const sidebar = sidebarOf(page);
  const before = await conversationIds(page);

  let posts = 0;
  const onRequest = (r: import("@playwright/test").Request) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === "/api/ai/chat/conversations") posts += 1;
  };
  page.on("request", onRequest);
  await sidebar.getByRole("button", { name: NEW_CONVERSATION, exact: true }).dblclick();
  await page.waitForURL((url) => /^\/chat\/[0-9a-f-]{36}$/.test(url.pathname) && url.pathname !== `/chat/${conversationId}`);
  await expect(chatInput(page)).toBeFocused();
  page.off("request", onRequest);
  expect(posts).toBe(1);
  const opened = new URL(page.url()).pathname.split("/")[2]!;
  await expect.poll(async () => (await conversationIds(page)).length).toBe(before.length + 1);
  expect(await conversationIds(page)).toContain(opened);
  expect(await referenceCount(page, opened)).toBe(0);
});

test("in the chat panel beside a note, + lists four items and Pick notes adds a note and says so in a toast", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  await page.goto(notes.open.path);
  await waitForNoteTitle(page, NOTE_TITLES.open);
  await page.getByTestId("chat-bubble").click();
  const panel = chatPanel(page);
  await panel.getByRole("button", { name: "New chat", exact: true }).click();
  await expect(page.getByTestId("chat-panel-notice")).toHaveText(`Added ‹${NOTE_TITLES.open}› to this conversation's references.`);
  const input = panel.getByRole("textbox", { name: "Ask a question…", exact: true });
  await expect(input).toBeVisible();

  await plusButton(panel).click();
  const menu = page.getByRole("menu");
  await expect(menu).toHaveAttribute("data-side", "top");
  await expect(menu).not.toHaveAttribute("data-menu-sheet", /.*/);
  await expect(menu.getByRole("menuitem")).toHaveText(MENU_ITEMS);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  await pickNote(page, panel, NOTE_TITLES.second);
  await expect(addedToast(page)).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(addedToast(page)).toHaveCount(0, { timeout: 20_000 });

  await panel.getByRole("button", { name: "Open as page", exact: true }).click();
  await page.waitForURL((url) => /^\/chat\/[0-9a-f-]{36}$/.test(url.pathname));
  conversationId = new URL(page.url()).pathname.split("/")[2]!;
  await expect.poll(() => referenceCount(page, conversationId)).toBe(2);
  await expectReferencesCount(page, 2);
});

test("on the chat page, + toasts while the references panel is closed, and does not while it is open because the list updates", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  await expect(referencesPanel(page)).toHaveCount(0);
  await pickNote(page, page, NOTE_TITLES.third);
  await expect(addedToast(page)).toBeVisible();
  await expect.poll(() => referenceCount(page, conversationId)).toBe(3);
  await page.mouse.move(0, 0);
  await expect(addedToast(page)).toHaveCount(0, { timeout: 15_000 });

  await chooseFromChatMenu(page, "References (3)");
  const references = referencesPanel(page);
  await expect(references.getByText(NOTE_TITLES.third, { exact: true })).toBeVisible();
  await pickNote(page, page, NOTE_TITLES.fourth);
  await expect(references.getByText(NOTE_TITLES.fourth, { exact: true })).toBeVisible();
  await expect.poll(() => referenceCount(page, conversationId)).toBe(4);
  await expect(addedToast(page)).toHaveCount(0);
});

test("an upload from + shows its chip until it finishes, then the References count goes up", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  await page.goto(`/chat/${conversationId}`);
  await expect(chatInput(page)).toBeVisible();
  await expect(referencesPanel(page)).toHaveCount(0);
  const name = `ledger-${RUN}.txt`;

  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pattern = "**/api/spaces/me/items/files";
  await page.route(pattern, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await gate;
    return route.continue();
  });
  try {
    await plusButton(page).click();
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("menuitem", { name: "Upload a file", exact: true }).click();
    await (await chooser).setFiles(textFile(name));
    await expect(page.getByText(name, { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: `Cancel uploading ${name}`, exact: true })).toBeVisible();
    await expect(page.getByRole("progressbar", { name, exact: true })).toBeVisible();
    release();
    await expect(page.getByText(name, { exact: true })).toHaveCount(0, { timeout: 20_000 });
  } finally {
    release();
    await page.unroute(pattern);
  }
  await expect.poll(() => referenceCount(page, conversationId)).toBe(5);
  await expectReferencesCount(page, 5);
});

test("a failed upload's chip has a Dismiss: button, and dismissing it with the keyboard puts the focus back on +", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  const name = `broken-${RUN}.txt`;
  const pattern = "**/api/spaces/me/items/files";
  await page.route(pattern, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "internal", message: "Injected by the test." }) });
  });
  try {
    await page.getByTestId("composer-file-input").setInputFiles(textFile(name));
    const alert = page.getByRole("alert").filter({ hasText: name });
    await expect(alert).toBeVisible({ timeout: 20_000 });
    const dismiss = page.getByRole("button", { name: `Dismiss: ${name}`, exact: true });
    await dismiss.focus();
    await page.keyboard.press("Enter");
    await expect(alert).toHaveCount(0);
    await expect(plusButton(page)).toBeFocused();
  } finally {
    await page.unroute(pattern);
  }
  expect(await referenceCount(page, conversationId)).toBe(5);
});

test("on a phone the + menu is a sheet titled Add references", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await openAs(browser, alice, { viewport: PHONE, hasTouch: true, isMobile: true });
  try {
    await page.goto(`/chat/${conversationId}`);
    await expect(chatInput(page)).toBeVisible({ timeout: 15_000 });
    await plusButton(page).click();
    const sheet = page.getByRole("menu");
    await expect(sheet).toHaveAttribute("data-menu-sheet", "");
    await expect(sheet.getByText(ADD_REFERENCES, { exact: true })).toBeVisible();
    await expect(sheet.getByRole("menuitem")).toHaveText(MENU_ITEMS);
  } finally {
    await context.close();
  }
});

test("on a phone the Chat tab's list has a floating New conversation button, and a shared note reached from a conversation has none", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await openAs(browser, alice, { viewport: PHONE, hasTouch: true, isMobile: true });
  try {
    const list = page.getByRole("complementary");
    await expect(list).toBeVisible({ timeout: 15_000 });
    const panel = await showChatTab(list);
    const fab = page.locator('[data-phone-fab="new-conversation"]');
    await expect(fab).toBeVisible();
    await expect(fab).toHaveAccessibleName(NEW_CONVERSATION);
    await expect(panel.getByRole("button", { name: NEW_CONVERSATION, exact: true })).toHaveCount(0);

    const added = await page.request.post(`/api/ai/chat/conversations/${conversationId}/references`, { data: { targets: [{ kind: "note", noteId: sharedNote.id }] } });
    expect(added.ok(), await added.text()).toBe(true);
    await page.goto(`/chat/${conversationId}`);
    await expect(chatInput(page)).toBeVisible({ timeout: 15_000 });
    await chooseFromChatMenu(page, "References (6)");
    const sheet = page.getByTestId("references-sheet");
    await expect(sheet).toBeVisible();
    await sheet.getByRole("listitem").filter({ hasText: SHARED_TITLE }).getByRole("link", { name: "Open", exact: true }).click();
    await page.waitForURL((url) => url.pathname === sharedNote.path);
    await expect(page.getByRole("heading", { level: 1, name: SHARED_TITLE })).toBeVisible({ timeout: 15_000 });
    const browseBar = page.getByTestId("note-browse-bar");
    await expect(browseBar.getByRole("button", { name: "Search notes", exact: true })).toBeVisible();
    // No create target beside a shared note, so no New note button takes the corner: the case where the chat one used to appear.
    await expect(page.locator('[data-phone-fab="new-note"]')).toHaveCount(0);
    // The list stays mounted (display: none) behind a note page on a phone, so its copy of the button is hidden, not absent.
    await expect(page.locator('[data-phone-fab="new-conversation"]')).toBeHidden();
    await expect(page.getByRole("button", { name: NEW_CONVERSATION, exact: true })).toBeHidden();
  } finally {
    await context.close();
  }
});

const chatRegion = (page: Page) => page.getByRole("region", { name: "Chat", exact: true });
const conversationTitle = (page: Page) => page.getByRole("textbox", { name: "Conversation title", exact: true });
const askBar = (page: Page) => page.getByRole("button", { name: ASK, exact: true });
const raisedBox = (page: Page) => page.locator("[data-phone-ask]");
const raisedInput = (page: Page) => raisedBox(page).getByRole("textbox", { name: ASK, exact: true });
const phoneFab = (page: Page, name: "search" | "new-note") => page.locator(`[data-phone-fab="${name}"]`);

async function freshSession(browser: Browser, options: Parameters<Browser["newContext"]>[0]) {
  const account = await createAccount(browser, "carol");
  const context = await browser.newContext(options);
  const chatChunks: string[] = [];
  // Attached before signing in, so the chat code fetched by the first page after sign-in is counted too.
  context.on("request", (request) => {
    if (CHAT_CHUNK.test(new URL(request.url()).pathname)) chatChunks.push(request.url());
  });
  const page = await context.newPage();
  await loginAs(page, account.email, PASSWORD);
  return { context, page, chatChunks };
}

async function setChat(enabled: boolean): Promise<void> {
  const res = await admin.page.request.patch("/api/admin/ai/chat/settings", { data: { enabled } });
  expect(res.status(), await res.text()).toBe(200);
}

async function openedConversation(page: Page): Promise<string> {
  await page.waitForURL((url) => /^\/chat\/[0-9a-f-]{36}$/.test(url.pathname));
  return new URL(page.url()).pathname.split("/")[2]!;
}

async function goHomeWithBox(page: Page): Promise<Locator> {
  await page.goto("/");
  await expect(chatInput(page)).toBeFocused({ timeout: 15_000 });
  return chatInput(page);
}

async function chatStatusAfter(page: Page, go: () => Promise<unknown>): Promise<unknown> {
  const status = page.waitForResponse((res) => new URL(res.url()).pathname === "/api/ai/chat/status");
  await go();
  return (await status).json();
}

async function waitUntilSearchable(page: Page, title: string, noteId: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const res = await page.request.get(`/api/search?q=${encodeURIComponent(title)}`);
        if (res.status() !== 200) return false;
        return ((await res.json()) as { hits: Array<{ note: { id: string } }> }).hits.some((h) => h.note.id === noteId);
      },
      { intervals: [500, 1000], timeout: 20_000 },
    )
    .toBe(true);
}

async function apiConversation(page: Page, title: string): Promise<string> {
  const created = await page.request.post("/api/ai/chat/conversations", { data: {} });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const renamed = await page.request.patch(`/api/ai/chat/conversations/${id}`, { data: { title } });
  expect(renamed.status(), await renamed.text()).toBe(200);
  return id;
}

async function storedTitle(page: Page, id: string): Promise<string | null> {
  const res = await page.request.get("/api/ai/chat/conversations");
  expect(res.status(), await res.text()).toBe(200);
  return ((await res.json()) as { conversations: Array<{ id: string; title: string | null }> }).conversations.find((c) => c.id === id)?.title ?? null;
}

function recordRenames(page: Page): Array<{ id: string; title: unknown }> {
  const renames: Array<{ id: string; title: unknown }> = [];
  page.on("request", (request) => {
    const match = /^\/api\/ai\/chat\/conversations\/([0-9a-f-]{36})$/.exec(new URL(request.url()).pathname);
    if (request.method() === "PATCH" && match) renames.push({ id: match[1]!, title: (request.postDataJSON() as { title: unknown }).title });
  });
  return renames;
}

// Waits for the pill the chat code draws (the stand-in drawn before it has no aria-label), so the tap takes the usual path.
async function tapAskBar(page: Page): Promise<void> {
  const pill = page.locator(`button[aria-label="${ASK}"]`);
  await expect(pill).toBeVisible({ timeout: 15_000 });
  await pill.tap();
}

const conversationLink = (panel: Locator, title: string) => panel.getByRole("link", { name: new RegExp(`^${reEscape(title)}`) });

test("with chat on, the desktop home page shows the heading, its line and the question box, which has the focus on arrival", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page, chatChunks } = await freshSession(browser, { viewport: DESKTOP });
  try {
    await page.goto("/");
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { level: 1, name: HOME_STRINGS.home.ask.title, exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(main.getByText(HOME_STRINGS.home.ask.description, { exact: true })).toBeVisible();
    await expect(chatInput(page)).toBeFocused();
    await expect(chatInput(page)).toHaveValue("");
    await expect(main.getByRole("button", { name: NEW_PERSONAL_NOTE, exact: true })).toHaveCount(1);
    await expect(main.getByText(NO_NOTES, { exact: true })).toHaveCount(0);
    expect(chatChunks.length).toBeGreaterThan(0);
  } finally {
    await context.close();
  }
});

test("Send in the home page's question box opens a new conversation that shows the question, its answer, and the question as its title", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await freshSession(browser, { viewport: DESKTOP });
  try {
    const box = await goHomeWithBox(page);
    const question = `Which notes mention the orchard ${RUN}?`;
    await box.fill(question);
    await box.press("Enter");
    const id = await openedConversation(page);
    const chat = chatRegion(page);
    await expect(chat.getByText(question, { exact: true })).toBeVisible();
    await expect(chat).toContainText(FINAL_CONTENT, { timeout: 30_000 });
    await expect(conversationTitle(page)).toHaveValue(question, { timeout: 15_000 });
    expect(await conversationIds(page)).toEqual([id]);
  } finally {
    await context.close();
  }
});

test("New personal note under the home page's question box opens a new note and starts no conversation", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await freshSession(browser, { viewport: DESKTOP });
  try {
    await goHomeWithBox(page);
    await page.getByRole("main").getByRole("button", { name: NEW_PERSONAL_NOTE, exact: true }).click();
    await page.waitForURL((url) => url.pathname.startsWith("/n/"));
    await waitForNoteTitle(page, NEW_NOTE_TITLE);
    expect(await conversationIds(page)).toEqual([]);
  } finally {
    await context.close();
  }
});

test("with chat off, the desktop home page is the one without chat: no question box, one New personal note, and no chat code downloaded", async ({ browser }) => {
  test.setTimeout(120_000);
  await setChat(false);
  try {
    const { context, page, chatChunks } = await freshSession(browser, { viewport: DESKTOP });
    try {
      expect(await chatStatusAfter(page, () => page.goto("/"))).toMatchObject({ enabled: false });
      const main = page.getByRole("main");
      await expect(main.getByText(NO_NOTES, { exact: true })).toBeVisible();
      await expect(main.getByRole("heading", { level: 1, name: HOME_STRINGS.home.ask.title, exact: true })).toHaveCount(0);
      await expect(chatInput(page)).toHaveCount(0);
      const newNote = main.getByRole("button", { name: NEW_PERSONAL_NOTE, exact: true });
      await expect(newNote).toHaveCount(1);
      await newNote.click();
      await page.waitForURL((url) => url.pathname.startsWith("/n/"));
      await waitForNoteTitle(page, NEW_NOTE_TITLE);
      // The note page loaded after the home page had drawn, so a chat chunk asked for there would have been requested by now.
      expect(chatChunks).toEqual([]);
    } finally {
      await context.close();
    }
  } finally {
    await setChat(true);
  }
});

test("home +: an upload shows its chip and the line under the box, then the conversation opens with the file in its references and the text as an unsent draft", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await freshSession(browser, { viewport: DESKTOP });
  try {
    const box = await goHomeWithBox(page);
    const draft = `What does the ledger say ${RUN}?`;
    await box.fill(draft);
    const name = `home-ledger-${RUN}.txt`;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pattern = "**/api/spaces/me/items/files";
    await page.route(pattern, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      await gate;
      return route.continue();
    });
    let id: string;
    try {
      await plusButton(page).click();
      const menu = page.getByRole("menu");
      await expect(menu).toHaveAttribute("data-side", "bottom");
      await expect(menu.getByRole("menuitem")).toHaveText(MENU_ITEMS);
      const chooser = page.waitForEvent("filechooser");
      await page.getByRole("menuitem", { name: "Upload a file", exact: true }).click();
      await (await chooser).setFiles(textFile(name));
      await expect(page.getByRole("progressbar", { name, exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: `Cancel uploading ${name}`, exact: true })).toBeVisible();
      await expect(page.getByText(UPLOAD_THEN_START, { exact: true })).toBeVisible();
      expect(new URL(page.url()).pathname).toBe("/");
      expect(await conversationIds(page)).toEqual([]);
      release();
      id = await openedConversation(page);
    } finally {
      release();
      await page.unroute(pattern);
    }
    await expect(referencesPanel(page)).toContainText(name);
    await expect(chatInput(page)).toHaveValue(draft);
    await expect(chatRegion(page).getByText(/^Ask about any note you can read/)).toBeVisible();
    expect(await referenceCount(page, id)).toBe(1);
  } finally {
    await context.close();
  }
});

test("home +: Add a link saves the link and opens a conversation with it in its references and the text as an unsent draft", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await freshSession(browser, { viewport: DESKTOP });
  try {
    const box = await goHomeWithBox(page);
    const draft = `Summarise the tide guide ${RUN}`;
    const linkTitle = `Tide guide ${RUN}`;
    await box.fill(draft);
    await plusButton(page).click();
    await page.getByRole("menuitem", { name: "Add a link", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Add link" });
    await dialog.getByLabel("Address").fill(`https://example.invalid/tides-${RUN}`);
    await dialog.getByLabel("Title (optional)").fill(linkTitle);
    await dialog.getByRole("button", { name: "Add", exact: true }).click();
    const id = await openedConversation(page);
    await expect(dialog).toHaveCount(0);
    await expect(referencesPanel(page)).toContainText(linkTitle);
    await expect(chatInput(page)).toHaveValue(draft);
    expect(await referenceCount(page, id)).toBe(1);
  } finally {
    await context.close();
  }
});

test("home +: Pick notes opens a conversation with the picked note in its references and the text as an unsent draft", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await freshSession(browser, { viewport: DESKTOP });
  try {
    const title = `Granary inventory ${RUN}`;
    const note = await apiCreateNote(page, title, `${title} is written down here.\n`);
    await waitUntilSearchable(page, title, note.id);
    const box = await goHomeWithBox(page);
    const draft = `How full is the granary ${RUN}?`;
    await box.fill(draft);
    await pickNote(page, page, title);
    const id = await openedConversation(page);
    await expect(referencesPanel(page)).toContainText(title);
    await expect(chatInput(page)).toHaveValue(draft);
    expect(await referenceCount(page, id)).toBe(1);
  } finally {
    await context.close();
  }
});

test("a conversation title being edited is saved when another conversation is chosen in the sidebar", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await freshSession(browser, { viewport: DESKTOP });
  try {
    const [alpha, beta, renamed] = [`Alpha talk ${RUN}`, `Beta talk ${RUN}`, `Alpha renamed ${RUN}`];
    const first = await apiConversation(page, alpha);
    const second = await apiConversation(page, beta);
    const renames = recordRenames(page);
    await page.goto(`/chat/${first}`);
    await expect(conversationTitle(page)).toHaveValue(alpha, { timeout: 15_000 });
    const panel = await showChatTab(sidebarOf(page));
    await conversationTitle(page).fill(renamed);
    await conversationLink(panel, beta).click();
    await page.waitForURL((url) => url.pathname === `/chat/${second}`);
    await expect(conversationTitle(page)).toHaveValue(beta);
    await expect.poll(() => storedTitle(page, first)).toBe(renamed);
    await expect(conversationLink(panel, renamed)).toBeVisible();
    expect(renames).toEqual([{ id: first, title: renamed }]);
  } finally {
    await context.close();
  }
});

test("a conversation title being edited is saved when Back is pressed before the pause that saves it has run out", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await freshSession(browser, { viewport: DESKTOP });
  try {
    const [alpha, beta, renamed] = [`Alpha talk ${RUN}`, `Beta talk ${RUN}`, `Alpha renamed ${RUN}`];
    const first = await apiConversation(page, alpha);
    const second = await apiConversation(page, beta);
    await page.goto(`/chat/${second}`);
    await expect(conversationTitle(page)).toHaveValue(beta, { timeout: 15_000 });
    const panel = await showChatTab(sidebarOf(page));
    await conversationLink(panel, alpha).click();
    await page.waitForURL((url) => url.pathname === `/chat/${first}`);
    await expect(conversationTitle(page)).toHaveValue(alpha);
    const renames = recordRenames(page);
    await conversationTitle(page).fill(renamed);
    // Typing sends nothing; Back right after it leaves well inside the 800 ms pause.
    expect(renames).toEqual([]);
    await page.goBack();
    await page.waitForURL((url) => url.pathname === `/chat/${second}`);
    await expect.poll(() => storedTitle(page, first)).toBe(renamed);
    expect(renames).toEqual([{ id: first, title: renamed }]);
  } finally {
    await context.close();
  }
});

test("on a phone the ask bar sits between the floating buttons on the notes tabs, and not on Trash, Chat or a note page", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await freshSession(browser, PHONE_DEVICE);
  try {
    const title = `Mill notes ${RUN}`;
    const note = await apiCreateNote(page, title, `${title} are written down here.\n`);
    await page.goto("/");
    const list = page.getByRole("complementary");
    await expect(list).toBeVisible({ timeout: 15_000 });
    await expect(askBar(page)).toBeVisible({ timeout: 15_000 });
    const [search, bar, newNote] = await Promise.all([phoneFab(page, "search").boundingBox(), askBar(page).boundingBox(), phoneFab(page, "new-note").boundingBox()]);
    expect(bar!.x).toBeGreaterThanOrEqual(search!.x + search!.width);
    expect(bar!.x + bar!.width).toBeLessThanOrEqual(newNote!.x);
    expect(Math.abs(bar!.y + bar!.height - (search!.y + search!.height))).toBeLessThanOrEqual(1);

    await showSidebarTab(page, "My notes", list);
    await expect(askBar(page)).toBeVisible();
    await showSidebarTab(page, "Trash", list);
    await expect(askBar(page)).toHaveCount(0);
    await showChatTab(list);
    await expect(page.locator('[data-phone-fab="new-conversation"]')).toBeVisible();
    await expect(askBar(page)).toHaveCount(0);
    await showSidebarTab(page, "Recent", list);
    await expect(askBar(page)).toBeVisible();

    await page.goto(note.path);
    await waitForNoteTitle(page, title);
    await expect(page.getByTestId("note-browse-bar").getByRole("button", { name: "Search notes", exact: true })).toBeVisible();
    await expect(askBar(page)).toHaveCount(0);
    await expect(raisedBox(page)).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("on a phone, tapping the ask bar raises the question box at the bottom with the focus in it, and the floating buttons step aside", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await freshSession(browser, PHONE_DEVICE);
  try {
    await page.goto("/");
    await tapAskBar(page);
    await expect(raisedInput(page)).toBeFocused();
    await expect(askBar(page)).toHaveCount(0);
    await expect(phoneFab(page, "search")).toHaveCount(0);
    await expect(phoneFab(page, "new-note")).toHaveCount(0);
    const raised = await raisedBox(page).boundingBox();
    expect(Math.abs(raised!.y + raised!.height - PHONE.height)).toBeLessThanOrEqual(1);
  } finally {
    await context.close();
  }
});

test("on a phone, Send in the raised question box opens a new conversation that shows the question and its answer", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await freshSession(browser, PHONE_DEVICE);
  try {
    await page.goto("/");
    await tapAskBar(page);
    await expect(raisedInput(page)).toBeFocused();
    const question = `Which notes mention the mill ${RUN}?`;
    await raisedInput(page).fill(question);
    await raisedBox(page).getByRole("button", { name: "Send", exact: true }).tap();
    const id = await openedConversation(page);
    const chat = chatRegion(page);
    await expect(chat.getByText(question, { exact: true })).toBeVisible();
    await expect(chat).toContainText(FINAL_CONTENT, { timeout: 30_000 });
    expect(await conversationIds(page)).toEqual([id]);
  } finally {
    await context.close();
  }
});

test("on a phone, what was typed in the question box is still in the ask bar after going to Search and back", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await freshSession(browser, PHONE_DEVICE);
  try {
    await page.goto("/");
    await tapAskBar(page);
    await expect(raisedInput(page)).toBeFocused();
    const text = `Which notes mention the kiln ${RUN}?`;
    await raisedInput(page).fill(text);
    await page.keyboard.press("Escape");
    const keptBar = page.getByRole("button", { name: `${ASK} ${text}`, exact: true });
    await expect(keptBar).toBeFocused();

    await phoneFab(page, "search").tap();
    await expect(page.getByRole("textbox", { name: "Search notes", exact: true })).toBeVisible();
    await expect(keptBar).toHaveCount(0);
    await page.getByRole("button", { name: "Cancel", exact: true }).tap();
    await expect(keptBar).toBeVisible();
    await keptBar.tap();
    await expect(raisedInput(page)).toBeFocused();
    await expect(raisedInput(page)).toHaveValue(text);
  } finally {
    await context.close();
  }
});

test("on a phone, a tap on the ask bar before the chat code has arrived still raises the box, with the focus and what was typed in it", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await freshSession(browser, PHONE_DEVICE);
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  await page.route(CHAT_CHUNK, async (route) => {
    held = true;
    await gate;
    return route.continue();
  });
  try {
    await page.goto("/");
    await expect.poll(() => held).toBe(true);
    const standIn = askBar(page);
    await expect(standIn).toBeVisible({ timeout: 15_000 });
    // tapAskBar tells the two pills apart by this attribute.
    await expect(standIn).not.toHaveAttribute("aria-label");
    await standIn.tap();
    await page.keyboard.type("abc");
    release();
    await expect(raisedInput(page)).toBeFocused({ timeout: 15_000 });
    await expect(raisedInput(page)).toHaveValue("abc");
    await expect(phoneFab(page, "search")).toHaveCount(0);
    await expect(phoneFab(page, "new-note")).toHaveCount(0);
  } finally {
    release();
    await page.unroute(CHAT_CHUNK);
    await context.close();
  }
});

test("with chat off, the phone list has its floating buttons as before, no ask bar, and downloads no chat code", async ({ browser }) => {
  test.setTimeout(120_000);
  await setChat(false);
  try {
    const { context, page, chatChunks } = await freshSession(browser, PHONE_DEVICE);
    try {
      expect(await chatStatusAfter(page, () => page.goto("/"))).toMatchObject({ enabled: false });
      await expect(phoneFab(page, "search")).toBeVisible({ timeout: 15_000 });
      await expect(phoneFab(page, "search")).toHaveAccessibleName("Search notes");
      await expect(phoneFab(page, "new-note")).toBeVisible();
      await expect(phoneFab(page, "new-note")).toHaveAccessibleName("New note");
      await expect(askBar(page)).toHaveCount(0);
      await phoneFab(page, "new-note").tap();
      await page.waitForURL((url) => url.pathname.startsWith("/n/"));
      await waitForNoteTitle(page, NEW_NOTE_TITLE);
      // The note page loaded after the list had drawn, so a chat chunk asked for there would have been requested by now.
      expect(chatChunks).toEqual([]);
    } finally {
      await context.close();
    }
  } finally {
    await setChat(true);
  }
});

const conversationBox = (panel: Locator, title: string) => panel.getByRole("checkbox", { name: new RegExp(`^${reEscape(title)}`) });

test("on a wide window, Select in the Chat tab's header ticks conversations and Delete removes them in one go, leaving the open one for the home page", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await freshSession(browser, { viewport: DESKTOP });
  try {
    const [first, second, third] = [`Orchard talk ${RUN}`, `Harbour talk ${RUN}`, `Kiln talk ${RUN}`];
    await apiConversation(page, first);
    const secondId = await apiConversation(page, second);
    const thirdId = await apiConversation(page, third);
    let batches = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname === "/api/ai/chat/conversations/delete") batches += 1;
    });
    await page.goto(`/chat/${secondId}`);
    await expect(conversationTitle(page)).toHaveValue(second, { timeout: 15_000 });
    const panel = await showChatTab(sidebarOf(page));
    await expect(conversationLink(panel, third)).toBeVisible();
    const header = panel.locator("[data-sidebar-header]");
    await header.getByRole("button", { name: "Select", exact: true }).click();
    await expect(header.getByRole("button", { name: "Exit selection", exact: true })).toBeFocused();
    await conversationBox(panel, first).check();
    await conversationBox(panel, second).check();
    await expect(header.getByText("2 selected", { exact: true })).toBeVisible();
    await header.getByRole("button", { name: "Delete", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Delete 2 conversations?" });
    await dialog.getByRole("button", { name: "Delete", exact: true }).click();
    await page.waitForURL((url) => url.pathname === "/");
    await expect(page.getByText("Deleted 2 conversations.", { exact: true })).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await expect(conversationLink(panel, first)).toHaveCount(0);
    await expect(conversationLink(panel, second)).toHaveCount(0);
    await expect(conversationLink(panel, third)).toBeVisible();
    await expect(panel.getByRole("checkbox")).toHaveCount(0);
    expect(await conversationIds(page)).toEqual([thirdId]);
    expect(batches).toBe(1);
  } finally {
    await context.close();
  }
});

test("on a phone, select mode in the Chat tab puts Delete at the bottom in place of the floating buttons", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await freshSession(browser, PHONE_DEVICE);
  try {
    const [kept, gone] = [`Mill talk ${RUN}`, `Quarry talk ${RUN}`];
    const keptId = await apiConversation(page, kept);
    await apiConversation(page, gone);
    await page.goto("/");
    const list = page.getByRole("complementary");
    await expect(list).toBeVisible({ timeout: 15_000 });
    const panel = await showChatTab(list);
    await expect(conversationLink(panel, gone)).toBeVisible();
    await panel.locator("[data-sidebar-header]").getByRole("button", { name: "Select", exact: true }).tap();
    await expect(page.getByRole("button", { name: "Done", exact: true })).toBeFocused();
    await expect(page.locator('[data-phone-fab="new-conversation"]')).toHaveCount(0);
    const del = page.getByRole("button", { name: "Delete", exact: true });
    await expect(del).toBeDisabled();
    await conversationBox(panel, gone).tap();
    await del.tap();
    await page.getByRole("dialog", { name: "Delete 1 conversation?" }).getByRole("button", { name: "Delete", exact: true }).tap();
    await expect(page.getByText("Deleted 1 conversation.", { exact: true })).toBeVisible();
    await expect(conversationLink(panel, gone)).toHaveCount(0);
    await expect(conversationLink(panel, kept)).toBeVisible();
    await expect(page.locator('[data-phone-fab="new-conversation"]')).toBeVisible();
    expect(await conversationIds(page)).toEqual([keptId]);
  } finally {
    await context.close();
  }
});

const pillOf = (page: Page) => page.locator("form").filter({ has: chatInput(page) });

async function questionMaxChars(page: Page): Promise<number> {
  const res = await page.request.get("/api/ai/chat/status");
  expect(res.status(), await res.text()).toBe(200);
  return ((await res.json()) as { questionMaxChars: number }).questionMaxChars;
}

/** Holds every POST to `pattern` until `release()`; an aborted request's continue is allowed to fail. */
async function holdPosts(page: Page, pattern: string): Promise<{ release: () => void; held: () => boolean }> {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  await page.route(pattern, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    held = true;
    await gate;
    return route.continue().catch(() => undefined);
  });
  return { release: () => release(), held: () => held };
}

test("the home page's question box grows with its lines up to a cap and keeps its rounded shape; over the limit Send is greyed and a red line says by how much", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await freshSession(browser, { viewport: DESKTOP });
  try {
    const box = await goHomeWithBox(page);
    const pill = pillOf(page);
    const height = async (target: Locator) => (await target.boundingBox())!.height;
    const radius = () => pill.evaluate((el) => getComputedStyle(el).borderTopLeftRadius);
    const oneLine = await height(pill);
    const roundOneLine = await radius();
    expect(roundOneLine).toBe("24px");
    await box.fill(["first", "second", "third", "fourth"].join("\n"));
    await expect.poll(() => height(pill)).toBeGreaterThan(oneLine + 40);
    expect(await radius()).toBe(roundOneLine);

    await box.fill(Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n"));
    await expect.poll(() => box.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    const capped = await height(pill);
    await box.fill(Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n"));
    await expect.poll(() => box.evaluate((el) => el.scrollHeight > el.clientHeight + 600)).toBe(true);
    expect(await height(pill)).toBe(capped);
    expect(await radius()).toBe(roundOneLine);

    const max = await questionMaxChars(page);
    await box.fill("x".repeat(max + 1));
    const sendButton = pill.getByRole("button", { name: "Send", exact: true });
    await expect(sendButton).toBeDisabled();
    await expect(page.getByText("1 character over the limit", { exact: true })).toBeVisible();
    await expect(box).toHaveAttribute("aria-invalid", "true");
    await box.press("Enter");
    expect(new URL(page.url()).pathname).toBe("/");
    await box.fill("x".repeat(max));
    await expect(sendButton).toBeEnabled();
    await expect(page.getByText(/characters? over the limit$/)).toHaveCount(0);
    expect(await conversationIds(page)).toEqual([]);
  } finally {
    await context.close();
  }
});

test("home +: cancelling an upload keeps the page and the text, creates no conversation and gives the focus back to +", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await freshSession(browser, { viewport: DESKTOP });
  const pattern = "**/api/spaces/me/items/files";
  const hold = await holdPosts(page, pattern);
  try {
    const box = await goHomeWithBox(page);
    const draft = `What does the cancelled ledger say ${RUN}?`;
    await box.fill(draft);
    const name = `cancelled-${RUN}.txt`;
    await plusButton(page).click();
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("menuitem", { name: "Upload a file", exact: true }).click();
    await (await chooser).setFiles(textFile(name));
    await expect.poll(hold.held).toBe(true);
    await page.getByRole("button", { name: `Cancel uploading ${name}`, exact: true }).click();
    await expect(page.getByRole("progressbar", { name, exact: true })).toHaveCount(0);
    await expect(page.getByText(UPLOAD_THEN_START, { exact: true })).toHaveCount(0);
    await expect(plusButton(page)).toBeFocused();
    await expect(box).toHaveValue(draft);
    expect(new URL(page.url()).pathname).toBe("/");
    expect(await conversationIds(page)).toEqual([]);
  } finally {
    hold.release();
    await page.unroute(pattern);
    await context.close();
  }
});

test("home +: a file over the upload size limit is refused under the box with its name, and no conversation is made", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await freshSession(browser, { viewport: DESKTOP });
  try {
    await setUploadMaxMib(admin.page, 1);
    const box = await goHomeWithBox(page);
    const draft = `What does the big scan say ${RUN}?`;
    await box.fill(draft);
    const name = `too-big-${RUN}.txt`;
    let uploads = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname === "/api/spaces/me/items/files") uploads += 1;
    });
    await plusButton(page).click();
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("menuitem", { name: "Upload a file", exact: true }).click();
    await (await chooser).setFiles({ name, mimeType: "text/plain", buffer: Buffer.alloc(1_048_577, 0x61) });
    await expect(page.getByRole("alert").filter({ hasText: name })).toHaveText(new RegExp(`^${reEscape(name)}: .+`));
    await expect(box).toHaveValue(draft);
    expect(new URL(page.url()).pathname).toBe("/");
    expect(uploads).toBe(0);
    expect(await conversationIds(page)).toEqual([]);
  } finally {
    await setUploadMaxMib(admin.page, null);
    await context.close();
  }
});

test("home +: Pick from your space library switches to links and opens a conversation with the picked link and the text as an unsent draft", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await freshSession(browser, { viewport: DESKTOP });
  try {
    const linkTitle = `Tide almanac ${RUN}`;
    const saved = await page.request.post("/api/spaces/me/items/links", { data: { url: `https://example.invalid/almanac-${RUN}`, title: linkTitle } });
    expect(saved.status(), await saved.text()).toBe(201);
    const box = await goHomeWithBox(page);
    const draft = `When is the next spring tide ${RUN}?`;
    await box.fill(draft);
    await plusButton(page).click();
    await page.getByRole("menuitem", { name: "Pick from your space library", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Pick files from the space library" })).toBeVisible();
    await page.getByRole("group", { name: "Item type" }).getByRole("button", { name: "External links", exact: true }).click();
    const picker = page.getByRole("dialog", { name: "Pick links from the space library" });
    await picker.getByText(linkTitle, { exact: true }).click();
    await picker.getByRole("button", { name: "Add (1)", exact: true }).click();
    const id = await openedConversation(page);
    await expect(picker).toHaveCount(0);
    await expect(referencesPanel(page)).toContainText(linkTitle);
    await expect(chatInput(page)).toHaveValue(draft);
    expect(await referenceCount(page, id)).toBe(1);
  } finally {
    await context.close();
  }
});

test("on the chat page a new conversation's title field shows New chat as its placeholder; a title typed there is saved, follows in the sidebar and stays after a reload; ⋮ holds References (N) and Delete conversation", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await freshSession(browser, { viewport: DESKTOP });
  try {
    const created = await page.request.post("/api/ai/chat/conversations", { data: {} });
    expect(created.status(), await created.text()).toBe(201);
    const { id } = (await created.json()) as { id: string };
    await page.goto(`/chat/${id}`);
    const title = conversationTitle(page);
    await expect(title).toHaveValue("", { timeout: 15_000 });
    await expect(title).toHaveAttribute("placeholder", "New chat");
    const panel = await showChatTab(sidebarOf(page));
    await expect(conversationLink(panel, "New chat")).toBeVisible();

    await chatMore(page).click();
    await expect(page.getByRole("menu").getByRole("menuitem")).toHaveText(["References (0)", "Delete conversation"]);
    await page.keyboard.press("Escape");
    await expect(chatMore(page)).toBeFocused();

    const renamed = `Granary plans ${RUN}`;
    await title.fill(renamed);
    await title.press("Tab");
    await expect.poll(() => storedTitle(page, id)).toBe(renamed);
    await expect(conversationLink(panel, renamed)).toBeVisible();
    await page.reload();
    await expect(conversationTitle(page)).toHaveValue(renamed, { timeout: 15_000 });
  } finally {
    await context.close();
  }
});

test("in the chat beside a note, Stop takes Send's place inside the question box while the answer is written, and Send comes back after it", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await freshSession(browser, { viewport: DESKTOP });
  try {
    const noteTitle = `Weir readings ${RUN}`;
    const note = await apiCreateNote(page, noteTitle, `${noteTitle} are written down here.\n`);
    await page.goto(note.path);
    await waitForNoteTitle(page, noteTitle);
    await page.getByTestId("chat-bubble").click();
    const panel = chatPanel(page);
    await panel.getByRole("button", { name: "New chat", exact: true }).click();
    const input = panel.getByRole("textbox", { name: ASK, exact: true });
    await expect(input).toBeVisible();
    const pill = panel.locator("form").filter({ has: page.getByRole("textbox", { name: ASK, exact: true }) });
    await input.fill(`E2E-SLOW what do the weir readings say ${RUN}?`);
    await input.press("Enter");
    const stop = pill.getByRole("button", { name: "Stop", exact: true });
    await expect(stop).toBeVisible();
    await expect(pill.getByRole("button", { name: "Send", exact: true })).toHaveCount(0);
    await stop.click();
    await expect(panel.getByText("Stopped", { exact: true }).first()).toBeVisible({ timeout: 20_000 });
    await expect(pill.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
    await expect(pill.getByRole("button", { name: "Send", exact: true })).toBeVisible();
  } finally {
    await context.close();
  }
});

test("on a phone the chat page's ⋮ opens a sheet titled with the conversation's title, holding References (N) and Delete conversation", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await freshSession(browser, PHONE_DEVICE);
  try {
    const title = `Mill ledger talk ${RUN}`;
    const id = await apiConversation(page, title);
    await page.goto(`/chat/${id}`);
    await expect(conversationTitle(page)).toHaveValue(title, { timeout: 15_000 });
    await chatMore(page).tap();
    const sheet = page.getByRole("menu");
    await expect(sheet).toHaveAttribute("data-menu-sheet", "");
    await expect(sheet.getByText(title, { exact: true })).toBeVisible();
    await expect(sheet.getByRole("menuitem")).toHaveText(["References (0)", "Delete conversation"]);
  } finally {
    await context.close();
  }
});
