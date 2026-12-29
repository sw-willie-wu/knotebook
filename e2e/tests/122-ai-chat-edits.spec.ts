import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { EDIT_LEAD, STALE, WAITING, applyButton, ask, cancelButton, chatInput, chatPanel, chooseAutomatic, edit, noteText, place, places, suggestionBar, suggestionIds, turnChatOn } from "./ai-chat-edit-helpers.js";
import { MAIN_EDITOR_SELECTOR, clickEndOfParagraph, editorLocator } from "./helpers.js";
import { RUN, apiAddGroupMember, apiCreateGroup, apiCreateNote, createAccount, openAs, openNote, waitForNoteTitle, type Account } from "./knowledge-helpers.js";

test.use({ actionTimeout: 15_000 });
test.describe.configure({ timeout: 120_000 });

const DESKTOP = { width: 1440, height: 900 };
const PRUNE = "Prune in March.";
const WATER = "Water on Mondays.";
const FENCE = "Paint the fence.";
const CALL = "Call the beekeeper.";
const BODY = `## Plan\n\n${PRUNE}\n\n${WATER}\n\n${FENCE}\n\n${CALL}\n`;
const LADDERS = "Order new ladders.";
/** A rewrite, a deletion and an addition, in the order of the note. */
const threeEdits = (noteId: string) => [edit(noteId, PRUNE, "Prune in April."), edit(noteId, FENCE, ""), edit(noteId, "", LADDERS)].join(" ");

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

async function newNote(name: string, options: { groupId?: string } = {}): Promise<Note> {
  made += 1;
  const title = `${name} ${RUN}-${made}`;
  return { ...(await apiCreateNote(desk.page, title, BODY, options)), title };
}

async function openWithNewChat(page: Page, note: Note): Promise<Locator> {
  await openNote(page, note, note.title);
  await page.getByTestId("chat-bubble").click();
  const panel = chatPanel(page);
  await panel.getByRole("button", { name: "New chat", exact: true }).click();
  await expect(chatInput(panel)).toBeVisible();
  return panel;
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  alice = await createAccount(browser, "alice");
  bob = await createAccount(browser, "bob");
  restoreChat = await turnChatOn(browser, "chat-edits");
  desk = await openAs(browser, alice, { viewport: DESKTOP });
  groupId = await apiCreateGroup(desk.page, `Orchard keepers ${RUN}`);
  await apiAddGroupMember(desk.page, groupId, bob.email);
});

test.afterAll(async () => {
  await desk?.context.close();
  await restoreChat?.();
});

test("in Ask mode the changes wait in the note: one is applied, one cancelled, and the third is still there after the panel is closed and opened and after a reload", async () => {
  const { page } = desk;
  const note = await newNote("Orchard plan");
  const before = await noteText(page, note.id);
  const panel = await openWithNewChat(page, note);
  await ask(panel, threeEdits(note.id));
  await expect(panel.getByText(EDIT_LEAD, { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(panel.getByText(WAITING, { exact: true })).toBeVisible({ timeout: 20_000 });

  await expect(places(page)).toHaveCount(3);
  const bar = suggestionBar(page, 3);
  await expect(bar.getByText("1/3", { exact: true })).toBeVisible();
  await expect(places(page).nth(0)).toContainText("April");
  await expect(places(page).nth(1)).toContainText(FENCE);
  await expect(places(page).nth(2)).toContainText(LADDERS);
  await bar.getByRole("button", { name: "Next change", exact: true }).click();
  await expect(bar.getByText("2/3", { exact: true })).toBeVisible();
  await bar.getByRole("button", { name: "Previous change", exact: true }).click();
  await expect(bar.getByText("1/3", { exact: true })).toBeVisible();
  expect(await noteText(page, note.id)).toBe(before);

  await applyButton(places(page).nth(0)).click();
  await expect(places(page)).toHaveCount(2, { timeout: 15_000 });
  await expect(editorLocator(page).getByText("Prune in April.", { exact: true })).toBeVisible();
  await expect.poll(() => noteText(page, note.id)).toBe(before.replace(PRUNE, "Prune in April."));
  await expect(panel.getByText("1 applied, 2 waiting", { exact: true })).toBeVisible();

  await cancelButton(place(page, FENCE)).click();
  await expect(places(page)).toHaveCount(1);
  await expect(page.getByTestId("edit-suggestion-bar")).toHaveCount(0);
  await expect(panel.getByText("1 applied, 1 waiting", { exact: true })).toBeVisible();

  await panel.getByRole("button", { name: "Close the chat panel", exact: true }).click();
  await expect(panel).toHaveCount(0);
  await expect(place(page, LADDERS)).toBeVisible();
  await page.getByTestId("chat-bubble").click();
  await expect(panel).toBeVisible();
  await expect(place(page, LADDERS)).toBeVisible();

  await page.reload();
  await waitForNoteTitle(page, note.title);
  await expect(places(page)).toHaveCount(1, { timeout: 15_000 });
  await expect(editorLocator(page).getByText(FENCE, { exact: true })).toBeVisible();
  await applyButton(place(page, LADDERS)).click();
  await expect(places(page)).toHaveCount(0, { timeout: 15_000 });
  await expect.poll(() => noteText(page, note.id)).toBe(`${before.replace(PRUNE, "Prune in April.").trimEnd()}\n\n${LADDERS}\n`);
});

test("Apply all writes every change, and the chat's Undo takes them all back", async () => {
  const { page } = desk;
  const note = await newNote("Orchard list");
  const before = await noteText(page, note.id);
  const panel = await openWithNewChat(page, note);
  await ask(panel, threeEdits(note.id));
  await expect(places(page)).toHaveCount(3, { timeout: 20_000 });
  await suggestionBar(page, 3).getByRole("button", { name: "Apply all", exact: true }).click();
  await expect(places(page)).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByTestId("edit-suggestion-bar")).toHaveCount(0);
  await expect(panel.getByText("Applied", { exact: true })).toBeVisible();
  await expect.poll(() => noteText(page, note.id)).toBe(`## Plan\n\nPrune in April.\n\n${WATER}\n\n${CALL}\n\n${LADDERS}\n`);
  await expect(editorLocator(page).getByText(FENCE, { exact: true })).toHaveCount(0);

  await panel.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(panel.getByText("Undone", { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => noteText(page, note.id)).toBe(before);
  await expect(editorLocator(page).getByText(FENCE, { exact: true })).toBeVisible();
  await expect(places(page)).toHaveCount(0);
});

test("Regenerate makes one change again, and the new text is still there after a reload and is what gets applied", async () => {
  const { page } = desk;
  const note = await newNote("Orchard second try");
  const before = await noteText(page, note.id);
  const panel = await openWithNewChat(page, note);
  await ask(panel, threeEdits(note.id));
  await expect(places(page)).toHaveCount(3, { timeout: 20_000 });
  const other = applyButton(places(page).nth(0));
  await expect(other).toBeEnabled();
  await place(page, LADDERS).getByRole("button", { name: "Regenerate", exact: true }).click();
  await expect(places(page).nth(2)).toContainText("Generating again…");
  // Not retried: a button that only comes back once the generating has ended would pass.
  expect(await other.isEnabled()).toBe(true);
  const again = `${LADDERS} Second try.`;
  await expect(applyButton(place(page, again))).toBeEnabled({ timeout: 20_000 });
  expect(await noteText(page, note.id)).toBe(before);

  await page.reload();
  await waitForNoteTitle(page, note.title);
  await expect(places(page)).toHaveCount(3, { timeout: 15_000 });
  await applyButton(place(page, again)).click();
  await expect(places(page)).toHaveCount(2, { timeout: 15_000 });
  await expect.poll(() => noteText(page, note.id)).toBe(`${before.trimEnd()}\n\n${again}\n`);
});

test("another person can't see the changes that wait; once they write in one of the passages, that change can't be applied and the other still can", async ({ browser }) => {
  const { page } = desk;
  const note = await newNote("Shared orchard", { groupId });
  const theirs = await openAs(browser, bob, { viewport: DESKTOP });
  try {
    await openNote(theirs.page, note, note.title);
    const panel = await openWithNewChat(page, note);
    await ask(panel, `${edit(note.id, PRUNE, "Prune in April.")} ${edit(note.id, FENCE, "Paint the gate.")}`);
    await expect(places(page)).toHaveCount(2, { timeout: 20_000 });

    const ids = await suggestionIds(page, note.id);
    expect(ids).toHaveLength(2);
    expect(await suggestionIds(theirs.page, note.id)).toEqual([]);
    const applied = await theirs.page.request.post("/api/ai/edit-suggestions/apply", { data: { ids } });
    expect(applied.status(), await applied.text()).toBe(200);
    expect(await applied.json()).toEqual({ results: ids.map((id) => ({ id, ok: false, code: "not_found" })) });
    await theirs.page.reload();
    await waitForNoteTitle(theirs.page, note.title);
    const theirLine = editorLocator(theirs.page).getByText(PRUNE, { exact: true });
    await expect(theirLine).toBeVisible();
    await expect(places(theirs.page)).toHaveCount(0);

    await clickEndOfParagraph(theirs.page, theirLine);
    await theirs.page.keyboard.insertText(" By hand.");
    const both = `${PRUNE} By hand.`;
    // Not exact: the name on the other person's cursor is part of the line's text.
    await expect(editorLocator(page).getByText(both)).toBeVisible();
    await expect(places(page)).toHaveCount(1);
    await expect(place(page, "gate")).toBeVisible();
    await expect(panel.getByText(STALE, { exact: true })).toBeVisible();
    await expect(panel.getByRole("button", { name: "Generate again", exact: true })).toBeVisible();

    const refused = await page.request.post("/api/ai/edit-suggestions/apply", { data: { ids: [ids[0]] } });
    expect(await refused.json()).toEqual({ results: [{ id: ids[0], ok: false, code: "changed" }] });

    await applyButton(place(page, "gate")).click();
    await expect(places(page)).toHaveCount(0, { timeout: 15_000 });
    await expect(editorLocator(theirs.page).getByText("Paint the gate.", { exact: true })).toBeVisible();
    await expect.poll(() => noteText(page, note.id)).toBe(BODY.replace(PRUNE, both).replace(FENCE, "Paint the gate."));
    await page.reload();
    await waitForNoteTitle(page, note.title);
    await expect(editorLocator(page).getByText(both)).toBeVisible({ timeout: 15_000 });
    await expect(places(page)).toHaveCount(0);
  } finally {
    await theirs.context.close();
  }
});

test("in Automatic mode the open note is changed at once and marked for a moment, and Undo puts the text back", async () => {
  const { page } = desk;
  const note = await newNote("Orchard by itself");
  const before = await noteText(page, note.id);
  const panel = await openWithNewChat(page, note);
  await chooseAutomatic(page, panel);
  const drawn: string[] = [];
  page.on("response", (res) => {
    if (res.url().endsWith(`/api/notes/${note.id}/edit-suggestions`)) void res.text().then((body) => drawn.push(body), () => {});
  });
  const marked = page.locator("[data-anchor-flash]").first().waitFor({ state: "attached", timeout: 30_000 });
  await ask(panel, `${edit("this", PRUNE, "Prune in April.")} ${edit("this", FENCE, "")}`);
  await marked;
  await expect(panel.getByText("Applied automatically", { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(editorLocator(page).getByText("Prune in April.", { exact: true })).toBeVisible();
  await expect(editorLocator(page).getByText(FENCE, { exact: true })).toHaveCount(0);
  expect(await noteText(page, note.id)).toBe(`## Plan\n\nPrune in April.\n\n${WATER}\n\n${CALL}\n`);
  expect(drawn.filter((body) => body !== '{"suggestions":[]}')).toEqual([]);
  await expect(page.getByTestId("last-edited")).toContainText("(AI-chat)");

  await panel.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(panel.getByText("Undone", { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => noteText(page, note.id)).toBe(before);
  await expect(editorLocator(page).getByText(FENCE, { exact: true })).toBeVisible();
});

test("with two notes side by side, \"this note\" is the one the panel belongs to", async () => {
  const { page } = desk;
  const first = await newNote("Left orchard");
  const second = await newNote("Right orchard");
  const side = (name: "first" | "second") => page.locator(`[data-split-side="${name}"]`);
  await page.goto(`${first.path}?pane=${second.id}`);
  await expect(side("first").getByRole("textbox", { name: "Note title", exact: true })).toHaveValue(first.title, { timeout: 15_000 });
  await expect(side("second").getByRole("textbox", { name: "Note title", exact: true })).toHaveValue(second.title, { timeout: 15_000 });

  await side("second").getByTestId("chat-bubble").click();
  const panel = chatPanel(page);
  await expect(panel).toHaveCount(1);
  await panel.getByRole("button", { name: "New chat", exact: true }).click();
  await ask(panel, edit("this", PRUNE, "Prune in April."));
  await expect(places(side("second"))).toHaveCount(1, { timeout: 20_000 });
  await expect(places(side("first"))).toHaveCount(0);
  await applyButton(places(side("second"))).click();
  await expect(places(page)).toHaveCount(0, { timeout: 15_000 });
  await expect(page.locator(`[data-split-side="second"] ${MAIN_EDITOR_SELECTOR}`).first().getByText("Prune in April.", { exact: true })).toBeVisible();
  await expect.poll(() => noteText(page, second.id)).toContain("Prune in April.");
  expect(await noteText(page, first.id)).toContain(PRUNE);

  await side("first").getByTestId("chat-bubble").click();
  await expect(panel.getByTestId("panel-owner")).toHaveText(`For ${first.title}`);
  await panel.getByRole("button", { name: "New chat", exact: true }).click();
  await ask(panel, edit("this", WATER, "Water on Fridays."));
  await expect(places(side("first"))).toHaveCount(1, { timeout: 20_000 });
  await expect(places(side("second"))).toHaveCount(0);
});
