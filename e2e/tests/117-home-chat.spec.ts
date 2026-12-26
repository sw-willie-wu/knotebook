import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { ADMIN, loginAs } from "./helpers.js";
import { RUN, apiCreateNote, createAccount, openAs, waitForNoteTitle, type Account } from "./knowledge-helpers.js";

/**
 * Starting conversations and adding references from the chat entry points (#731): the sidebar's New conversation button, the
 * phone's floating one, and the + menu in the question box. Nothing here asks a question, so the model only has to pass the chat
 * check (the `/chat` stub of e2e/stubs/ai-stub.mjs). Chat is a site-wide switch and later specs count six sidebar tabs, so
 * `afterAll` puts the switch back and disables the provider made here.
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
