import { expect, test, type Browser, type BrowserContextOptions, type Locator, type Page, type Route } from "@playwright/test";
import type { SearchGroupDto, SearchGroupsLine } from "../../packages/shared/src/note-search.js";
import { E2E_ORIGIN } from "../ports.js";
import { ADMIN, createUserViaInvite, loginAs, randomEmail, searchGroups, waitForNoteFound } from "./helpers.js";
import { pdfWithStubPages } from "./upload-fixtures.js";

// #779. File text becomes searchable once it has been extracted and synced, so it is polled for with room for slow CI machines.
// A fresh user for each test: the search limiter (60 per minute per user) is shared by the polling and the sidebar.
const PASSWORD = "e2e-search-groups-pw";
const PHONE: BrowserContextOptions = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
type Created = { id: string };


async function newUserPage(browser: Browser, displayName: string, options: BrowserContextOptions = {}): Promise<Page> {
  const adminContext = await browser.newContext();
  const admin = await adminContext.newPage();
  await loginAs(admin, ADMIN.email, ADMIN.password);
  await expect(admin).toHaveURL(/\/$/);
  const email = randomEmail();
  await createUserViaInvite(admin, { email, password: PASSWORD, displayName });
  await adminContext.close();
  const context = await browser.newContext(options);
  const login = await context.request.post("/api/auth/login", { data: { email, password: PASSWORD } });
  expect(login.status(), `POST /api/auth/login → HTTP ${login.status()}`).toBe(200);
  return context.newPage();
}

async function createNote(page: Page, title: string, content: string): Promise<Created> {
  const res = await page.request.post("/api/notes", { data: { title, content } });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()) as Created;
}

async function attachPdf(page: Page, noteId: string, name: string, texts: string[]): Promise<string> {
  const uploaded = await page.request.post(`/api/notes/${noteId}/uploads`, {
    headers: { Origin: E2E_ORIGIN },
    multipart: { file: { name, mimeType: "application/pdf", buffer: pdfWithStubPages(texts.map((text) => ({ text, source: "text_layer" }))) } },
  });
  expect(uploaded.status(), await uploaded.text()).toBe(201);
  const { id, url } = (await uploaded.json()) as { id: string; url: string };
  const res = await page.request.post(`/api/notes/${noteId}/edits`, { data: { op: "append", markdown: `<embed src="${url}" data-name="${name}">` } });
  expect(res.status(), await res.text()).toBe(201);
  return id;
}

async function fileInLibrary(page: Page, name: string, mimeType: string, buffer: Buffer): Promise<string> {
  const filed = await page.request.post("/api/spaces/me/items/files", { headers: { Origin: E2E_ORIGIN }, multipart: { file: { name, mimeType, buffer } } });
  expect(filed.status(), await filed.text()).toBe(201);
  return ((await filed.json()) as { item: { id: string } }).item.id;
}

const resultsOf = (page: Page): Locator => page.getByRole("complementary").getByRole("region", { name: "Search results" });
const searchBox = (page: Page): Locator => page.getByRole("complementary").getByRole("textbox", { name: "Search notes", exact: true });
const chip = (page: Page, name: string): Locator => resultsOf(page).getByRole("button", { name, exact: true });
const hitOf = (page: Page, id: string): Locator => resultsOf(page).locator(`li[data-testid="search-hit"][data-node-id="${id}"]`);
const section = (page: Page, name: string): Locator => resultsOf(page).getByRole("region", { name, exact: true });
const skeletons = (page: Page): Locator => resultsOf(page).locator("[data-search-skeleton]");

const NO_RESULTS = (kind: SearchGroupDto["kind"]): SearchGroupDto => ({ kind, total: 0, results: [], nextCursor: null });

function reply(route: Route, lines: SearchGroupsLine[]): Promise<void> {
  return route.fulfill({ status: 200, contentType: "application/x-ndjson", body: lines.map((l) => `${JSON.stringify(l)}\n`).join("") });
}

test("126-1 one search lists note text, attachments and references with their numbers; a kind can be turned off, a file's other places opened, and a library file read without leaving the page", async ({ browser }) => {
  test.setTimeout(240_000);
  const alice = await newUserPage(browser, "E2E Groups Alice");
  try {
    const stamp = Date.now();
    const word = `kestrel${stamp}`;
    const note = await createNote(alice, `E2E groups note ${stamp}`, `The ${word} nests here.`);
    const holder = await createNote(alice, `E2E groups holder ${stamp}`, "Survey papers.");
    const pdf = await attachPdf(alice, holder.id, "survey.pdf", Array.from({ length: 6 }, (_, i) => `Sheet ${i + 1} counts a ${word}.`));
    // No note references this one.
    const loose = await fileInLibrary(alice, "handbook.pdf", "application/pdf", pdfWithStubPages([{ text: "Cover.", source: "text_layer" }, { text: `How to spot a ${word}.`, source: "text_layer" }]));
    await expect
      .poll(
        async () => {
          const found = await searchGroups(alice, word);
          return found === null ? null : [found.note.total, found.attachment.results[0]?.placeCount, found.library.results[0]?.placeCount];
        },
        { intervals: [1_000, 2_000], timeout: 90_000, message: "the note, the attachment and the library file never all became searchable" },
      )
      .toEqual([1, 6, 1]);

    await alice.goto("/");
    await searchBox(alice).fill(word);
    await expect(chip(alice, "Note text 1")).toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });
    await expect(chip(alice, "Attachments 1")).toHaveAttribute("aria-pressed", "true");
    await expect(chip(alice, "References 1")).toHaveAttribute("aria-pressed", "true");
    await expect(resultsOf(alice).getByRole("heading", { level: 3 })).toHaveText(["Note text", "Attachments", "References"]);
    await expect(resultsOf(alice)).toHaveAttribute("aria-busy", "false");
    await expect(hitOf(alice, note.id).getByTestId("body-match").locator("mark")).toHaveText(word);

    await test.step("a kind that is turned off keeps its number and leaves the list", async () => {
      await chip(alice, "Note text 1").click();
      await expect(chip(alice, "Note text 1")).toHaveAttribute("aria-pressed", "false");
      await expect(hitOf(alice, note.id)).toHaveCount(0);
      await expect(hitOf(alice, pdf)).toBeVisible();
      await chip(alice, "Note text 1").click();
      await expect(hitOf(alice, note.id)).toBeVisible();
    });

    await test.step("a file shows three places, then the rest, then three again", async () => {
      const places = hitOf(alice, pdf).getByTestId("body-match");
      await expect(places).toHaveCount(3);
      await hitOf(alice, pdf).getByRole("button", { name: "3 more places: survey.pdf", exact: true }).click();
      await expect(places).toHaveCount(6);
      await expect(places.last()).toContainText("Page 6");
      await hitOf(alice, pdf).getByRole("button", { name: "Show less: survey.pdf", exact: true }).first().click();
      await expect(places).toHaveCount(3);
    });

    await test.step("the library file opens at its page over the results", async () => {
      await hitOf(alice, loose).getByTestId("body-match").click();
      const viewer = alice.getByRole("dialog", { name: "handbook.pdf" });
      await expect(viewer).toBeVisible({ timeout: 20_000 });
      await expect(viewer.locator("iframe")).toHaveAttribute("src", new RegExp(`/api/space-items/${loose}/file#page=2$`));
      expect(new URL(alice.url()).pathname).toBe("/");
      await viewer.getByRole("button", { name: "Close", exact: true }).click();
      await expect(viewer).toHaveCount(0);
      await expect(searchBox(alice)).toHaveValue(word);
      await expect(hitOf(alice, loose)).toBeVisible();
    });
  } finally {
    await alice.context().close();
  }
});

test("126-2 while a search is going the kinds show placeholders and no numbers; a kind that ran out of time, one that failed and one the reply never got to each say so", async ({ browser }) => {
  test.setTimeout(120_000);
  const alice = await newUserPage(browser, "E2E Groups Slow Alice");
  try {
    let answer: (lines: SearchGroupsLine[]) => void = () => {};
    let asked = 0;
    // Playwright can't send a reply in pieces, so a whole one is held back.
    await alice.route("**/api/search/groups?*", async (route) => {
      asked += 1;
      const lines = await new Promise<SearchGroupsLine[]>((resolve) => {
        answer = resolve;
      });
      await reply(route, lines);
    });
    const attachment = (id: string, name: string): SearchGroupDto["results"][number] => ({
      kind: "attachment", id, name, mime: "application/pdf", noteId: "00000000-0000-4000-8000-000000000001", noteTitle: "Papers", notePath: "/n/alice/papers",
      nameMatched: true, words: ["kestrel"], places: [], placeCount: 0, nextPlaces: null,
    });

    await alice.goto("/");
    await searchBox(alice).fill("kestrel");
    await expect(skeletons(alice)).toHaveCount(3, { timeout: 15_000 });
    await expect(resultsOf(alice)).toHaveAttribute("aria-busy", "true");
    await expect(resultsOf(alice).locator("[data-kind-count]")).toHaveCount(0);

    answer([
      { group: { ...NO_RESULTS("attachment"), total: 1, results: [attachment("00000000-0000-4000-8000-000000000002", "kestrel.pdf")], timedOut: true } },
      { group: { ...NO_RESULTS("library"), failed: true } },
      { group: NO_RESULTS("note") },
      { done: true, fileText: true },
    ]);
    await expect(chip(alice, "Note text 0")).toBeVisible();
    await expect(chip(alice, "Attachments search incomplete")).toBeVisible();
    await expect(chip(alice, "References search failed")).toBeVisible();
    await expect(skeletons(alice)).toHaveCount(0);
    await expect(resultsOf(alice)).toHaveAttribute("aria-busy", "false");
    await expect(section(alice, "Attachments").getByText("Search incomplete. Use longer words, or put + before a word.", { exact: true })).toBeVisible();
    await expect(section(alice, "Attachments").getByRole("link", { name: /^kestrel\.pdf/ })).toBeVisible();
    await expect(section(alice, "References").getByText("Search failed.", { exact: true })).toBeVisible();

    const before = asked;
    await section(alice, "References").getByRole("button", { name: "Try again: References", exact: true }).click();
    await expect.poll(() => asked).toBe(before + 1);
    answer([{ group: NO_RESULTS("library") }, { done: true, fileText: true }]);
    await expect(chip(alice, "References 0")).toBeVisible();
    await expect(chip(alice, "Attachments search incomplete")).toBeVisible();

    await searchBox(alice).fill("osprey");
    await expect(skeletons(alice)).toHaveCount(3, { timeout: 15_000 });
    await expect(resultsOf(alice).locator("[data-kind-count]")).toHaveCount(0);
    answer([{ group: NO_RESULTS("note") }]);
    await expect(chip(alice, "Note text 0")).toBeVisible();
    await expect(chip(alice, "Attachments search failed")).toBeVisible();
    await expect(chip(alice, "References search failed")).toBeVisible();
  } finally {
    await alice.context().close();
  }
});

test("126-3 the search syntax is explained next to the box, and works: - leaves out, intitle: looks at names, filetype: finds files only", async ({ browser }) => {
  test.setTimeout(150_000);
  const alice = await newUserPage(browser, "E2E Groups Syntax Alice");
  try {
    const stamp = Date.now();
    const a = `alder${stamp}`;
    const b = `birch${stamp}`;
    const both = await createNote(alice, `E2E syntax both ${stamp}`, `Mentions ${a} and ${b}.`);
    const one = await createNote(alice, `E2E syntax ${a}`, "Nothing else.");
    const file = await fileInLibrary(alice, `list-${a}.txt`, "text/plain", Buffer.from("A list\n"));
    await waitForNoteFound(alice, b, both.id);
    await waitForNoteFound(alice, a, one.id);

    await alice.goto("/");
    const help = alice.getByRole("complementary").getByRole("button", { name: "Search syntax", exact: true });
    await help.click();
    const card = alice.getByRole("dialog", { name: "Search syntax" });
    await expect(card.getByText("filetype:pdf drilling", { exact: true })).toBeVisible({ timeout: 15_000 });
    await alice.keyboard.press("Escape");
    await expect(card).toHaveCount(0);
    await expect(help).toBeFocused();

    await searchBox(alice).fill(`${a} -${b}`);
    await expect(hitOf(alice, one.id)).toBeVisible({ timeout: 15_000 });
    await expect(hitOf(alice, both.id)).toHaveCount(0);

    await searchBox(alice).fill(`intitle:${a}`);
    await expect(hitOf(alice, one.id)).toBeVisible({ timeout: 15_000 });
    await expect(hitOf(alice, both.id)).toHaveCount(0);

    await searchBox(alice).fill(`filetype:txt ${a}`);
    await expect(chip(alice, "Note text not applicable")).toBeDisabled({ timeout: 15_000 });
    await expect(hitOf(alice, file)).toBeVisible();
    await expect(hitOf(alice, one.id)).toHaveCount(0);

    await searchBox(alice).fill(`-${a}`);
    await expect(resultsOf(alice).getByText("This only says what to leave out. Add a word to look for.", { exact: true })).toBeVisible();
  } finally {
    await alice.context().close();
  }
});

test("126-4 phone: the kinds stay on screen while the results scroll, the syntax opens as a sheet that keeps the search, and clearing keeps the search open", async ({ browser }) => {
  test.setTimeout(180_000);
  const alice = await newUserPage(browser, "E2E Groups Phone Alice", PHONE);
  try {
    const stamp = Date.now();
    const word = `kestrel${stamp}`;
    for (let i = 0; i < 12; i += 1) await createNote(alice, `E2E phone groups ${String(i).padStart(2, "0")} ${stamp}`, `Row ${i} has a ${word}.`);
    await expect.poll(async () => (await searchGroups(alice, word))?.note.total ?? -1, { intervals: [500, 1000], timeout: 30_000 }).toBe(12);

    await alice.goto("/");
    await alice.locator("[data-phone-list-fabs]").getByRole("button", { name: "Search notes", exact: true }).tap();
    await searchBox(alice).fill(word);
    const chips = resultsOf(alice).getByRole("group", { name: "Kinds of result to show" });
    await expect(chip(alice, "Note text 12")).toBeVisible({ timeout: 15_000 });
    await expect(resultsOf(alice).getByTestId("search-hit")).toHaveCount(10);
    expect(await alice.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

    await alice.evaluate(() => window.scrollTo(0, 400));
    await expect.poll(() => alice.evaluate(() => window.scrollY)).toBeGreaterThan(100);
    await expect(chips).toBeInViewport({ ratio: 1 });
    const bottomOfChips = (await chips.boundingBox())!.y + (await chips.boundingBox())!.height;
    const heading = (await section(alice, "Note text").getByRole("heading").boundingBox())!;
    expect(heading.y, "the kind's heading is stuck under the kinds").toBeGreaterThanOrEqual(bottomOfChips - 1);
    expect(heading.y).toBeLessThanOrEqual(bottomOfChips + 20);

    await alice.getByRole("button", { name: "Search syntax", exact: true }).tap();
    const sheet = alice.getByRole("dialog", { name: "Search syntax" });
    await expect(sheet.getByText("filetype:pdf drilling", { exact: true })).toBeVisible({ timeout: 15_000 });
    await alice.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(searchBox(alice)).toHaveValue(word);

    await alice.getByRole("button", { name: "Clear search", exact: true }).tap();
    await expect(searchBox(alice)).toHaveValue("");
    await expect(searchBox(alice)).toBeFocused();
    await expect(alice.getByTestId("phone-search-hint")).toBeVisible();

    await searchBox(alice).fill(word);
    await resultsOf(alice).getByTestId("body-match").first().tap();
    await expect(searchBox(alice)).toHaveCount(0);
    await expect(alice).toHaveURL(/\/n\//);
  } finally {
    await alice.context().close();
  }
});
