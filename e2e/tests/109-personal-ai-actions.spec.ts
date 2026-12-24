import { randomUUID } from "node:crypto";
import { expect, request as pwRequest, test, type Browser, type Locator, type Page, type Request } from "@playwright/test";
import { E2E_ORIGIN } from "../ports.js";
import { ADMIN, adminNav, chooseSelectOption, editorLocator, loginAs, openSelectionAiBox, openSiteAdmin, waitForEditorSelection } from "./helpers.js";
import { PASSWORD, apiCreateNote, createAccount, openAs, openNote, waitForNoteTitle, type Account } from "./knowledge-helpers.js";

/**
 * #697: saved AI actions, managed in Settings → My AI actions and offered as a "My actions" row in the selection AI box.
 * A saved action runs as a typed instruction, so the request body must be exactly what a typed instruction sends.
 * Every test uses fresh accounts, so no test depends on another one's actions. The provider is created in beforeAll with
 * "Default model" ticked (same reason as 25-selection-ai-box: another spec's provider may point at `/slow`).
 */

const INSTRUCT_ACTION_ID = "58ef60fd-e99e-4f19-aa57-6fea5e652749";
const REWRITTEN_TEXT = "E2E rewritten text"; // FINAL_CONTENT of e2e/stubs/ai-stub.mjs
const PERSONAL_ACTIONS_PATH = "/api/ai/personal-actions";

const accounts: Account[] = [];

async function newAccount(browser: Browser, name: string): Promise<Account> {
  const account = await createAccount(browser, name);
  accounts.push(account);
  return account;
}

test.beforeAll(async ({ browser }) => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const providerName = `E2E Saved Actions Provider ${randomUUID().slice(0, 8)}`;
    await loginAs(page, ADMIN.email, ADMIN.password);
    await openSiteAdmin(page);
    await adminNav(page, "AI agents");
    await page.getByRole("button", { name: "Add provider", exact: true }).click();
    const providerDialog = page.getByRole("dialog", { name: "Add provider" });
    await providerDialog.locator("#ai-provider-name").fill(providerName);
    await chooseSelectOption(page, providerDialog.locator("#ai-provider-type"), "OpenAI-compatible");
    await providerDialog.locator("#ai-provider-base-url").fill("http://ai-stub:9500/fast");
    await providerDialog.getByRole("button", { name: "Create", exact: true }).click();
    await expect(providerDialog).not.toBeVisible();
    await page.getByRole("row", { name: `${providerName} details`, exact: true }).getByRole("button", { name: "Add model", exact: true }).click();
    const modelDialog = page.getByRole("dialog", { name: "Add model" });
    await modelDialog.getByLabel("Model ID", { exact: true }).fill("e2e-saved-actions-model");
    await modelDialog.getByLabel("Display name", { exact: true }).fill(`${providerName} model`);
    await modelDialog.getByLabel("Default model", { exact: true }).check();
    await modelDialog.getByRole("button", { name: "Create", exact: true }).click();
    await expect(modelDialog).not.toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page).toHaveURL(/\/$/);
  } finally {
    await context.close();
  }
});

// Leaves no saved actions behind on the shared stack, also after a test failed midway.
test.afterAll(async () => {
  for (const account of accounts.splice(0)) {
    const api = await pwRequest.newContext({ baseURL: E2E_ORIGIN });
    try {
      const login = await api.post("/api/auth/login", { data: { email: account.email, password: PASSWORD } });
      if (!login.ok()) continue;
      const list = await api.get(PERSONAL_ACTIONS_PATH);
      const { actions } = (await list.json()) as { actions: Array<{ id: string }> };
      for (const action of actions) await api.delete(`${PERSONAL_ACTIONS_PATH}/${action.id}`);
    } finally {
      await api.dispose();
    }
  }
});

async function apiCreateAction(page: Page, name: string, instruction: string): Promise<void> {
  const res = await page.request.post(PERSONAL_ACTIONS_PATH, { data: { name, instruction } });
  expect(res.status(), await res.text()).toBe(201);
}

function isAiRun(request: Request): boolean {
  return request.method() === "POST" && new URL(request.url()).pathname === "/api/ai";
}

/** The body a typed instruction sends for a whole-paragraph selection; the saved name must not be anywhere in it. */
function expectInstructBody(request: Request, instruction: string, name: string): void {
  const raw = request.postData() ?? "";
  const body = JSON.parse(raw) as Record<string, unknown>;
  expect(Object.keys(body).sort()).toEqual(["action_id", "instruction", "note_id", "text"]);
  expect(body.action_id).toBe(INSTRUCT_ACTION_ID);
  expect(body.instruction).toBe(instruction);
  expect(raw).not.toContain(name);
}

/**
 * A triple-click into an editor without focus can be cut short by ProseMirror's focus handler (it writes its older selection
 * back), which turns a whole-paragraph selection into a partial one and adds `focus` to the request. Focusing first avoids it.
 */
async function openBoxOnParagraph(page: Page, text: string): Promise<Locator> {
  await editorLocator(page).getByText(text, { exact: true }).click();
  await waitForEditorSelection(page);
  return openSelectionAiBox(page, text);
}

function personalRow(box: Locator): Locator {
  return box.getByRole("group", { name: "My actions", exact: true });
}

function chip(box: Locator, name: string): Locator {
  return personalRow(box).getByRole("button", { name, exact: true });
}

/** Direct children only, so the blocks of the in-note AI preview are not counted. */
async function noteBlocks(page: Page): Promise<string[]> {
  return editorLocator(page).evaluate((el) =>
    Array.from(el.querySelectorAll(":scope > .bn-block-group > .bn-block-outer")).map((b) => (b.textContent ?? "").trim()),
  );
}

async function openMyAiActions(page: Page, account: Account): Promise<Locator> {
  await page.getByRole("button", { name: account.displayName, exact: true }).click();
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("navigation", { name: "Settings" }).getByRole("link", { name: "My AI actions", exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/ai-actions$/);
  await expect(settings.getByText(/^\d+ of 20 saved$/)).toBeVisible({ timeout: 15_000 });
  return settings;
}

function actionsTable(settings: Locator): Locator {
  return settings.getByRole("table", { name: "My AI actions", exact: true });
}

async function rowNames(table: Locator): Promise<string[]> {
  return table.evaluate((el) =>
    Array.from(el.querySelectorAll(':scope > [role="row"][aria-labelledby]')).map(
      (row) => document.getElementById(row.getAttribute("aria-labelledby")!)?.textContent ?? "",
    ),
  );
}

async function closeSettings(page: Page, settings: Locator): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
}

test("a saved action runs like a typed instruction and its result is applied", async ({ browser }) => {
  test.setTimeout(120_000);
  const name = "改寫成週報格式";
  const instruction = "Rewrite this as a short weekly status report";
  const paragraph = "Draft paragraph for a saved action.";
  const alice = await newAccount(browser, "alice");
  const { context, page } = await openAs(browser, alice);
  try {
    const title = `E2E saved action run ${randomUUID().slice(0, 8)}`;
    const note = await apiCreateNote(page, title, paragraph);

    const settings = await openMyAiActions(page, alice);
    await settings.getByRole("button", { name: "Add action", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Add an AI action" });
    await dialog.getByRole("textbox", { name: "Name", exact: true }).fill(name);
    await dialog.getByRole("textbox", { name: "Instruction", exact: true }).fill(instruction);
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(actionsTable(settings).getByRole("row", { name, exact: true })).toBeVisible();
    await closeSettings(page, settings);

    await openNote(page, note, title);
    const box = await openBoxOnParagraph(page, paragraph);
    const saved = chip(box, name);
    await expect(saved).toHaveText(name, { timeout: 15_000 });
    expect(
      await box.evaluate((el) => {
        const close = el.querySelector('button[aria-label="Close"]');
        const row = el.querySelector('[role="group"][aria-label="My actions"]');
        return !!close && !!row && !!(close.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING);
      }),
    ).toBe(true);

    // Held until the streaming header has been checked: the stub answers at once.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let capture!: (request: Request) => void;
    const sent = new Promise<Request>((resolve) => (capture = resolve));
    await page.route("**/api/ai", async (route) => {
      capture(route.request());
      await held;
      await route.continue();
    });
    await saved.click();
    expectInstructBody(await sent, instruction, name);
    await expect(box.getByText("Generating…", { exact: true })).toBeVisible();
    await expect(box.getByText(name, { exact: true })).toBeVisible();
    release();

    await expect(page.getByTestId("selection-ai-preview")).toContainText(REWRITTEN_TEXT, { timeout: 15_000 });
    await box.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(box).toBeHidden();
    await expect.poll(() => noteBlocks(page)).toEqual([REWRITTEN_TEXT]);
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await context.close();
  }
});

test("renaming in settings shows the new name in the box and runs the new instruction", async ({ browser }) => {
  test.setTimeout(120_000);
  const oldName = "Tidy up";
  const newName = "Shorter version";
  const newInstruction = "Make it about half as long";
  const paragraph = "Paragraph for the renamed action.";
  const alice = await newAccount(browser, "alice");
  const { context, page } = await openAs(browser, alice);
  try {
    await apiCreateAction(page, oldName, "Fix the spelling and grammar");
    const title = `E2E saved action rename ${randomUUID().slice(0, 8)}`;
    const note = await apiCreateNote(page, title, paragraph);
    await openNote(page, note, title);
    let box = await openBoxOnParagraph(page, paragraph);
    await expect(chip(box, oldName)).toBeVisible({ timeout: 15_000 });
    await page.keyboard.press("Escape");
    await expect(box).toBeHidden();

    const settings = await openMyAiActions(page, alice);
    const table = actionsTable(settings);
    await table.getByRole("button", { name: `Edit ${oldName}`, exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Edit AI action" });
    await expect(dialog.getByRole("textbox", { name: "Name", exact: true })).toHaveValue(oldName);
    await dialog.getByRole("textbox", { name: "Name", exact: true }).fill(newName);
    await dialog.getByRole("textbox", { name: "Instruction", exact: true }).fill(newInstruction);
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(table.getByRole("row", { name: newName, exact: true })).toContainText(newInstruction);
    await expect(table.getByRole("row", { name: oldName, exact: true })).toHaveCount(0);
    await closeSettings(page, settings);
    await waitForNoteTitle(page, title);

    box = await openBoxOnParagraph(page, paragraph);
    await expect(personalRow(box).getByRole("button")).toHaveText([newName], { timeout: 15_000 });
    await expect(box.getByText(oldName)).toHaveCount(0);
    const sent = page.waitForRequest(isAiRun);
    await chip(box, newName).click();
    expectInstructBody(await sent, newInstruction, newName);
    await expect(page.getByTestId("selection-ai-preview")).toContainText(REWRITTEN_TEXT, { timeout: 15_000 });
  } finally {
    await context.close();
  }
});

test("deleting in settings asks first, removes the row, and removes the chip", async ({ browser }) => {
  test.setTimeout(120_000);
  const paragraph = "Paragraph for the deleted action.";
  const alice = await newAccount(browser, "alice");
  const { context, page } = await openAs(browser, alice);
  try {
    await apiCreateAction(page, "Keep me", "Translate it into French");
    await apiCreateAction(page, "Delete me", "Translate it into German");
    const title = `E2E saved action delete ${randomUUID().slice(0, 8)}`;
    const note = await apiCreateNote(page, title, paragraph);
    await openNote(page, note, title);
    let box = await openBoxOnParagraph(page, paragraph);
    await expect(personalRow(box).getByRole("button")).toHaveText(["Keep me", "Delete me"], { timeout: 15_000 });
    await page.keyboard.press("Escape");
    await expect(box).toBeHidden();

    const settings = await openMyAiActions(page, alice);
    const table = actionsTable(settings);
    await table.getByRole("button", { name: "Delete Delete me", exact: true }).click();
    const confirm = page.getByRole("dialog", { name: "Delete this action?" });
    await expect(confirm).toContainText("“Delete me” will be removed from your AI box.");
    await confirm.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(confirm).toBeHidden();
    await expect(table.getByRole("row", { name: "Delete me", exact: true })).toHaveCount(0);
    await expect(table.getByRole("row", { name: "Keep me", exact: true })).toBeVisible();
    await expect(settings.getByText("1 of 20 saved", { exact: true })).toBeVisible();
    await closeSettings(page, settings);
    await waitForNoteTitle(page, title);

    box = await openBoxOnParagraph(page, paragraph);
    await expect(personalRow(box).getByRole("button")).toHaveText(["Keep me"], { timeout: 15_000 });
  } finally {
    await context.close();
  }
});

test("a typed instruction can be saved from its result, the result still applies, and the saved action runs it again", async ({ browser }) => {
  test.setTimeout(120_000);
  const typed = "Turn this into three bullet points";
  const name = "Make a list";
  const paragraph = "Paragraph for a typed instruction.";
  const alice = await newAccount(browser, "alice");
  const { context, page } = await openAs(browser, alice);
  const creates: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === PERSONAL_ACTIONS_PATH) creates.push(r.postData() ?? "");
  });
  try {
    const title = `E2E saved action from result ${randomUUID().slice(0, 8)}`;
    const note = await apiCreateNote(page, title, paragraph);
    await openNote(page, note, title);
    let box = await openBoxOnParagraph(page, paragraph);
    const input = box.getByRole("textbox", { name: "Instruction for the selected text" });
    await input.fill(typed);
    const firstSent = page.waitForRequest(isAiRun);
    await input.press("Enter");
    const first = await firstSent;
    await expect(page.getByTestId("selection-ai-preview")).toContainText(REWRITTEN_TEXT, { timeout: 15_000 });

    const save = box.getByRole("button", { name: "Save as my action", exact: true });
    await save.click();
    const dialog = page.getByRole("dialog", { name: "Save as my AI action" });
    await expect(dialog.getByRole("textbox", { name: "Name", exact: true })).toBeFocused({ timeout: 15_000 });
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(box).toBeVisible();
    await expect(page.getByTestId("selection-ai-preview")).toContainText(REWRITTEN_TEXT);
    await expect(save).toBeVisible();

    await save.click();
    await expect(dialog.getByRole("group", { name: "Instruction", exact: true })).toHaveText(typed);
    await dialog.getByRole("textbox", { name: "Name", exact: true }).fill(name);
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog).toBeHidden();
    const savedButton = box.getByRole("button", { name: "Saved to my actions", exact: true });
    await expect(savedButton).toHaveAttribute("aria-disabled", "true");
    await expect(savedButton).toBeFocused();
    expect(creates).toHaveLength(1);
    expect(JSON.parse(creates[0]!)).toEqual({ name, instruction: (first.postDataJSON() as { instruction: string }).instruction });
    // A second press does nothing (checked over a short window: there is no state change to wait for).
    await page.keyboard.press("Enter");
    await page.waitForTimeout(500);
    await expect(dialog).toHaveCount(0);
    expect(creates).toHaveLength(1);

    const apply = box.getByRole("button", { name: "Apply", exact: true });
    await expect(apply).toBeEnabled();
    await apply.click();
    await expect(box).toBeHidden();
    await expect.poll(() => noteBlocks(page)).toEqual([REWRITTEN_TEXT]);

    box = await openBoxOnParagraph(page, REWRITTEN_TEXT);
    await expect(chip(box, name)).toHaveText(name, { timeout: 15_000 });
    const againSent = page.waitForRequest(isAiRun);
    await chip(box, name).click();
    const again = await againSent;
    expectInstructBody(again, typed, name);
    expect((again.postDataJSON() as { instruction: string }).instruction).toBe((first.postDataJSON() as { instruction: string }).instruction);
    await expect(page.getByTestId("selection-ai-preview")).toContainText(REWRITTEN_TEXT, { timeout: 15_000 });
    await box.getByRole("button", { name: "Discard", exact: true }).click();
    await expect(box).toBeHidden();

    const settings = await openMyAiActions(page, alice);
    await expect(actionsTable(settings).getByRole("row", { name, exact: true })).toContainText(typed);
  } finally {
    await context.close();
  }
});

test("settings: reordering, a name that differs only in letter case, and a reload", async ({ browser }) => {
  test.setTimeout(120_000);
  const paragraph = "Paragraph for the reordered actions.";
  const alice = await newAccount(browser, "alice");
  const { context, page } = await openAs(browser, alice);
  try {
    await apiCreateAction(page, "Weekly report", "Rewrite this as a weekly report");
    await apiCreateAction(page, "Fix grammar", "Fix the grammar");
    await apiCreateAction(page, "Summarize", "Summarize in two sentences");
    let settings = await openMyAiActions(page, alice);
    let table = actionsTable(settings);
    await expect.poll(() => rowNames(table)).toEqual(["Weekly report", "Fix grammar", "Summarize"]);

    await table.getByRole("button", { name: "Move down Weekly report", exact: true }).click();
    await expect.poll(() => rowNames(table)).toEqual(["Fix grammar", "Weekly report", "Summarize"]);
    await table.getByRole("button", { name: "Move up Summarize", exact: true }).click();
    await expect.poll(() => rowNames(table)).toEqual(["Fix grammar", "Summarize", "Weekly report"]);

    await settings.getByRole("button", { name: "Add action", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Add an AI action" });
    await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("WEEKLY REPORT");
    await dialog.getByRole("textbox", { name: "Instruction", exact: true }).fill("Something else");
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    await expect(dialog.getByRole("alert")).toHaveText("You already have a saved AI action with that name.");
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(settings.getByText("3 of 20 saved", { exact: true })).toBeVisible();

    await page.reload();
    settings = page.getByRole("dialog", { name: "Settings" });
    table = actionsTable(settings);
    await expect(table).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => rowNames(table)).toEqual(["Fix grammar", "Summarize", "Weekly report"]);
    await expect(table.getByRole("row", { name: "WEEKLY REPORT", exact: true })).toHaveCount(0);

    const title = `E2E saved action order ${randomUUID().slice(0, 8)}`;
    const note = await apiCreateNote(page, title, paragraph);
    await openNote(page, note, title);
    const box = await openBoxOnParagraph(page, paragraph);
    await expect(personalRow(box).getByRole("button")).toHaveText(["Fix grammar", "Summarize", "Weekly report"], { timeout: 15_000 });
  } finally {
    await context.close();
  }
});

test("after signing out and in as someone else on the same tab, the previous account's actions never show", async ({ browser }) => {
  test.setTimeout(150_000);
  const aliceAction = "Alice private digest";
  const bobAction = "Bob summary";
  const alice = await newAccount(browser, "alice");
  const bob = await newAccount(browser, "bob");
  const bobTitle = `E2E saved actions bob ${randomUUID().slice(0, 8)}`;
  const bobParagraph = "Bob's paragraph for the isolation check.";
  const setup = await openAs(browser, bob);
  try {
    await apiCreateAction(setup.page, bobAction, "Summarize for the team");
    await apiCreateNote(setup.page, bobTitle, bobParagraph);
  } finally {
    await setup.context.close();
  }

  const { context, page } = await openAs(browser, alice);
  try {
    await apiCreateAction(page, aliceAction, "Rewrite in a private tone");
    const title = `E2E saved actions alice ${randomUUID().slice(0, 8)}`;
    const paragraph = "Alice's paragraph for the isolation check.";
    const note = await apiCreateNote(page, title, paragraph);
    await openNote(page, note, title);
    const aliceBox = await openBoxOnParagraph(page, paragraph);
    await expect(chip(aliceBox, aliceAction)).toBeVisible({ timeout: 15_000 });
    await page.keyboard.press("Escape");
    await expect(aliceBox).toBeHidden();
    const aliceSettings = await openMyAiActions(page, alice);
    await expect(actionsTable(aliceSettings).getByRole("row", { name: aliceAction, exact: true })).toBeVisible();
    await closeSettings(page, aliceSettings);
    await waitForNoteTitle(page, title);

    await page.getByRole("button", { name: alice.displayName, exact: true }).click();
    await page.getByRole("menuitem", { name: "Log out", exact: true }).click();
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.locator("#login-email")).toBeVisible();
    expect(await page.evaluate((name) => document.body.innerHTML.includes(name), aliceAction)).toBe(false);
    // Records any moment the name enters the page, however briefly; the flag also proves the tab was never reloaded.
    await page.evaluate((name) => {
      const seen: string[] = [];
      (window as unknown as { __savedActionSeen: string[] }).__savedActionSeen = seen;
      new MutationObserver(() => {
        if (document.body.innerHTML.includes(name)) seen.push(location.pathname);
      }).observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
    }, aliceAction);

    // The next account's list is held back, so anything shown while it loads can only come from the cache.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const bobListRequested = page.waitForRequest((r) => r.method() === "GET" && new URL(r.url()).pathname === PERSONAL_ACTIONS_PATH);
    await page.route(`**${PERSONAL_ACTIONS_PATH}`, async (route) => {
      await held;
      await route.continue();
    });

    await page.locator("#login-email").fill(bob.email);
    await page.locator("#login-password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL((url) => url.pathname !== "/login", { timeout: 15_000 });
    await page.getByRole("complementary").getByRole("link", { name: new RegExp(`^${bobTitle}`) }).click();
    await waitForNoteTitle(page, bobTitle);
    await expect(editorLocator(page)).toBeVisible({ timeout: 15_000 });
    await bobListRequested;
    const box = await openBoxOnParagraph(page, bobParagraph);
    await expect(box.getByRole("textbox", { name: "Instruction for the selected text" })).toBeVisible();
    await expect(personalRow(box)).toHaveCount(0);

    const bobListLoaded = page.waitForResponse((r) => r.request().method() === "GET" && new URL(r.url()).pathname === PERSONAL_ACTIONS_PATH);
    release();
    await bobListLoaded;
    await expect(personalRow(box).getByRole("button")).toHaveText([bobAction], { timeout: 15_000 });
    await page.keyboard.press("Escape");
    await expect(box).toBeHidden();

    const bobSettings = await openMyAiActions(page, bob);
    await expect.poll(() => rowNames(actionsTable(bobSettings))).toEqual([bobAction]);
    await expect(page.getByText(aliceAction)).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __savedActionSeen?: string[] }).__savedActionSeen)).toEqual([]);
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await context.close();
  }
});

test("a read-only viewer and a public page show no My actions row and never ask for the list", async ({ browser }) => {
  test.setTimeout(150_000);
  const alice = await newAccount(browser, "alice");
  const bob = await newAccount(browser, "bob");
  const paragraph = "A paragraph that readers can select.";
  const owner = await openAs(browser, alice);
  const viewer = await openAs(browser, bob);
  const anonymous = await browser.newContext();
  try {
    await apiCreateAction(owner.page, "Alice digest", "Summarize for the team");
    await apiCreateAction(viewer.page, "Bob digest", "Summarize for me");
    const title = `E2E saved actions readers ${randomUUID().slice(0, 8)}`;
    const note = await apiCreateNote(owner.page, title, paragraph);
    const shared = await owner.page.request.put(`/api/notes/${note.id}/shares`, { data: { email: bob.email, role: "viewer" } });
    expect(shared.status(), await shared.text()).toBe(200);
    const published = await owner.page.request.put(`/api/notes/${note.id}/public-link`, { headers: { Origin: E2E_ORIGIN } });
    expect(published.status(), await published.text()).toBe(200);
    const { token } = (await published.json()) as { token: string };

    const viewerAsked: string[] = [];
    viewer.page.on("request", (r) => {
      if (new URL(r.url()).pathname.startsWith(PERSONAL_ACTIONS_PATH)) viewerAsked.push(`${r.method()} ${r.url()}`);
    });
    const siteActionsLoaded = viewer.page.waitForResponse((r) => new URL(r.url()).pathname === "/api/ai/actions");
    await viewer.page.goto(note.path);
    await expect(viewer.page.getByRole("heading", { level: 1, name: title, exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(viewer.page.getByRole("status").filter({ hasText: /^Read-only/ })).toBeVisible({ timeout: 15_000 });
    await siteActionsLoaded;
    await viewer.page.getByTestId("note-editor").getByText(paragraph, { exact: true }).selectText();
    await expect(viewer.page.getByRole("button", { name: "Comment", exact: true })).toBeVisible();
    await expect(viewer.page.getByRole("button", { name: "AI", exact: true })).toHaveCount(0);
    await expect(viewer.page.getByRole("group", { name: "My actions", exact: true })).toHaveCount(0);
    // Nothing to wait for: the request would follow the site actions list, which has already arrived.
    await viewer.page.waitForTimeout(500);
    expect(viewerAsked).toEqual([]);

    const reader = await anonymous.newPage();
    const readerAsked: string[] = [];
    reader.on("request", (r) => {
      if (new URL(r.url()).pathname.startsWith(PERSONAL_ACTIONS_PATH)) readerAsked.push(`${r.method()} ${r.url()}`);
    });
    await reader.goto(`/p/${token}`);
    await expect(reader.getByRole("heading", { level: 1, name: title })).toBeVisible({ timeout: 15_000 });
    await reader.getByText(paragraph, { exact: true }).selectText();
    await expect(reader.getByRole("button", { name: "AI", exact: true })).toHaveCount(0);
    await expect(reader.getByRole("group", { name: "My actions", exact: true })).toHaveCount(0);
    await reader.waitForTimeout(500);
    expect(readerAsked).toEqual([]);
  } finally {
    await anonymous.close();
    await viewer.context.close();
    await owner.context.close();
  }
});
