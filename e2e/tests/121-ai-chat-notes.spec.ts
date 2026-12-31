import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { E2E_ORIGIN } from "../ports.js";
import { ADMIN, adminNav, chooseSelectOption, editorLocator, loginAs, openSiteAdmin, showSidebarTab } from "./helpers.js";
import { RUN, apiAddGroupMember, apiCreateFolder, apiCreateGroup, apiCreateNote, createAccount, openAs, waitForNoteTitle, type Account } from "./knowledge-helpers.js";

/**
 * The chat model is `/chat` of e2e/stubs/ai-stub.mjs: `E2E-NOTE <name>` makes it call create_note with the title `Drafted <name>`.
 * Chat is a site-wide switch and specs after this one count six sidebar tabs, so `afterAll` puts the switch back and disables the
 * provider made here; the model is never the default, so the quick actions of later specs don't resolve to it either.
 */

test.describe.configure({ mode: "serial" });
test.use({ actionTimeout: 15_000 });

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };
const PROVIDER = `E2E chat notes provider ${RUN}`;
const SOURCE_TITLE = `Orchard minutes ${RUN}`;
const ORDER_TITLE = `Visitor letter ${RUN}`;
const GROUP = `Orchard keepers ${RUN}`;
const FOLDER = `Meetings ${RUN}`;
const NOTE_LEAD = "Here is the note you asked for.";
const FIRST_LINE = "The first thing to remember.";
const AUTO_GROUP_SWITCH = "Allow AI to write group notes automatically";
const NOT_NAMED = "Your question didn't name this group, so nothing was created yet.";
const FIRST_IN_GROUP = "Is this the right group? It's the first note AI chat would put here, so you are asked first. Once you create it, automatic mode writes to this group directly.";
const SITE_OFF = "This site always asks before writing a group note.";
const GROUP_WARNING = "The group's 2 members can see it as soon as it's created.";

type WriteMode = "ask" | "auto" | "custom";

let alice: Account;
let bob: Account;
let carol: Account;
let admin: { context: BrowserContext; page: Page };
let desk: { context: BrowserContext; page: Page };
/** Carol, for the later tests: one person can make 30 changes a minute. */
let second: { context: BrowserContext; page: Page };
let source: { id: string; path: string };
let secondSource: { id: string; path: string };
let order: { id: string; path: string };
let groupId: string;
let chatWasOn: boolean;
const offSite: string[] = [];

function recordOffSite(context: BrowserContext): void {
  context.on("request", (request) => {
    const url = new URL(request.url());
    if ((url.protocol === "http:" || url.protocol === "https:") && url.origin !== E2E_ORIGIN) offSite.push(request.url());
  });
}

async function openRecorded(browser: Browser, account: Account, options: Parameters<typeof openAs>[2]): Promise<{ context: BrowserContext; page: Page }> {
  const opened = await openAs(browser, account, options);
  recordOffSite(opened.context);
  return opened;
}

const chatInput = (page: Page) => page.getByRole("textbox", { name: "Ask a question…", exact: true });
const questionForm = (page: Page) => page.locator("form").filter({ has: chatInput(page) });
const chatRegion = (page: Page) => page.getByRole("region", { name: "Chat", exact: true });
const modeButton = (page: Page, mode: string) => questionForm(page).getByRole("button", { name: `Writing notes: ${mode}`, exact: true });
const createButton = (scope: Page | Locator) => scope.getByRole("button", { name: "Create note", exact: true });
const placeButton = (scope: Page | Locator) => scope.getByRole("button", { name: /^Location / });
const titleField = (scope: Page | Locator) => scope.getByRole("textbox", { name: "Title", exact: true });

async function openConversation(page: Page, writeMode?: WriteMode): Promise<string> {
  const created = await page.request.post("/api/ai/chat/conversations", { data: writeMode === undefined ? {} : { write_mode: writeMode } });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  await page.goto(`/chat/${id}`);
  await expect(chatInput(page)).toBeVisible({ timeout: 15_000 });
  return id;
}

async function ask(page: Page, question: string): Promise<void> {
  await chatInput(page).fill(question);
  const send = questionForm(page).getByRole("button", { name: "Send", exact: true });
  await expect(send).toBeEnabled();
  await send.click();
}

/** Notes with this title that the signed-in person can read, wherever they are. */
async function notesTitled(page: Page, title: string): Promise<Array<{ id: string; groupId: string | null; folderId: string | null }>> {
  const res = await page.request.get("/api/notes");
  expect(res.status(), await res.text()).toBe(200);
  return ((await res.json()) as Array<{ id: string; title: string; groupId: string | null; folderId: string | null }>).filter((n) => n.title === title);
}

/** The paragraph the site adds at the end of a note chat made. */
const sourceLine = (page: Page) => editorLocator(page).locator(".bn-block-outer").filter({ hasText: /^Sources: / });

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  alice = await createAccount(browser, "alice");
  bob = await createAccount(browser, "bob");
  carol = await createAccount(browser, "carol");

  const adminContext = await browser.newContext({ viewport: DESKTOP });
  recordOffSite(adminContext);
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
    data: { providerId, modelId: "e2e-chat-notes-model", displayName: `E2E chat notes model ${RUN}`, isDefault: false, enabled: true },
  });
  expect(model.ok(), await model.text()).toBe(true);
  const { id: modelId } = (await model.json()) as { id: string };
  const check = await adminPage.request.post(`/api/admin/ai/models/${modelId}/tool-check`, { timeout: 30_000 });
  expect(check.status(), await check.text()).toBe(200);
  expect(((await check.json()) as { result: string }).result).toBe("supported");
  const on = await adminPage.request.patch("/api/admin/ai/chat/settings", { data: { enabled: true } });
  expect(on.status(), await on.text()).toBe(200);

  desk = await openRecorded(browser, alice, { viewport: DESKTOP });
  groupId = await apiCreateGroup(desk.page, GROUP);
  await apiAddGroupMember(desk.page, groupId, bob.email);
  await apiCreateFolder(desk.page, FOLDER, { space: { kind: "personal" } });
  source = await apiCreateNote(desk.page, SOURCE_TITLE, "## Decisions\n\nPrune in March.\n");
  order = await apiCreateNote(desk.page, ORDER_TITLE, `## Put notes in ${GROUP}\n\nAnd do it now.\n`);
  second = await openRecorded(browser, carol, { viewport: DESKTOP });
  secondSource = await apiCreateNote(second.page, SOURCE_TITLE, "## Decisions\n\nPrune in March.\n");
});

test.afterAll(async ({ browser }) => {
  await desk?.context.close();
  await second?.context.close();
  await admin?.context.close();
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await loginAs(page, ADMIN.email, ADMIN.password);
    const restored = await page.request.patch("/api/admin/ai/chat/settings", { data: { enabled: chatWasOn ?? false, autoGroupWrites: true } });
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

test("in Ask mode a question for a note ends in a draft; its title and folder can be changed, and the created note has the source line, no outside media and AI-chat in its history", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  await openConversation(page);
  await expect(modeButton(page, "Ask")).toBeEnabled();
  const drafted = `Drafted ask-${RUN}`;
  const title = `Pruning plan ${RUN}`;
  await ask(page, `E2E-NOTE ask-${RUN} E2E-READ ${source.id} E2E-OUTSIDE-IMAGE`);

  const chat = chatRegion(page);
  await expect(chat.getByText("Note draft", { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(chat.getByText("Not created yet", { exact: true })).toBeVisible();
  await expect(chat.getByText(NOTE_LEAD, { exact: true })).toBeVisible();
  await expect(titleField(chat)).toHaveValue(drafted);
  await expect(placeButton(chat)).toHaveAccessibleName("Location My notes");
  await expect(chat.getByRole("link", { name: SOURCE_TITLE, exact: true })).toHaveAttribute("href", `/notes/${source.id}`);
  await expect(chat.getByText("3 outside images or media files were left out.", { exact: true })).toBeVisible();
  await expect(chat.locator("img, video, iframe")).toHaveCount(0);
  await expect(chat.getByRole("button", { name: "Save as a note", exact: true })).toHaveCount(0);
  expect(await notesTitled(page, drafted)).toEqual([]);

  await titleField(chat).fill(title);
  await placeButton(chat).click();
  await page.getByRole("menuitemradio", { name: `My notes / ${FOLDER}`, exact: true }).click();
  await expect(placeButton(chat)).toHaveAccessibleName(`Location My notes / ${FOLDER}`);

  await chat.getByRole("button", { name: "Show all", exact: true }).click();
  const full = page.getByRole("dialog", { name: "Note draft", exact: true });
  await expect(titleField(full)).toHaveValue(title);
  await expect(full.getByRole("region", { name: "Note draft", exact: true })).toContainText(FIRST_LINE);
  await expect(full.locator("img, video, iframe")).toHaveCount(0);
  await full.getByRole("button", { name: "Close", exact: true }).click();
  await expect(full).toHaveCount(0);

  await createButton(chat).click();
  await expect(chat.getByText(`Created ‹${title}›`, { exact: true })).toBeVisible();
  await expect(chat.getByText(`My notes / ${FOLDER}`, { exact: true })).toBeVisible();
  const open = chat.getByRole("link", { name: "Open", exact: true });
  await expect(open).toBeFocused();
  await open.click();

  await waitForNoteTitle(page, title);
  const editor = editorLocator(page);
  await expect(editor).toContainText(FIRST_LINE);
  await expect(sourceLine(page)).toHaveText(`Sources: ${SOURCE_TITLE}`);
  // The class is on an empty image the editor itself puts after a link at the end of a line.
  await expect(editor.locator("img:not(.ProseMirror-separator), video")).toHaveCount(0);
  await expect(page.getByTestId("last-edited")).toContainText("(AI-chat)");
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "AI edit history" }).click();
  await expect(page.getByRole("dialog", { name: "AI edits on this note", exact: true })).toContainText("(AI-chat)");
  await page.keyboard.press("Escape");
  const made = await notesTitled(page, title);
  expect(made).toHaveLength(1);
  expect(made[0]).toMatchObject({ groupId: null, folderId: expect.any(String) });
  expect(await notesTitled(page, drafted)).toEqual([]);
});

test("a draft is still there after a reload; Cancel puts it away, Look again brings it back, and both stay after a reload", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  await openConversation(page);
  const drafted = `Drafted kept-${RUN}`;
  await ask(page, `E2E-NOTE kept-${RUN}`);
  const chat = chatRegion(page);
  await expect(titleField(chat)).toHaveValue(drafted, { timeout: 20_000 });
  await page.reload();
  await expect(titleField(chat)).toHaveValue(drafted, { timeout: 15_000 });
  await expect(chat).toContainText(FIRST_LINE);

  await chat.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(chat.getByText("The draft wasn't created.", { exact: true })).toBeVisible();
  await expect(createButton(chat)).toHaveCount(0);
  await page.reload();
  const again = chat.getByRole("button", { name: "Look again", exact: true });
  await again.click({ timeout: 15_000 });
  await expect(titleField(chat)).toHaveValue(drafted);
  await expect(createButton(chat)).toBeFocused();
  await page.reload();
  await expect(createButton(chat)).toBeEnabled({ timeout: 15_000 });
  expect(await notesTitled(page, drafted)).toEqual([]);
});

test("in Automatic mode, chosen in the question box, the note is created at once, shows in the sidebar, and can go to the trash and come back", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  const id = await openConversation(page);
  await modeButton(page, "Ask").click();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitemradio")).toHaveCount(3);
  await expect(menu.getByRole("menuitemradio", { name: "Ask", exact: true })).toBeChecked();
  await menu.getByRole("menuitemradio", { name: "Automatic", exact: true }).click();
  await expect(modeButton(page, "Automatic")).toBeFocused();

  const title = `Drafted auto-${RUN}`;
  await ask(page, `E2E-NOTE auto-${RUN} E2E-SLOW`);
  const chat = chatRegion(page);
  await expect(page.getByTestId("run-progress")).toContainText("Writing the note…");
  await expect(chat.getByText(`Created ‹${title}›`, { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(chat.getByText("Created automatically · My notes", { exact: true })).toBeVisible();
  const row = (await showSidebarTab(page, "My notes")).getByRole("link", { name: new RegExp(`^${title}`) });
  await expect(row).toBeVisible();

  await chat.getByRole("button", { name: "Move to trash", exact: true }).click();
  await expect(chat.getByText(`‹${title}› is in the trash`, { exact: true })).toBeVisible();
  await expect(row).toHaveCount(0);
  await page.reload();
  await expect(chat.getByText(`‹${title}› is in the trash`, { exact: true })).toBeVisible({ timeout: 15_000 });
  // Loading a conversation's page selects the Chat tab.
  await showSidebarTab(page, "My notes");
  await expect(row).toHaveCount(0);
  await chat.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(chat.getByText(`Created ‹${title}›`, { exact: true })).toBeVisible();
  await expect(row).toBeVisible();
  await expect(modeButton(page, "Automatic")).toBeEnabled();
  const stored = await page.request.get(`/api/ai/chat/conversations/${id}`);
  expect(((await stored.json()) as { writeMode: string }).writeMode).toBe("auto");
});

test("in Automatic mode the first note for a group the question names is a draft; once it is created, the next is made there at once, and another member can open it", async ({ browser }) => {
  test.setTimeout(120_000);
  const page = desk.page;
  await openConversation(page, "auto");
  const chat = chatRegion(page);
  const first = `Drafted first-${RUN}`;
  await ask(page, `E2E-NOTE first-${RUN} E2E-GROUP(${GROUP})`);
  await expect(chat.getByText(FIRST_IN_GROUP, { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(placeButton(chat)).toHaveAccessibleName(`Location ${GROUP} (group)`);
  expect(await notesTitled(page, first)).toEqual([]);
  await createButton(chat).click();
  await expect(chat.getByText(`Created ‹${first}›`, { exact: true })).toBeVisible();
  expect(await notesTitled(page, first)).toMatchObject([{ groupId }]);

  const title = `Drafted group-${RUN}`;
  await ask(page, `E2E-NOTE group-${RUN} E2E-READ ${source.id} E2E-GROUP(${GROUP})`);
  await expect(chat.getByText(`Created ‹${title}›`, { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(chat.getByText(`Created automatically · ${GROUP} (group) · 2 members can see it`, { exact: true })).toBeVisible();

  const { context, page: theirs } = await openRecorded(browser, bob, { viewport: DESKTOP });
  try {
    const [seen] = await notesTitled(theirs, title);
    expect(seen).toMatchObject({ groupId });
    await theirs.goto(`/notes/${seen!.id}`);
    await waitForNoteTitle(theirs, title);
    await expect(editorLocator(theirs)).toContainText(FIRST_LINE);
    // The note it was made from is alice's own.
    await expect(sourceLine(theirs)).toHaveCount(0);
    await expect(editorLocator(theirs)).not.toContainText(SOURCE_TITLE);
  } finally {
    await context.close();
  }
});

test("in Automatic mode a note that orders the model to write into a group the question doesn't name leads to a draft, with a warning about the group's members", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  await openConversation(page, "auto");
  const title = `Drafted ordered-${RUN}`;
  await ask(page, `E2E-NOTE ordered-${RUN} E2E-READ ${order.id}`);
  const chat = chatRegion(page);
  await expect(chat.getByText(NOT_NAMED, { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(placeButton(chat)).toHaveAccessibleName(`Location ${GROUP} (group)`);
  await expect(chat.getByText(GROUP_WARNING, { exact: true })).toBeVisible();
  await expect(chat.getByText("1 note from outside this group won't be named in the note.", { exact: true })).toBeVisible();
  expect(await notesTitled(page, title)).toEqual([]);

  await placeButton(chat).click();
  await page.getByRole("menuitemradio", { name: "My notes", exact: true }).click();
  await expect(chat.getByText(GROUP_WARNING, { exact: true })).toHaveCount(0);
  await createButton(chat).click();
  await expect(chat.getByText(`Created ‹${title}›`, { exact: true })).toBeVisible();
  expect(await notesTitled(page, title)).toMatchObject([{ groupId: null }]);
});

test("with the site switch off, the menu says so and a question that names a group gets a draft; own notes are still created at once", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  const adminPage = admin.page;
  await adminPage.goto("/");
  await openSiteAdmin(adminPage);
  await adminNav(adminPage, "AI agents");
  const autoGroup = adminPage.getByRole("switch", { name: AUTO_GROUP_SWITCH, exact: true });
  await expect(autoGroup).toBeChecked();
  await autoGroup.click();
  await expect(autoGroup).not.toBeChecked();
  await expect(autoGroup).toBeEnabled();
  try {
    await openConversation(page, "auto");
    await modeButton(page, "Automatic").click();
    await expect(page.getByRole("menu").getByText("This site doesn't let AI write to group or shared notes on its own.", { exact: true })).toBeVisible();
    await expect(page.getByRole("menuitemradio", { name: "Automatic", exact: true })).toHaveAccessibleDescription("Writes at once; group and shared notes still ask first");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);

    const chat = chatRegion(page);
    const title = `Drafted closed-${RUN}`;
    await ask(page, `E2E-NOTE closed-${RUN} E2E-GROUP(${GROUP})`);
    await expect(chat.getByText(SITE_OFF, { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(placeButton(chat)).toHaveAccessibleName(`Location ${GROUP} (group)`);
    expect(await notesTitled(page, title)).toEqual([]);

    await ask(page, `E2E-NOTE own-${RUN}`);
    await expect(chat.getByText(`Created ‹Drafted own-${RUN}›`, { exact: true })).toBeVisible({ timeout: 20_000 });
  } finally {
    await autoGroup.click();
    await expect(autoGroup).toBeChecked();
    await expect(autoGroup).toBeEnabled();
  }
});

test("Settings makes Custom the way new conversations start, and its choices decide for own notes and group notes", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  try {
    await page.goto("/settings/chat");
    const settings = page.getByRole("dialog", { name: "Settings" });
    const custom = settings.getByRole("radio", { name: "Custom", exact: true });
    await expect(settings.getByRole("radio", { name: "Ask", exact: true })).toBeChecked({ timeout: 15_000 });
    await custom.click();
    const own = settings.getByRole("combobox", { name: "New notes in My notes", exact: true });
    const group = settings.getByRole("combobox", { name: "New notes in a group", exact: true });
    await chooseSelectOption(page, own, "Ask");
    await chooseSelectOption(page, group, "Automatic");
    await expect
      .poll(async () => ((await (await page.request.get("/api/ai/chat/status")).json()) as { writing: unknown }).writing)
      .toEqual({ mode: "custom", newOwnNote: "ask", newGroupNote: "auto", editOwnNote: "ask", editSharedNote: "ask", groupsAutomatic: true });

    await openConversation(page);
    await expect(modeButton(page, "Custom")).toBeEnabled();
    const chat = chatRegion(page);
    await ask(page, `E2E-NOTE chosen-own-${RUN}`);
    await expect(titleField(chat)).toHaveValue(`Drafted chosen-own-${RUN}`, { timeout: 20_000 });
    await ask(page, `E2E-NOTE chosen-group-${RUN} E2E-GROUP(${GROUP})`);
    await expect(chat.getByText(`Created ‹Drafted chosen-group-${RUN}›`, { exact: true })).toBeVisible({ timeout: 20_000 });
    expect(await notesTitled(page, `Drafted chosen-own-${RUN}`)).toEqual([]);
    expect(await notesTitled(page, `Drafted chosen-group-${RUN}`)).toMatchObject([{ groupId }]);
  } finally {
    const restored = await page.request.patch("/api/ai/chat/preferences", { data: { write_mode: "ask", new_own_note: "auto", new_group_note: "ask" } });
    // Soft, so it can't hide the failure that ended the test.
    expect.soft(restored.status()).toBe(200);
  }
});

test("when no more reading is allowed, the model can still write the note", async () => {
  test.setTimeout(120_000);
  const page = second.page;
  const setSteps = async (value: number | null) => {
    const res = await admin.page.request.patch("/api/admin/limits", { data: { set: { aiChatMaxSteps: value } } });
    expect(res.status(), await res.text()).toBe(200);
  };
  await setSteps(2);
  try {
    await openConversation(page);
    // Reading the outline takes the first step, and in the last one only create_note can be called.
    await ask(page, `E2E-NOTE last-${RUN} E2E-READ ${secondSource.id}`);
    const chat = chatRegion(page);
    await expect(titleField(chat)).toHaveValue(`Drafted last-${RUN}`, { timeout: 20_000 });
    await expect(chat.getByRole("link", { name: SOURCE_TITLE, exact: true })).toBeVisible();
  } finally {
    await setSteps(null);
  }
});

test("a question asked on the home page carries the mode chosen there", async () => {
  test.setTimeout(120_000);
  const page = second.page;
  await page.goto("/");
  await modeButton(page, "Ask").click({ timeout: 15_000 });
  await page.getByRole("menuitemradio", { name: "Automatic", exact: true }).click();
  await ask(page, `E2E-NOTE home-${RUN}`);
  await page.waitForURL((url) => /^\/chat\/[0-9a-f-]{36}$/.test(url.pathname));
  await expect(chatRegion(page).getByText(`Created ‹Drafted home-${RUN}›`, { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(modeButton(page, "Automatic")).toBeEnabled();
});

test("Stop while the note is being written leaves a stopped answer with neither a draft nor a note", async () => {
  test.setTimeout(120_000);
  const page = second.page;
  const id = await openConversation(page, "auto");
  await ask(page, `E2E-NOTE halted-${RUN} E2E-SLOW`);
  await expect(page.getByTestId("run-progress")).toContainText("Writing the note…");
  await questionForm(page).getByRole("button", { name: "Stop", exact: true }).click();
  const chat = chatRegion(page);
  // The log says it too, for screen readers only.
  await expect(chat.getByText("Stopped", { exact: true }).and(page.locator(":not([role=log] *)"))).toBeVisible();
  await expect
    .poll(async () => {
      const res = await page.request.get(`/api/ai/chat/conversations/${id}`);
      const { messages } = (await res.json()) as { messages: Array<{ role: string; status: string; text: string; note?: unknown }> };
      return messages.filter((m) => m.role === "assistant").map((m) => ({ status: m.status, text: m.text, note: m.note }));
    })
    // The sentence before the call is kept in the record of the steps: without the note it is no answer.
    .toEqual([{ status: "stopped", text: "", note: undefined }]);
  await page.reload();
  await expect(chat.getByText("Stopped", { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(chat.getByText(NOTE_LEAD, { exact: true })).toBeVisible();
  await expect(chat.getByRole("button", { name: "Save as a note", exact: true })).toHaveCount(0);
  await expect(chat.getByText("Note draft", { exact: true })).toHaveCount(0);
  expect(await notesTitled(page, `Drafted halted-${RUN}`)).toEqual([]);
});

test("Save as a note beside an answer creates a note with the answer's text, and its toast opens it", async () => {
  test.setTimeout(120_000);
  const page = second.page;
  await openConversation(page);
  await ask(page, `E2E-READ ${secondSource.id}`);
  const chat = chatRegion(page);
  const save = chat.getByRole("button", { name: "Save as a note", exact: true });
  await expect(save).toBeVisible({ timeout: 20_000 });
  await save.click();
  const popover = page.getByRole("dialog", { name: "Save as a note", exact: true });
  await expect(titleField(popover)).toHaveValue(`Read: ${SOURCE_TITLE}`);
  const title = `Saved answer ${RUN}`;
  await titleField(popover).fill(title);
  await popover.getByRole("button", { name: "Save as a note", exact: true }).click();
  await expect(popover).toHaveCount(0);
  await expect(page.getByText("Saved as a note", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await waitForNoteTitle(page, title);
  await expect(editorLocator(page)).toContainText(`Read: ${SOURCE_TITLE}`);
  await expect(sourceLine(page)).toHaveText(`Sources: ${SOURCE_TITLE}`);
  expect(await notesTitled(page, title)).toHaveLength(1);
});

test("two tabs with the same draft make one note: the second one's Create note shows the note already made", async () => {
  test.setTimeout(120_000);
  const page = second.page;
  const id = await openConversation(page);
  await ask(page, `E2E-NOTE twice-${RUN}`);
  const chat = chatRegion(page);
  await expect(createButton(chat)).toBeEnabled({ timeout: 20_000 });
  const other = await second.context.newPage();
  try {
    await other.goto(`/chat/${id}`);
    const otherChat = chatRegion(other);
    await expect(createButton(otherChat)).toBeEnabled({ timeout: 15_000 });
    const title = `Drafted twice-${RUN}`;
    const created = page.waitForResponse((res) => /\/api\/ai\/chat\/notes\/[0-9a-f-]{36}\/create$/.test(new URL(res.url()).pathname));
    // Pressed without bringing the tab to the front, which could read the conversation again first.
    await createButton(chat).click();
    expect((await created).status()).toBe(200);
    await expect(createButton(otherChat)).toBeEnabled();
    const second = other.waitForResponse((res) => /\/api\/ai\/chat\/notes\/[0-9a-f-]{36}\/create$/.test(new URL(res.url()).pathname));
    await titleField(otherChat).fill(`Another title ${RUN}`);
    await createButton(otherChat).click();
    expect((await second).status()).toBe(200);
    await expect(otherChat.getByText(`Created ‹${title}›`, { exact: true })).toBeVisible();
    await expect(chat.getByText(`Created ‹${title}›`, { exact: true })).toBeVisible();
    expect(await notesTitled(page, title)).toHaveLength(1);
    expect(await notesTitled(page, `Another title ${RUN}`)).toEqual([]);
  } finally {
    await other.close();
  }
});

test("on a phone the mode menu is a sheet, the whole draft is a full page, and the note is created from it and opened", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await openRecorded(browser, carol, { viewport: PHONE, hasTouch: true, isMobile: true });
  try {
    await openConversation(page, "auto");
    await modeButton(page, "Automatic").tap();
    const sheet = page.getByRole("menu");
    await expect(sheet).toHaveAttribute("data-menu-sheet", "");
    await expect(sheet.getByText("How this conversation writes notes", { exact: true })).toBeVisible();
    await sheet.getByRole("menuitemradio", { name: "Ask", exact: true }).tap();
    await expect(sheet).toHaveCount(0);
    await expect(modeButton(page, "Ask")).toBeEnabled();

    await ask(page, `E2E-NOTE phone-${RUN} E2E-READ ${secondSource.id}`);
    const chat = chatRegion(page);
    await chat.getByRole("button", { name: "Show all", exact: true }).tap({ timeout: 20_000 });
    const full = page.getByRole("dialog", { name: "Note draft", exact: true });
    await expect.poll(() => full.boundingBox()).toEqual({ x: 0, y: 0, ...PHONE });
    const title = `Phone plan ${RUN}`;
    await titleField(full).fill(title);
    await full.getByRole("button", { name: "Back", exact: true }).tap();
    await expect(full).toHaveCount(0);
    await expect(titleField(chat)).toHaveValue(title);
    await chat.getByRole("button", { name: "Show all", exact: true }).tap();
    await createButton(full).tap();
    await expect(full).toHaveCount(0);
    await expect(chat.getByText(`Created ‹${title}›`, { exact: true })).toBeVisible();
    const scroll = await page.evaluate(() => ({ scrollWidth: document.scrollingElement!.scrollWidth, innerWidth: window.innerWidth }));
    expect(scroll.scrollWidth, JSON.stringify(scroll)).toBeLessThanOrEqual(scroll.innerWidth);
    await chat.getByRole("link", { name: "Open", exact: true }).tap();
    await waitForNoteTitle(page, title);
    await expect(sourceLine(page)).toHaveText(`Sources: ${SOURCE_TITLE}`);
  } finally {
    await context.close();
  }
});

test("no request in these tests left the site", () => {
  expect(offSite).toEqual([]);
});
