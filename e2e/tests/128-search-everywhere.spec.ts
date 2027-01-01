import { execFileSync, spawn } from "node:child_process";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import type { SearchGroupKind } from "../../packages/shared/src/note-search.js";
import { E2E_ORIGIN } from "../ports.js";
import { ask, chatInput, turnChatOn } from "./ai-chat-edit-helpers.js";
import { searchGroups } from "./helpers.js";
import { RUN, apiCreateNote, createAccount, openAs, type Account } from "./knowledge-helpers.js";
import { callToolOk, closeAgent, createAgent, type Agent } from "./markdown-helpers.js";
import { pdfWithStubPages } from "./upload-fixtures.js";

// #779. The sidebar, AI chat and MCP search the same three kinds, so for one person they have to agree on what there is, on how much
// of it, and on what wasn't fully searched. What each of them shows on its own is in 107, 111, 113 and 126.

test.describe.configure({ mode: "serial" });

const COMPOSE = ["compose", "-p", process.env.E2E_PROJECT || "knotebook-e2e", "-f", "../docker-compose.yml", "-f", "../docker-compose.e2e.yml"];
const LOCK_NAME = "e2e-128-lock";

type McpSearch = {
  notes: Array<{ id: string }>;
  files: Array<{ id: string; source: "attachment" | "library"; name: string; matches: unknown[] }>;
  totals: Partial<Record<SearchGroupKind, number>>;
  incomplete?: SearchGroupKind[];
  message?: string;
};

let alice: Account;
let bob: Account;
let turnChatOff: (() => Promise<void>) | undefined;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  alice = await createAccount(browser, "alice");
  bob = await createAccount(browser, "bob");
  turnChatOff = await turnChatOn(browser, "search-everywhere");
});

test.afterAll(async () => {
  await turnChatOff?.();
});

const pdfOf = (...texts: string[]): Buffer => pdfWithStubPages(texts.map((text) => ({ text, source: "text_layer" })));

async function attach(page: Page, noteId: string, name: string, buffer: Buffer): Promise<string> {
  const uploaded = await page.request.post(`/api/notes/${noteId}/uploads`, {
    headers: { Origin: E2E_ORIGIN },
    multipart: { file: { name, mimeType: "application/pdf", buffer } },
  });
  expect(uploaded.status(), await uploaded.text()).toBe(201);
  const { id, url } = (await uploaded.json()) as { id: string; url: string };
  const shown = await page.request.post(`/api/notes/${noteId}/edits`, { data: { op: "append", markdown: `<embed src="${url}" data-name="${name}">` } });
  expect(shown.status(), await shown.text()).toBe(201);
  return id;
}

async function fileInLibrary(page: Page, name: string, buffer: Buffer): Promise<string> {
  const filed = await page.request.post("/api/spaces/me/items/files", { headers: { Origin: E2E_ORIGIN }, multipart: { file: { name, mimeType: "application/pdf", buffer } } });
  expect(filed.status(), await filed.text()).toBe(201);
  return ((await filed.json()) as { item: { id: string } }).item.id;
}

async function waitForTotals(page: Page, word: string, totals: Record<SearchGroupKind, number>): Promise<void> {
  await expect
    .poll(
      async () => {
        const found = await searchGroups(page, word);
        return found === null ? null : { note: found.note.total, attachment: found.attachment.total, library: found.library.total };
      },
      { intervals: [1_000, 2_000], timeout: 90_000, message: "the notes and files never all became searchable" },
    )
    .toEqual(totals);
}

const resultsOf = (page: Page): Locator => page.getByRole("complementary").getByRole("region", { name: "Search results" });
const searchBox = (page: Page): Locator => page.getByRole("complementary").getByRole("textbox", { name: "Search notes", exact: true });
const chip = (page: Page, name: string): Locator => resultsOf(page).getByRole("button", { name, exact: true });

async function sidebarIds(page: Page): Promise<string[]> {
  return (await resultsOf(page).getByTestId("search-hit").evaluateAll((hits) => hits.map((hit) => hit.getAttribute("data-node-id") ?? ""))).sort();
}

async function searchOverMcp(agent: Agent, word: string): Promise<McpSearch> {
  return (await callToolOk(agent, "search_notes", { query: word })).structuredContent as McpSearch;
}

/** Asks in a new conversation, and gives the record of what was looked up for the answer. */
async function searchInChat(page: Page, word: string): Promise<Locator> {
  const created = await page.request.post("/api/ai/chat/conversations", { data: {} });
  expect(created.status(), await created.text()).toBe(201);
  await page.goto(`/chat/${((await created.json()) as { id: string }).id}`);
  await expect(chatInput(page)).toBeVisible({ timeout: 15_000 });
  await ask(page, `E2E-SEARCH ${word}`);
  const button = page.getByRole("region", { name: "Chat", exact: true }).getByRole("button", { name: "Looked things up 1 time", exact: true });
  await expect(button).toBeVisible({ timeout: 40_000 });
  await button.click();
  await expect(button).toHaveAttribute("aria-expanded", "true");
  return page.locator(`[id="${await button.getAttribute("aria-controls")}"]`);
}

const notSearched = (page: Page): Locator =>
  page.getByRole("region", { name: "Chat", exact: true }).getByText("Not fully searched: references. The answer may be incomplete.", { exact: true });

const psql = (sql: string): string =>
  execFileSync("docker", [...COMPOSE, "exec", "-T", "db", "psql", "-U", "knotebook", "-d", "knotebook", "-At", "-c", sql], { encoding: "utf8" }).trim();

const locksHeld = (): string =>
  psql(`select count(*) from pg_locks l join pg_stat_activity a using (pid) where a.application_name = '${LOCK_NAME}' and l.relation = 'space_item_segments'::regclass and l.granted`);

/** Keeps the text of library files from being read while `body` runs, so that searching it takes until its time is up. */
async function withLibraryTextLocked(body: () => Promise<void>): Promise<void> {
  const holder = spawn(
    "docker",
    [...COMPOSE, "exec", "-T", "-e", `PGAPPNAME=${LOCK_NAME}`, "db", "psql", "-U", "knotebook", "-d", "knotebook",
      "-c", "begin", "-c", "lock table space_item_segments in access exclusive mode", "-c", "select pg_sleep(120)"],
    { stdio: "ignore" },
  );
  try {
    await expect.poll(locksHeld, { timeout: 20_000, message: "the table was never locked" }).toBe("1");
    await body();
  } finally {
    // Stopping the client alone would leave the server's side sleeping with the lock.
    psql(`select pg_terminate_backend(pid) from pg_stat_activity where application_name = '${LOCK_NAME}'`);
    holder.kill();
  }
}

async function openBoth(browser: Browser): Promise<{ owner: Page; reader: Page }> {
  return { owner: (await openAs(browser, alice)).page, reader: (await openAs(browser, bob)).page };
}

test("128-1 the sidebar, AI chat and MCP find the same notes, attachments and library files with the same numbers, and none of them tells a reader of one note about the rest", async ({ browser }) => {
  test.setTimeout(240_000);
  const { owner, reader } = await openBoth(browser);
  let agent: Agent | undefined;
  let readerAgent: Agent | undefined;
  try {
    const word = `kestrel${RUN}`;
    const shared = await apiCreateNote(owner, `E2E everywhere shared ${RUN}`, `The ${word} nests here.`);
    const own = await apiCreateNote(owner, `E2E everywhere own ${RUN}`, `A ${word} was seen.`);
    const holder = await apiCreateNote(owner, `E2E everywhere holder ${RUN}`, "Survey papers.");
    const attachment = await attach(owner, holder.id, "survey.pdf", pdfOf("Cover.", `One ${word} counted.`));
    const library = [
      await fileInLibrary(owner, "handbook.pdf", pdfOf(`How to spot a ${word}.`)),
      await fileInLibrary(owner, "atlas.pdf", pdfOf(`Where the ${word} lives.`)),
      await fileInLibrary(owner, `${word}.pdf`, pdfOf("Pictures only.")),
    ];
    const lent = await owner.request.put(`/api/notes/${shared.id}/shares`, { data: { email: bob.email, role: "viewer" } });
    expect(lent.ok(), await lent.text()).toBe(true);
    await waitForTotals(owner, word, { note: 2, attachment: 1, library: 3 });
    await waitForTotals(reader, word, { note: 1, attachment: 0, library: 0 });

    await test.step("the owner", async () => {
      await owner.goto("/");
      await searchBox(owner).fill(word);
      for (const name of ["Note text 2", "Attachments 1", "References 3"]) await expect(chip(owner, name)).toBeVisible({ timeout: 15_000 });
      const everything = [shared.id, own.id, attachment, ...library].sort();
      expect(await sidebarIds(owner)).toEqual(everything);

      agent = await createAgent(browser, owner);
      const found = await searchOverMcp(agent, word);
      expect(found.totals).toEqual({ note: 2, attachment: 1, library: 3 });
      expect([...found.notes, ...found.files].map((r) => r.id).sort()).toEqual(everything);
      expect(found.files.filter((f) => f.source === "library").map((f) => f.id).sort()).toEqual([...library].sort());
      expect(found.incomplete).toBeUndefined();

      await expect(await searchInChat(owner, word)).toHaveText(`Searched “${word}” — 2 notes, 1 attachment, 3 references`);
    });

    await test.step("someone who can read only one of the notes", async () => {
      await reader.goto("/");
      await searchBox(reader).fill(word);
      for (const name of ["Note text 1", "Attachments 0", "References 0"]) await expect(chip(reader, name)).toBeVisible({ timeout: 15_000 });
      expect(await sidebarIds(reader)).toEqual([shared.id]);

      readerAgent = await createAgent(browser, reader);
      const found = await searchOverMcp(readerAgent, word);
      expect(found.totals).toEqual({ note: 1, attachment: 0, library: 0 });
      expect(found.notes.map((n) => n.id)).toEqual([shared.id]);
      expect(found.files).toEqual([]);

      await expect(await searchInChat(reader, word)).toHaveText(`Searched “${word}” — 1 note, 0 attachments, 0 references`);
    });
  } finally {
    await closeAgent(agent);
    await closeAgent(readerAgent);
    await owner.context().close();
    await reader.context().close();
  }
});

test("128-2 when the text of library files can't be searched in time, all three still list the rest and the file found by its name, and say the search is incomplete, chat under its answer too", async ({ browser }) => {
  test.setTimeout(240_000);
  const owner = (await openAs(browser, alice)).page;
  let agent: Agent | undefined;
  try {
    const word = `osprey${RUN}`;
    const note = await apiCreateNote(owner, `E2E everywhere slow ${RUN}`, `An ${word} dives.`);
    const named = await fileInLibrary(owner, `${word}.pdf`, pdfOf("Pictures only."));
    const byText = await fileInLibrary(owner, "fishing.pdf", pdfOf(`The ${word} catches fish.`));
    await waitForTotals(owner, word, { note: 1, attachment: 0, library: 2 });
    agent = await createAgent(browser, owner);
    await owner.goto("/");

    await withLibraryTextLocked(async () => {
      await searchBox(owner).fill(word);
      await expect(chip(owner, "Note text 1")).toBeVisible({ timeout: 15_000 });
      await expect(chip(owner, "References search incomplete")).toBeVisible({ timeout: 25_000 });
      await expect(chip(owner, "Attachments 0")).toBeVisible();
      expect(await sidebarIds(owner)).toEqual([note.id, named].sort());

      const found = await searchOverMcp(agent!, word);
      expect(found.incomplete).toEqual(["library"]);
      expect(found.message).toContain("listed match by file name only");
      expect(found.totals).toEqual({ note: 1, attachment: 0 });
      expect(found.notes.map((n) => n.id)).toEqual([note.id]);
      expect(found.files.map((f) => f.id)).toEqual([named]);

      await expect(await searchInChat(owner, word)).toHaveText(`Searched “${word}” — 1 note, 0 attachments, at least 1 reference (not fully searched)`);
      await expect(notSearched(owner)).toBeVisible();
    });

    await owner.reload();
    await expect(notSearched(owner)).toBeVisible({ timeout: 15_000 });
    await owner.setViewportSize({ width: 390, height: 844 });
    await expect(notSearched(owner)).toBeInViewport({ ratio: 1 });
    expect(await owner.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await owner.setViewportSize({ width: 1280, height: 720 });

    await owner.goto("/");
    await searchBox(owner).fill(word);
    await expect(chip(owner, "References 2")).toBeVisible({ timeout: 15_000 });
    expect(await sidebarIds(owner)).toEqual([note.id, named, byText].sort());
  } finally {
    await closeAgent(agent);
    await owner.context().close();
  }
});
