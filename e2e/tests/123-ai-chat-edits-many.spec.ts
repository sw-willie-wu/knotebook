import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { WAITING, applyButton, ask, chatInput, chatPanel, edit, noteText, place, places, suggestionBar, turnChatOn } from "./ai-chat-edit-helpers.js";
import { ADMIN, adminNav, editorLocator, loginAs, openSiteAdmin } from "./helpers.js";
import { RUN, apiAddGroupMember, apiCreateGroup, apiCreateNote, createAccount, openAs, waitForNoteTitle, type Account } from "./knowledge-helpers.js";

test.use({ actionTimeout: 15_000 });
test.describe.configure({ timeout: 120_000 });

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
const PRUNE = "Prune in March.";
const FENCE = "Paint the fence.";
const BODY = `## Plan\n\n${PRUNE}\n\nWater on Mondays.\n\n${FENCE}\n`;
const NOT_NAMED = "Your question didn't clearly name this note, so you decide first. To have it changed at once, put its full title in quotes.";
const SITE_OFF = "This site doesn't let AI write to group or shared notes on its own.";

interface Note {
  id: string;
  path: string;
  title: string;
}

let alice: Account;
let bob: Account;
let desk: { context: BrowserContext; page: Page };
let groupId: string;
let restoreChat: (() => Promise<void>) | undefined;
let made = 0;
const GROUP = `Orchard keepers ${RUN}`;

async function newNote(name: string, options: { groupId?: string; body?: string } = {}): Promise<Note> {
  made += 1;
  const title = `${name} ${RUN}-${made}`;
  const { body = BODY, ...place } = options;
  return { ...(await apiCreateNote(desk.page, title, body, place)), title };
}

const chatRegion = (page: Page): Locator => page.getByRole("region", { name: "Chat", exact: true });
/** The note's line in the list of changes, which is itself inside the list of messages. */
const rowOf = (page: Page, note: Note): Locator => chatRegion(page).getByRole("listitem").getByRole("listitem").filter({ hasText: note.title });

async function openConversation(page: Page, writeMode: "ask" | "auto"): Promise<string> {
  const created = await page.request.post("/api/ai/chat/conversations", { data: { write_mode: writeMode } });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  await page.goto(`/chat/${id}`);
  await expect(chatInput(page)).toBeVisible({ timeout: 15_000 });
  return id;
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  alice = await createAccount(browser, "alice");
  bob = await createAccount(browser, "bob");
  restoreChat = await turnChatOn(browser, "chat-edits-many");
  desk = await openAs(browser, alice, { viewport: DESKTOP });
  groupId = await apiCreateGroup(desk.page, GROUP);
  await apiAddGroupMember(desk.page, groupId, bob.email);
});

test.afterAll(async () => {
  await desk?.context.close();
  await restoreChat?.();
});

test("in Automatic mode one question changes two notes it names; each can be undone by itself, and Undo all takes back the rest", async () => {
  const { page } = desk;
  const own = await newNote("Pruning plan");
  const shared = await newNote("Fence plan", { groupId });
  await openConversation(page, "auto");
  await ask(page, `Change "${own.title}" and "${shared.title}" ${edit(own.id, PRUNE, "Prune in April.")} ${edit(own.id, FENCE, "Paint the gate.")} ${edit(shared.id, FENCE, "Paint the shed.")}`);
  const chat = chatRegion(page);
  await expect(chat.getByText("Changed 2 notes", { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(rowOf(page, own)).toContainText("My notes · 2 changes");
  await expect(rowOf(page, shared)).toContainText(`${GROUP} · 1 change`);
  expect(await noteText(page, own.id)).toBe(BODY.replace(PRUNE, "Prune in April.").replace(FENCE, "Paint the gate."));
  expect(await noteText(page, shared.id)).toBe(BODY.replace(FENCE, "Paint the shed."));

  await rowOf(page, own).getByRole("button", { name: "Undo", exact: true }).click();
  await expect(rowOf(page, own)).toContainText("Undone", { timeout: 15_000 });
  await expect(chat.getByText("Changed 1 note", { exact: true })).toBeVisible();
  await expect(rowOf(page, own).getByRole("button", { name: "Undo", exact: true })).toHaveCount(0);
  expect(await noteText(page, own.id)).toBe(BODY);
  expect(await noteText(page, shared.id)).toContain("Paint the shed.");

  await ask(page, `Change "${own.title}" ${edit(own.id, PRUNE, "Prune in May.")}`);
  await expect(chat.getByText("Applied automatically", { exact: true })).toBeVisible({ timeout: 20_000 });
  await chat.getByRole("button", { name: "Undo all", exact: true }).click();
  await expect(rowOf(page, shared)).toContainText("Undone", { timeout: 15_000 });
  await expect(chat.getByRole("button", { name: "Undo all", exact: true })).toHaveCount(0);
  expect(await noteText(page, shared.id)).toBe(BODY);
  expect(await noteText(page, own.id)).toContain("Prune in May.");

  await page.reload();
  await expect(rowOf(page, shared)).toContainText("Undone", { timeout: 15_000 });
  await expect(rowOf(page, own)).toContainText("Undone");
});

test("in Ask mode two notes are listed as waiting, and a title opens its note at the change with the conversation beside it", async () => {
  const { page } = desk;
  const one = await newNote("Bee log");
  const two = await newNote("Hive log");
  await openConversation(page, "ask");
  await ask(page, `${edit(one.id, PRUNE, "Prune in April.")} ${edit(two.id, PRUNE, "Prune in June.")} ${edit(two.id, FENCE, "")}`);
  const chat = chatRegion(page);
  await expect(chat.getByText("2 notes have changes waiting for you", { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(rowOf(page, one)).toContainText("1 waiting for you");
  await expect(rowOf(page, two)).toContainText("2 waiting for you");
  expect(await noteText(page, one.id)).toBe(BODY);
  expect(await noteText(page, two.id)).toBe(BODY);

  await rowOf(page, two).getByRole("link", { name: two.title, exact: true }).click();
  await waitForNoteTitle(page, two.title);
  await expect(chatPanel(page).getByText("2 notes have changes waiting for you", { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(places(page)).toHaveCount(2, { timeout: 15_000 });
  await suggestionBar(page, 2).getByRole("button", { name: "Cancel all", exact: true }).click();
  await expect(places(page)).toHaveCount(0);
  await expect(rowOf(page, two)).toContainText("Not applied");
  await expect(rowOf(page, one)).toContainText("1 waiting for you");
  expect(await noteText(page, two.id)).toBe(BODY);
});

test("in Automatic mode a note the question doesn't name waits, and a group's note named without quotes does too", async () => {
  const { page } = desk;
  const own = await newNote("Quiet orchard");
  const shared = await newNote("Loud orchard", { groupId });
  await openConversation(page, "auto");
  await ask(page, edit(own.id, PRUNE, "Prune in April."));
  const chat = chatRegion(page);
  await expect(chat.getByText(NOT_NAMED, { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(chat.getByText(WAITING, { exact: true })).toBeVisible();
  await ask(page, `Change ${shared.title} ${edit(shared.id, PRUNE, "Prune in April.")}`);
  await expect(chat.getByText(NOT_NAMED, { exact: true })).toHaveCount(2, { timeout: 20_000 });
  expect(await noteText(page, own.id)).toBe(BODY);
  expect(await noteText(page, shared.id)).toBe(BODY);
});

test("with the site switch off, a named group note waits while the person's own is changed at once", async ({ browser }) => {
  const { page } = desk;
  const own = await newNote("Own orchard");
  const shared = await newNote("Group orchard", { groupId });
  const adminContext = await browser.newContext({ viewport: DESKTOP });
  try {
    const adminPage = await adminContext.newPage();
    await loginAs(adminPage, ADMIN.email, ADMIN.password);
    await openSiteAdmin(adminPage);
    await adminNav(adminPage, "AI agents");
    const autoGroup = adminPage.getByRole("switch", { name: "Allow AI to write group notes automatically", exact: true });
    await expect(autoGroup).toBeChecked();
    await autoGroup.click();
    await expect(autoGroup).not.toBeChecked();
    await expect(autoGroup).toBeEnabled();

    await openConversation(page, "auto");
    await ask(page, `Change "${own.title}" and "${shared.title}" ${edit(own.id, PRUNE, "Prune in April.")} ${edit(shared.id, PRUNE, "Prune in April.")}`);
    const chat = chatRegion(page);
    await expect(chat.getByText("Changed 1 note", { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(chat.getByText("1 note has changes waiting for you", { exact: true })).toBeVisible();
    await expect(rowOf(page, shared).getByText(SITE_OFF, { exact: true })).toBeVisible();
    await expect(rowOf(page, own).getByText(SITE_OFF, { exact: true })).toHaveCount(0);
    expect(await noteText(page, shared.id)).toBe(BODY);
    expect(await noteText(page, own.id)).toContain("Prune in April.");
  } finally {
    const restored = await adminContext.request.patch("/api/admin/ai/chat/settings", { data: { autoGroupWrites: true } });
    // Soft, so it can't hide the failure that ended the test.
    expect.soft(restored.status()).toBe(200);
    await adminContext.close();
  }
});

test("on a phone the bar stays under the note's header while it steps through the changes, each can be decided there, and Chat goes back to the conversation", async ({ browser }) => {
  const filler = (from: number) => Array.from({ length: 20 }, (_, i) => `Row ${from + i} of the orchard has ten trees.`).join("\n\n");
  const note = await newNote("Long orchard", { body: `${PRUNE}\n\n${filler(1)}\n\nWater on Mondays.\n\n${filler(21)}\n\n${FENCE}\n` });
  const { context, page } = await openAs(browser, alice, { viewport: PHONE, hasTouch: true, isMobile: true });
  try {
    const conversation = await openConversation(page, "ask");
    await ask(page, `${edit(note.id, PRUNE, "Prune in April.")} ${edit(note.id, "Water on Mondays.", "Water on Fridays.")} ${edit(note.id, FENCE, "Paint the gate.")}`);
    await expect(chatRegion(page).getByText(WAITING, { exact: true })).toBeVisible({ timeout: 20_000 });
    await chatRegion(page).getByRole("link", { name: "Go to the change", exact: true }).tap();
    await waitForNoteTitle(page, note.title);
    const bar = suggestionBar(page, 3);
    await expect(bar.getByText("1/3", { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(chatPanel(page)).toHaveCount(0);

    for (const [i, text] of ["Friday", "gate"].entries()) {
      await bar.getByRole("button", { name: "Next change", exact: true }).tap();
      await expect(bar.getByText(`${i + 2}/3`, { exact: true })).toBeVisible();
      await expect(async () => {
        const barBox = (await bar.boundingBox())!;
        const box = (await place(page, text).boundingBox())!;
        expect(barBox.y, "the bar is on screen").toBeGreaterThanOrEqual(0);
        expect(barBox.y + barBox.height, "the bar is above the change").toBeLessThanOrEqual(box.y + 0.5);
        expect(box.y + box.height, "the change is on screen").toBeLessThanOrEqual(PHONE.height);
      }).toPass({ timeout: 10_000 });
    }
    // The round buttons float over the lower right corner: a tap has to reach the change's own button.
    await applyButton(place(page, "gate")).tap();
    await expect(places(page)).toHaveCount(2, { timeout: 15_000 });
    await expect(editorLocator(page).getByText("Paint the gate.", { exact: true })).toBeVisible();
    await suggestionBar(page, 2).getByRole("button", { name: "Apply all", exact: true }).tap();
    await expect(places(page)).toHaveCount(0, { timeout: 15_000 });
    const text = await noteText(page, note.id);
    for (const written of ["Prune in April.", "Water on Fridays.", "Paint the gate."]) expect(text).toContain(written);
    const scroll = await page.evaluate(() => ({ scrollWidth: document.scrollingElement!.scrollWidth, innerWidth: window.innerWidth }));
    expect(scroll.scrollWidth, JSON.stringify(scroll)).toBeLessThanOrEqual(scroll.innerWidth);

    await page.getByRole("link", { name: "Chat", exact: true }).tap();
    await page.waitForURL((url) => url.pathname === `/chat/${conversation}`);
    await expect(chatRegion(page).getByText("Applied", { exact: true })).toBeVisible();
  } finally {
    await context.close();
  }
});
