import { randomUUID } from "node:crypto";
import {
  expect,
  request as pwRequest,
  test,
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Locator,
  type Page,
} from "@playwright/test";
import { E2E_ORIGIN } from "../ports.js";
import { ADMIN, MAIN_EDITOR_SELECTOR, openListOnCompact, randomEmail, reEscape, showSidebarTab, toastWithTitle } from "./helpers.js";

// #579. The sizes follow `apps/web/src/lib/split-layout.ts`: side by side from a notes area of 2 × 400 + 12 px, stacked from a
// height of 2 × 240 + 12 px, otherwise only the first note shows.
const NOTE_MIN_WIDTH = 400;
const STACKED_NOTE_MIN_HEIGHT = 240;
const ROW_MIN = 2 * NOTE_MIN_WIDTH + 12;
const DIVIDER_STEP = 16;
// Pinned sidebar; the notes area is far above ROW_MIN.
const WIDE = { width: 1440, height: 900 };
// Drawer layout: the notes area is under ROW_MIN, the height above 2 × 240 + 12.
const STACKED = { width: 800, height: 800 };
// Under ROW_MIN wide and under 2 × 240 + 12 high.
const SHORT = { width: 800, height: 480 };
const DRAWER = { width: 1024, height: 800 };
const PHONE = { width: 390, height: 844 };

const PASSWORD = "e2e-compare-view-pw";
const INVALID_LINK = "This link is invalid or the note doesn't exist.";

const WORDS = {
  en: { title: "Note title", more: "More", close: "Close this note", presence: "Also viewing this note", myNotes: "My notes", rowMenu: (t: string) => `Note actions for ${t}`, compare: "Compare side by side…", openAlongside: "Open alongside", pickTitle: "Compare with…" },
  "zh-TW": { title: "筆記標題", more: "更多", close: "關閉這一篇", presence: "目前也在這篇的人", myNotes: "我的筆記", rowMenu: (t: string) => `${t} 的筆記選單`, compare: "並排對照…", openAlongside: "並排開啟", pickTitle: "選擇要對照的筆記" },
} as const;
type Words = (typeof WORDS)[keyof typeof WORDS];
const EN: Words = WORDS.en;

type Side = "first" | "second";
interface User {
  page: Page;
  context: BrowserContext;
  email: string;
}
interface Note {
  id: string;
  title: string;
  path: string;
}

let admin: APIRequestContext;
const contexts: BrowserContext[] = [];
let runs = 0;

test.describe.configure({ timeout: 120_000 });

test.beforeAll(async () => {
  admin = await pwRequest.newContext({ baseURL: E2E_ORIGIN });
  const login = await admin.post("/api/auth/login", { data: { email: ADMIN.email, password: ADMIN.password } });
  expect(login.status(), `POST /api/auth/login → HTTP ${login.status()}`).toBe(200);
});

test.afterAll(async () => {
  await admin.dispose();
});

test.afterEach(async () => {
  for (const context of contexts.splice(0)) await context.close();
});

/** Unique per test, also under `--repeat-each`, where the module and its constants are loaded once. */
function stamp(): string {
  runs += 1;
  return `E2E cmp ${Date.now().toString(36)}${runs.toString(36)}`;
}

/** Fresh account per test: its sidebar holds only this test's notes, and the per-user limits start empty. */
async function newUser(browser: Browser, name: string, options: BrowserContextOptions = {}): Promise<User> {
  const invite = await admin.post("/api/admin/invites", { data: { expiresInDays: 1 } });
  expect(invite.status(), await invite.text()).toBe(201);
  const { token } = (await invite.json()) as { token: string };
  const context = await browser.newContext({ viewport: WIDE, ...options });
  contexts.push(context);
  const email = randomEmail();
  // Accepting signs the context in, with no sign-in form whose button follows the locale.
  const accepted = await context.request.post("/api/auth/invite/accept", { data: { token, email, password: PASSWORD, displayName: name } });
  expect(accepted.status(), await accepted.text()).toBe(201);
  return { page: await context.newPage(), context, email };
}

async function createNoteFor(user: User, title: string, content: string): Promise<Note> {
  const res = await user.page.request.post("/api/notes", { data: { title, content } });
  expect(res.status(), `POST /api/notes → ${res.status()} ${await res.text()}`).toBe(201);
  const note = (await res.json()) as { id: string; slug: string; ownerHandle: string };
  return { id: note.id, title, path: `/n/${note.ownerHandle}/${note.slug}` };
}

async function shareNote(owner: User, note: Note, email: string, role: "editor" | "viewer"): Promise<void> {
  const res = await owner.page.request.put(`/api/notes/${note.id}/shares`, { data: { email, role } });
  expect(res.status(), await res.text()).toBe(200);
}

async function versionNames(user: User, note: Note): Promise<(string | null)[]> {
  const res = await user.page.request.get(`/api/notes/${note.id}/versions?limit=100`);
  expect(res.status()).toBe(200);
  return ((await res.json()) as { versions: { name: string | null }[] }).versions.map((v) => v.name);
}

const sideOf = (page: Page, side: Side): Locator => page.locator(`[data-split-side="${side}"]`);
const titleIn = (page: Page, side: Side, words: Words = EN): Locator => sideOf(page, side).getByRole("textbox", { name: words.title, exact: true });
const editorIn = (page: Page, side: Side): Locator => page.locator(`[data-split-side="${side}"] ${MAIN_EDITOR_SELECTOR}`).first();
const connectedIn = (page: Page, side: Side): Locator => sideOf(page, side).getByRole("status").filter({ hasText: /^Connected/ });
const layoutRoot = (page: Page): Locator => page.locator("[data-split-layout]");
const divider = (page: Page): Locator => page.getByRole("separator", { name: "Resize the two notes", exact: true });
const swapButton = (page: Page): Locator => page.getByRole("button", { name: "Swap", exact: true });
const rowLink = (scope: Locator, title: string): Locator => scope.getByRole("link", { name: new RegExp("^" + reEscape(title)) });
const pickRow = (picker: Locator, title: string): Locator => picker.getByRole("button", { name: new RegExp("^" + reEscape(title)) });
const paneOf = (page: Page): string | null => new URL(page.url()).searchParams.get("pane");
const pathnameOf = (page: Page): string => new URL(page.url()).pathname;

async function openCompare(page: Page, first: Note, second: Note, paneId: string = second.id, words: Words = EN): Promise<void> {
  await page.goto(`${first.path}?pane=${paneId}`);
  await expect(titleIn(page, "first", words)).toHaveValue(first.title, { timeout: 15_000 });
  await expect(titleIn(page, "second", words)).toHaveValue(second.title, { timeout: 15_000 });
}

async function openNote(page: Page, note: Note, words: Words = EN): Promise<void> {
  await page.goto(note.path);
  await expect(titleIn(page, "first", words)).toHaveValue(note.title, { timeout: 15_000 });
}

async function openPicker(page: Page, words: Words = EN): Promise<Locator> {
  await sideOf(page, "first").getByRole("button", { name: words.more, exact: true }).click();
  await page.getByRole("menuitem", { name: words.compare, exact: true }).click();
  const picker = page.getByRole("dialog", { name: words.pickTitle });
  await expect(picker).toBeVisible();
  return picker;
}

async function openRowMenu(page: Page, scope: Locator, title: string, words: Words = EN): Promise<Locator> {
  const actions = scope.getByRole("button", { name: words.rowMenu(title), exact: true });
  // The row's ⋮ has no width until the pointer has been over the row.
  await actions.locator("xpath=ancestor::li[1]").hover();
  await actions.click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  return menu;
}

async function typeAtEnd(page: Page, editor: Locator, text: string): Promise<void> {
  await editor.click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.insertText(text);
}

async function saveVersionByKeyboard(page: Page, name: string): Promise<void> {
  await page.keyboard.press("Control+s");
  const dialog = page.getByRole("dialog", { name: "Save current version" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Version name (optional)").fill(name);
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog).toBeHidden();
}

/** The notes area is the compare view's root: `<main>`'s content width, which the layout rule reads. */
async function notesAreaWidth(page: Page): Promise<number> {
  return sideOf(page, "first").evaluate((el) => el.parentElement?.parentElement?.getBoundingClientRect().width ?? -1);
}

async function boxOf(target: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  await expect(target).toBeVisible();
  const box = await target.boundingBox();
  if (box === null) throw new Error("no bounding box");
  return box;
}

function noteScrollTop(el: Element): number {
  for (let box = el.parentElement; box !== null; box = box.parentElement) {
    if (box.scrollHeight > box.clientHeight && /auto|scroll/.test(getComputedStyle(box).overflowY)) return box.scrollTop;
  }
  return -1;
}

async function expectHeaderWhole(page: Page, side: Side, words: Words): Promise<void> {
  const region = sideOf(page, side);
  const header = region.locator("header").first();
  const { scroll, client } = await header.evaluate((h) => ({ scroll: h.scrollWidth, client: h.clientWidth }));
  expect(scroll, `${side} note's header: scrollWidth ${scroll} > clientWidth ${client}`).toBeLessThanOrEqual(client);
  const outer = await boxOf(region);
  const close = await boxOf(region.getByRole("button", { name: words.close, exact: true }));
  const inside =
    close.x >= outer.x - 0.5 &&
    close.x + close.width <= outer.x + outer.width + 0.5 &&
    close.y >= outer.y - 0.5 &&
    close.y + close.height <= outer.y + outer.height + 0.5;
  expect(inside, `${side} note's close button ${JSON.stringify(close)} outside its note ${JSON.stringify(outer)}`).toBe(true);
}

interface DividerValue {
  now: number;
  min: number;
  max: number;
  content: number;
}

async function dividerValue(page: Page): Promise<DividerValue> {
  const sep = divider(page);
  const [now, min, max] = await Promise.all(["aria-valuenow", "aria-valuemin", "aria-valuemax"].map((name) => sep.getAttribute(name)));
  // The handle's range is min … content − min.
  return { now: Number(now), min: Number(min), max: Number(max), content: Number(min) + Number(max) };
}

/** The note's own scrolling area, found from its text, not from how the page finds it to sync. */
async function scrollState(page: Page, side: Side): Promise<{ top: number; range: number; share: number }> {
  return editorIn(page, side).evaluate((el) => {
    for (let box = el.parentElement; box !== null; box = box.parentElement) {
      if (/auto|scroll/.test(getComputedStyle(box).overflowY)) {
        const range = box.scrollHeight - box.clientHeight;
        return { top: box.scrollTop, range, share: range > 0 ? box.scrollTop / range : 0 };
      }
    }
    throw new Error("the note has no scrolling area");
  });
}

async function scrollToShare(page: Page, side: Side, share: number): Promise<void> {
  await editorIn(page, side).evaluate((el, to) => {
    for (let box = el.parentElement; box !== null; box = box.parentElement) {
      if (/auto|scroll/.test(getComputedStyle(box).overflowY)) {
        box.scrollTop = to * (box.scrollHeight - box.clientHeight);
        return;
      }
    }
    throw new Error("the note has no scrolling area");
  }, share);
}

/** Scroll events are sent once a frame: after a few, any reaction to the last scroll has happened. */
async function afterFrames(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        let left = 4;
        const step = () => (--left === 0 ? resolve() : requestAnimationFrame(step));
        requestAnimationFrame(step);
      }),
  );
}

const storedRatio = (page: Page, key: "split.ratio" | "split.ratioStacked"): Promise<string | null> => page.evaluate((k) => window.localStorage.getItem(k), key);

function countCollabSockets(page: Page): () => number {
  let opened = 0;
  page.on("websocket", (ws) => {
    // `/collab/notifications` is the notification stream, not a note.
    if (new URL(ws.url()).pathname === "/collab") opened += 1;
  });
  return () => opened;
}

test.describe("opening", () => {
  test("the note's ⋮ picker leaves out the open notes; a pick opens it side by side with its title focused, a reload keeps it, Back closes it", async ({ browser }) => {
    const owner = await newUser(browser, "alice");
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, Array.from({ length: 60 }, (_, i) => `alpha line ${i + 1}`).join("\n\n"));
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    const c = await createNoteFor(owner, `${s} charlie`, "charlie body");
    const { page } = owner;
    await openNote(page, a);
    await expect(editorIn(page, "first")).toContainText("alpha line 60", { timeout: 15_000 });
    await editorIn(page, "first").evaluate((el, top) => {
      for (let box = el.parentElement; box !== null; box = box.parentElement) {
        if (box.scrollHeight > box.clientHeight && /auto|scroll/.test(getComputedStyle(box).overflowY)) {
          box.scrollTop = top;
          return;
        }
      }
      throw new Error("the note has no scroll container");
    }, 400);
    await expect.poll(() => editorIn(page, "first").evaluate(noteScrollTop)).toBeGreaterThan(0);
    const firstEditor = await editorIn(page, "first").elementHandle();
    if (firstEditor === null) throw new Error("editor not found");

    const picker = await openPicker(page);
    await expect(picker.getByRole("searchbox", { name: "Search notes" })).toBeFocused();
    await expect(pickRow(picker, b.title)).toBeVisible({ timeout: 15_000 });
    await expect(pickRow(picker, c.title)).toBeVisible();
    await expect(pickRow(picker, a.title)).toHaveCount(0);
    await pickRow(picker, b.title).click();
    await expect(picker).toBeHidden();
    await expect.poll(() => paneOf(page)).toBe(b.id);
    expect(pathnameOf(page)).toBe(a.path);
    await expect(titleIn(page, "second")).toHaveValue(b.title, { timeout: 15_000 });
    await expect(titleIn(page, "second")).toBeFocused();
    expect(await firstEditor.evaluate((el) => el.isConnected), "the first editor is the same element after the second opened").toBe(true);
    expect(await editorIn(page, "first").evaluate(noteScrollTop), "the first note kept its scroll").toBeGreaterThan(0);
    await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "row");
    await expect(divider(page)).toHaveAttribute("aria-orientation", "vertical");

    // The second note's ⋮ offers Present but no picker of its own.
    await sideOf(page, "second").getByRole("button", { name: "More", exact: true }).click();
    const secondMenu = page.getByRole("menu");
    await expect(secondMenu.getByRole("menuitem", { name: "Present", exact: true })).toBeVisible();
    await expect(secondMenu.getByRole("menuitem", { name: "Compare side by side…", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(secondMenu).toBeHidden();

    const again = await openPicker(page);
    await expect(pickRow(again, c.title)).toBeVisible({ timeout: 15_000 });
    await expect(pickRow(again, a.title)).toHaveCount(0);
    await expect(pickRow(again, b.title)).toHaveCount(0);
    await again.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(again).toBeHidden();

    await page.reload();
    await expect(titleIn(page, "first")).toHaveValue(a.title, { timeout: 15_000 });
    await expect(titleIn(page, "second")).toHaveValue(b.title, { timeout: 15_000 });
    await expect(editorIn(page, "second")).toContainText("bravo body");
    await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "row");

    await page.goBack();
    await expect.poll(() => paneOf(page)).toBeNull();
    await expect(titleIn(page, "first")).toHaveValue(a.title);
    await expect(sideOf(page, "second")).toHaveCount(0);
  });

  test("at 800×800 a pick stacks the two notes and a reload keeps them; widening to 1440 and back re-flows without rebuilding either editor", async ({ browser }) => {
    const owner = await newUser(browser, "alice", { viewport: STACKED });
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    const { page } = owner;
    await openNote(page, a);

    const picker = await openPicker(page);
    await pickRow(picker, b.title).click();
    await expect.poll(() => paneOf(page)).toBe(b.id);
    await expect(titleIn(page, "second")).toHaveValue(b.title, { timeout: 15_000 });
    await expect(titleIn(page, "second")).toBeFocused();
    await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "stacked");
    await expect(divider(page)).toHaveAttribute("aria-orientation", "horizontal");

    await page.reload();
    await expect(titleIn(page, "first")).toHaveValue(a.title, { timeout: 15_000 });
    await expect(titleIn(page, "second")).toHaveValue(b.title, { timeout: 15_000 });
    await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "stacked");

    await typeAtEnd(page, editorIn(page, "second"), ` second ${s}`);
    await typeAtEnd(page, editorIn(page, "first"), ` first ${s}`);
    await expect(editorIn(page, "first")).toContainText(`first ${s}`);
    await page.keyboard.press("Shift+Home");
    const selection = await page.evaluate(() => window.getSelection()?.toString() ?? "");
    expect(selection).toContain(`first ${s}`);
    const firstEditor = await editorIn(page, "first").elementHandle();
    const secondEditor = await editorIn(page, "second").elementHandle();
    if (firstEditor === null || secondEditor === null) throw new Error("editor not found");

    for (const [size, layout] of [
      [WIDE, "row"],
      [STACKED, "stacked"],
    ] as const) {
      await page.setViewportSize(size);
      await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", layout);
      expect(await firstEditor.evaluate((el) => el.isConnected), `first editor kept at ${size.width}`).toBe(true);
      expect(await secondEditor.evaluate((el) => el.isConnected), `second editor kept at ${size.width}`).toBe(true);
      await expect(editorIn(page, "first")).toContainText(`first ${s}`);
      await expect(editorIn(page, "second")).toContainText(`second ${s}`);
      expect(await page.evaluate(() => window.getSelection()?.toString() ?? "")).toBe(selection);
    }
  });

  test("“Open alongside” in a sidebar row opens that note second; open notes' rows don't offer it; from the drawer at 1024 it closes the drawer and replaces the second note", async ({ browser }) => {
    const owner = await newUser(browser, "alice");
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    const c = await createNoteFor(owner, `${s} charlie`, "charlie body");
    const { page } = owner;
    await openNote(page, a);
    const panel = await showSidebarTab(page, "My notes");

    const ownRow = await openRowMenu(page, panel, a.title);
    await expect(ownRow.getByRole("menuitem", { name: "Delete", exact: true })).toBeVisible();
    await expect(ownRow.getByRole("menuitem", { name: "Open alongside", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(ownRow).toBeHidden();

    const bRow = await openRowMenu(page, panel, b.title);
    await bRow.getByRole("menuitem", { name: "Open alongside", exact: true }).click();
    await expect.poll(() => paneOf(page)).toBe(b.id);
    await expect(titleIn(page, "second")).toHaveValue(b.title, { timeout: 15_000 });
    await expect(titleIn(page, "second")).toBeFocused();
    await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "row");

    const secondRow = await openRowMenu(page, panel, b.title);
    await expect(secondRow.getByRole("menuitem", { name: "Delete", exact: true })).toBeVisible();
    await expect(secondRow.getByRole("menuitem", { name: "Open alongside", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(secondRow).toBeHidden();

    await page.setViewportSize(DRAWER);
    await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "row");
    const drawer = await openListOnCompact(page);
    const drawerPanel = await showSidebarTab(page, "My notes", drawer);
    const cRow = await openRowMenu(page, drawerPanel, c.title);
    await cRow.getByRole("menuitem", { name: "Open alongside", exact: true }).click();
    await expect(drawer).toBeHidden();
    await expect.poll(() => paneOf(page)).toBe(c.id);
    await expect(titleIn(page, "second")).toHaveValue(c.title, { timeout: 15_000 });
    await expect(titleIn(page, "second")).toBeFocused();
    await expect(titleIn(page, "first")).toHaveValue(a.title);
  });
});

test.describe("layout threshold with a crowded header", () => {
  for (const lang of ["en", "zh-TW"] as const) {
    test(`${lang}: with two other people in both notes, a notes area of ${ROW_MIN} px keeps both headers whole side by side and ${ROW_MIN - 1} px stacks them`, async ({ browser }) => {
      test.setTimeout(180_000);
      const words = WORDS[lang];
      const owner = await newUser(browser, "alice", lang === "en" ? {} : { locale: "zh-TW" });
      const s = stamp();
      const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
      const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
      const c = await createNoteFor(owner, `${s} charlie`, "charlie body");
      const others = [await newUser(browser, "bob"), await newUser(browser, "carol")];
      for (const other of others) {
        for (const note of [a, b]) await shareNote(owner, note, other.email, "editor");
      }
      for (const other of others) {
        await openNote(other.page, a);
        const second = await other.context.newPage();
        await openNote(second, b);
      }

      const { page } = owner;
      await openNote(page, a, words);
      // The entry points' wording, at a width where the sidebar is pinned.
      const sidebar = page.getByRole("complementary");
      await sidebar.getByRole("tab", { name: words.myNotes, exact: true }).click();
      const cRow = await openRowMenu(page, sidebar, c.title, words);
      await expect(cRow.getByRole("menuitem", { name: words.openAlongside, exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(cRow).toBeHidden();
      const picker = await openPicker(page, words);
      await pickRow(picker, b.title).click();
      await expect(titleIn(page, "second", words)).toHaveValue(b.title, { timeout: 15_000 });

      for (const side of ["first", "second"] as const) {
        await expect(sideOf(page, side).getByRole("group", { name: words.presence, exact: true }).getByRole("button")).toHaveCount(2, { timeout: 20_000 });
      }

      // Measured, not assumed: the page and card padding between the window and the notes area.
      await page.setViewportSize({ width: 1000, height: 900 });
      await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(1000);
      const chrome = 1000 - (await notesAreaWidth(page));
      expect(Number.isInteger(chrome), `padding around the notes area: ${chrome}`).toBe(true);

      await page.setViewportSize({ width: ROW_MIN + chrome, height: 900 });
      await expect.poll(() => notesAreaWidth(page)).toBe(ROW_MIN);
      await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "row");
      for (const side of ["first", "second"] as const) await expectHeaderWhole(page, side, words);

      await page.setViewportSize({ width: ROW_MIN - 1 + chrome, height: 900 });
      await expect.poll(() => notesAreaWidth(page)).toBe(ROW_MIN - 1);
      await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "stacked");
    });
  }
});

test.describe("editing and navigation", () => {
  test("the two notes are edited independently and stay live with another browser; an upper-case ?pane= opens the same document; a reload restores both", async ({ browser }) => {
    const owner = await newUser(browser, "alice");
    const bob = await newUser(browser, "bob");
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    await shareNote(owner, b, bob.email, "editor");
    const { page } = owner;
    await openCompare(page, a, b, b.id.toUpperCase());

    await typeAtEnd(page, editorIn(page, "second"), ` second-edit ${s}`);
    await typeAtEnd(page, editorIn(page, "first"), ` first-edit ${s}`);
    await expect(editorIn(page, "second")).toContainText(`second-edit ${s}`);
    await expect(editorIn(page, "first")).toContainText(`first-edit ${s}`);
    await expect(editorIn(page, "second")).not.toContainText("first-edit");
    await expect(editorIn(page, "first")).not.toContainText("second-edit");

    await openNote(bob.page, b);
    await expect(editorIn(bob.page, "first")).toContainText(`second-edit ${s}`, { timeout: 15_000 });
    await typeAtEnd(bob.page, editorIn(bob.page, "first"), ` from-bob ${s}`);
    await expect(editorIn(page, "second")).toContainText(`from-bob ${s}`, { timeout: 15_000 });
    await expect(editorIn(page, "first")).not.toContainText("from-bob");

    await page.reload();
    await expect(titleIn(page, "first")).toHaveValue(a.title, { timeout: 15_000 });
    await expect(titleIn(page, "second")).toHaveValue(b.title, { timeout: 15_000 });
    await expect(editorIn(page, "second")).toContainText(`from-bob ${s}`, { timeout: 15_000 });
    await expect(editorIn(page, "first")).toContainText(`first-edit ${s}`);
    expect(paneOf(page)?.toLowerCase()).toBe(b.id);
  });

  test("a sidebar click opens another note first and keeps the second; the second note's own row focuses it", async ({ browser }) => {
    const owner = await newUser(browser, "alice");
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    const c = await createNoteFor(owner, `${s} charlie`, "charlie body");
    const { page } = owner;
    await openCompare(page, a, b);
    const panel = await showSidebarTab(page, "My notes");

    await rowLink(panel, c.title).click();
    await expect(titleIn(page, "first")).toHaveValue(c.title, { timeout: 15_000 });
    await expect.poll(() => pathnameOf(page)).toBe(c.path);
    expect(paneOf(page)).toBe(b.id);
    await expect(titleIn(page, "second")).toHaveValue(b.title);

    await rowLink(panel, b.title).click();
    await expect(titleIn(page, "second")).toBeFocused();
    expect(pathnameOf(page)).toBe(c.path);
    expect(paneOf(page)).toBe(b.id);
    await expect(titleIn(page, "first")).toHaveValue(c.title);
  });

  test("a link in the second note opens its target there and Back returns; a link to the first note focuses it", async ({ browser }) => {
    const owner = await newUser(browser, "alice");
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const c = await createNoteFor(owner, `${s} charlie`, "charlie body");
    const b = await createNoteFor(owner, `${s} bravo`, `See [[${c.title}]] and [[${a.title}]].`);
    const { page } = owner;
    await openCompare(page, a, b);
    const links = editorIn(page, "second").locator('[data-inline-content-type="wikilink"]');
    await expect(links).toHaveCount(2, { timeout: 15_000 });

    await links.filter({ hasText: c.title }).click();
    await expect.poll(() => paneOf(page)).toBe(c.id);
    await expect(titleIn(page, "second")).toHaveValue(c.title, { timeout: 15_000 });
    await expect(titleIn(page, "first")).toHaveValue(a.title);
    expect(pathnameOf(page)).toBe(a.path);

    await page.goBack();
    await expect.poll(() => paneOf(page)).toBe(b.id);
    await expect(titleIn(page, "second")).toHaveValue(b.title, { timeout: 15_000 });
    await expect(links).toHaveCount(2, { timeout: 15_000 });

    await links.filter({ hasText: a.title }).click();
    await expect(titleIn(page, "first")).toBeFocused();
    expect(pathnameOf(page)).toBe(a.path);
    expect(paneOf(page)).toBe(b.id);
  });

  test("the same note can't be open on both sides", async ({ browser }) => {
    const owner = await newUser(browser, "alice");
    const a = await createNoteFor(owner, `${stamp()} alpha`, "alpha body");
    const { page } = owner;
    await page.goto(`${a.path}?pane=${a.id}`);
    await expect(titleIn(page, "first")).toHaveValue(a.title, { timeout: 15_000 });
    await expect(connectedIn(page, "first")).toBeVisible({ timeout: 15_000 });
    await expect(sideOf(page, "second")).toBeAttached();
    await expect(layoutRoot(page)).toHaveCount(0);
    await expect(page.getByRole("textbox", { name: "Note title", exact: true })).toHaveCount(1);
    await expect(sideOf(page, "second")).toBeHidden();
    await expect(page.getByRole("button", { name: "Close this note", exact: true })).toHaveCount(0);
    expect(paneOf(page)).toBe(a.id);
  });

  test("✕ on the second note leaves the first with its section hash kept and its title focused; ✕ on the first leaves the second as the single note", async ({ browser }) => {
    const owner = await newUser(browser, "alice");
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    const { page } = owner;
    await openCompare(page, a, b);
    // A section link into the first note: the hash is the first note's and stays when the second closes.
    const blockId = await editorIn(page, "first").locator("[data-id]").first().getAttribute("data-id");
    expect(blockId).not.toBeNull();
    await openCompare(page, a, b, `${b.id}#b-${blockId}`);
    expect(new URL(page.url()).hash).toBe(`#b-${blockId}`);

    await sideOf(page, "second").getByRole("button", { name: "Close this note", exact: true }).click();
    await expect.poll(() => paneOf(page)).toBeNull();
    expect(new URL(page.url()).hash).toBe(`#b-${blockId}`);
    await expect(titleIn(page, "first")).toBeFocused();
    await expect(titleIn(page, "first")).toHaveValue(a.title);
    await expect(sideOf(page, "second")).toHaveCount(0);

    await openCompare(page, a, b);
    await sideOf(page, "first").getByRole("button", { name: "Close this note", exact: true }).click();
    await expect(titleIn(page, "first")).toHaveValue(b.title, { timeout: 15_000 });
    await expect.poll(() => pathnameOf(page)).toBe(b.path);
    expect(paneOf(page)).toBeNull();
    await expect(titleIn(page, "first")).toBeFocused();
    await expect(sideOf(page, "second")).toHaveCount(0);
  });
});

test.describe("errors and access", () => {
  test("a missing or in-trash note as ?pane= ends with the invalid-link toast and the parameter dropped; a malformed one is ignored", async ({ browser }) => {
    const owner = await newUser(browser, "alice");
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const trashed = await createNoteFor(owner, `${s} delta`, `trashed body ${s}`);
    const removed = await owner.page.request.delete(`/api/notes/${trashed.id}`, { headers: { Origin: E2E_ORIGIN } });
    expect(removed.status(), await removed.text()).toBeLessThan(300);
    const { page } = owner;

    for (const paneId of [randomUUID(), trashed.id]) {
      await page.goto(`${a.path}?pane=${paneId}`);
      await expect(titleIn(page, "first")).toHaveValue(a.title, { timeout: 15_000 });
      // The missing note's first request is retried before it counts as gone.
      await expect(toastWithTitle(page, INVALID_LINK)).toBeVisible({ timeout: 20_000 });
      await expect.poll(() => paneOf(page)).toBeNull();
      expect(pathnameOf(page)).toBe(a.path);
      await expect(sideOf(page, "second")).toHaveCount(0);
      await expect(page.getByText(`trashed body ${s}`)).toHaveCount(0);
    }

    await page.goto(`${a.path}?pane=not-a-note-id`);
    await expect(titleIn(page, "first")).toHaveValue(a.title, { timeout: 15_000 });
    await expect(connectedIn(page, "first")).toBeVisible({ timeout: 15_000 });
    await expect(sideOf(page, "second")).toHaveCount(0);
    await expect(layoutRoot(page)).toHaveCount(0);
    await expect(toastWithTitle(page, INVALID_LINK)).toHaveCount(0);
    expect(paneOf(page)).toBe("not-a-note-id");
  });

  test("a stranger's note as ?pane= shows nothing of it, opens no collaboration connection for it, and ends with the invalid-link toast", async ({ browser }) => {
    const owner = await newUser(browser, "alice");
    const stranger = await newUser(browser, "mallory");
    const s = stamp();
    const secret = await createNoteFor(owner, `${s} secret`, `private words ${s}`);
    const own = await createNoteFor(stranger, `${s} own`, "own body");
    const { page } = stranger;
    const sockets = countCollabSockets(page);
    const tokenRequests: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes(`/api/notes/${secret.id}/collab-token`)) tokenRequests.push(request.url());
    });

    await page.goto(`${own.path}?pane=${secret.id}`);
    await expect(titleIn(page, "first")).toHaveValue(own.title, { timeout: 15_000 });
    await expect(toastWithTitle(page, INVALID_LINK)).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => paneOf(page)).toBeNull();
    await expect(connectedIn(page, "first")).toBeVisible({ timeout: 15_000 });
    await expect(sideOf(page, "second")).toHaveCount(0);
    await expect(page.getByText(`private words ${s}`)).toHaveCount(0);
    await expect(page.getByText(secret.title)).toHaveCount(0);
    expect(tokenRequests).toEqual([]);
    expect(sockets(), "only the first note's connection").toBe(1);
  });

  test("a viewer's second note is read-only, and ✕ on the first leaves it with its heading focused", async ({ browser }) => {
    const owner = await newUser(browser, "alice");
    const viewer = await newUser(browser, "bob");
    const s = stamp();
    const b = await createNoteFor(owner, `${s} bravo`, `shared words ${s}`);
    await shareNote(owner, b, viewer.email, "viewer");
    const own = await createNoteFor(viewer, `${s} own`, "own body");
    const { page } = viewer;

    await page.goto(`${own.path}?pane=${b.id}`);
    await expect(titleIn(page, "first")).toHaveValue(own.title, { timeout: 15_000 });
    const second = sideOf(page, "second");
    await expect(second.getByRole("heading", { name: b.title, exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(second.getByText(`shared words ${s}`)).toBeVisible({ timeout: 15_000 });
    // A viewer's connected badge reads "Read-only" instead of "Connected".
    await expect(second.getByRole("status").filter({ hasText: /^Read-only$/ })).toBeVisible({ timeout: 15_000 });
    await expect(second.locator('[contenteditable="true"]')).toHaveCount(0);
    await expect(second.getByRole("textbox", { name: "Note title", exact: true })).toHaveCount(0);

    await sideOf(page, "first").getByRole("button", { name: "Close this note", exact: true }).click();
    await expect.poll(() => pathnameOf(page)).toBe(b.path);
    expect(paneOf(page)).toBeNull();
    await expect(sideOf(page, "first").getByRole("heading", { name: b.title, exact: true })).toBeFocused({ timeout: 15_000 });
  });
});

test.describe("deleting while comparing", () => {
  test("deleting the first note leaves the second as the single note at its own address", async ({ browser }) => {
    const owner = await newUser(browser, "alice");
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    const { page } = owner;
    await openCompare(page, a, b);

    await sideOf(page, "first").getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
    await expect(toastWithTitle(page, "Moved to the trash")).toBeVisible();
    await expect.poll(() => pathnameOf(page)).toBe(b.path);
    expect(paneOf(page)).toBeNull();
    await expect(titleIn(page, "first")).toHaveValue(b.title, { timeout: 15_000 });
    await expect(sideOf(page, "second")).toHaveCount(0);
  });

  test("deleting the second note from its own ⋮ or from its sidebar row drops ?pane= and keeps the first", async ({ browser }) => {
    const owner = await newUser(browser, "alice");
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    const c = await createNoteFor(owner, `${s} charlie`, "charlie body");
    const { page } = owner;

    await openCompare(page, a, b);
    await sideOf(page, "second").getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
    await expect(toastWithTitle(page, "Moved to the trash")).toBeVisible();
    await expect.poll(() => paneOf(page)).toBeNull();
    expect(pathnameOf(page)).toBe(a.path);
    await expect(titleIn(page, "first")).toHaveValue(a.title);
    await expect(sideOf(page, "second")).toHaveCount(0);

    await openCompare(page, a, c);
    const panel = await showSidebarTab(page, "My notes");
    const cRow = await openRowMenu(page, panel, c.title);
    await cRow.getByRole("menuitem", { name: "Delete", exact: true }).click();
    await expect(rowLink(panel, c.title)).toHaveCount(0, { timeout: 15_000 });
    await expect.poll(() => paneOf(page)).toBeNull();
    expect(pathnameOf(page)).toBe(a.path);
    await expect(titleIn(page, "first")).toHaveValue(a.title);
    await expect(sideOf(page, "second")).toHaveCount(0);
  });
});

test.describe("keyboard, swap and divider", () => {
  test("Ctrl+S saves a version of the note last clicked, and after a swap it follows that note", async ({ browser }) => {
    const owner = await newUser(browser, "alice");
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    const { page } = owner;
    await openCompare(page, a, b);

    await typeAtEnd(page, editorIn(page, "second"), " b1");
    await saveVersionByKeyboard(page, `second ${s}`);
    await expect.poll(() => versionNames(owner, b)).toContain(`second ${s}`);
    expect(await versionNames(owner, a)).not.toContain(`second ${s}`);

    await typeAtEnd(page, editorIn(page, "first"), " a1");
    await saveVersionByKeyboard(page, `first ${s}`);
    await expect.poll(() => versionNames(owner, a)).toContain(`first ${s}`);
    expect(await versionNames(owner, b)).not.toContain(`first ${s}`);

    await typeAtEnd(page, editorIn(page, "second"), " b2");
    await swapButton(page).click();
    await expect(titleIn(page, "first")).toHaveValue(b.title, { timeout: 15_000 });
    await expect(titleIn(page, "second")).toHaveValue(a.title, { timeout: 15_000 });
    // Available again once the first note has registered for the swapped address.
    await expect(swapButton(page)).not.toHaveAttribute("aria-disabled", "true");
    await saveVersionByKeyboard(page, `swapped ${s}`);
    await expect.poll(() => versionNames(owner, b)).toContain(`swapped ${s}`);
    expect(await versionNames(owner, a)).not.toContain(`swapped ${s}`);
  });

  test("swap exchanges the notes with keyboard focus kept on the button and no new collaboration connection", async ({ browser }) => {
    const owner = await newUser(browser, "alice");
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    const { page } = owner;
    // A different address, not only a different hash: a hash-only goto stays in the document and opens no connection.
    await openNote(page, a);
    // A section link into the first note: the swap must not carry it over to the other note.
    const blockId = await editorIn(page, "first").locator("[data-id]").first().getAttribute("data-id");
    expect(blockId).not.toBeNull();
    const sockets = countCollabSockets(page);
    await openCompare(page, a, b, `${b.id}#b-${blockId}`);
    expect(new URL(page.url()).hash).toBe(`#b-${blockId}`);
    await expect(connectedIn(page, "first")).toBeVisible({ timeout: 15_000 });
    await expect(connectedIn(page, "second")).toBeVisible({ timeout: 15_000 });
    expect(sockets(), "one connection per note").toBe(2);

    const swap = swapButton(page);
    await swap.focus();
    await page.keyboard.press("Enter");
    await expect(titleIn(page, "first")).toHaveValue(b.title, { timeout: 15_000 });
    await expect(titleIn(page, "second")).toHaveValue(a.title, { timeout: 15_000 });
    await expect.poll(() => pathnameOf(page)).toBe(b.path);
    expect(paneOf(page)).toBe(a.id);
    expect(new URL(page.url()).hash).toBe("");
    await expect(swap).toBeFocused();
    await expect(swap).not.toHaveAttribute("aria-disabled", "true");

    await expect(connectedIn(page, "first")).toBeVisible({ timeout: 15_000 });
    await expect(connectedIn(page, "second")).toBeVisible({ timeout: 15_000 });
    await typeAtEnd(page, editorIn(page, "first"), ` after-swap-b ${s}`);
    await typeAtEnd(page, editorIn(page, "second"), ` after-swap-a ${s}`);
    await expect(editorIn(page, "first")).toContainText(`after-swap-b ${s}`);
    await expect(editorIn(page, "first")).toContainText("bravo body");
    await expect(editorIn(page, "second")).toContainText(`after-swap-a ${s}`);
    await expect(editorIn(page, "second")).toContainText("alpha body");
    expect(sockets(), "the swap reused both connections").toBe(2);
  });

  test("side by side, the divider moves by arrow keys and by drag within 400 px per note, a double-click resets it, and the ratio survives a reload", async ({ browser }) => {
    const owner = await newUser(browser, "alice");
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    const { page } = owner;
    await openCompare(page, a, b);
    const sep = divider(page);
    await expect(sep).toHaveAttribute("aria-orientation", "vertical");
    const start = await dividerValue(page);
    expect(start.min).toBe(NOTE_MIN_WIDTH);
    expect(start.now).toBe(Math.round(start.content / 2));

    await sep.focus();
    await page.keyboard.press("ArrowRight");
    await expect(sep).toHaveAttribute("aria-valuenow", String(start.now + DIVIDER_STEP));
    const stored = await storedRatio(page, "split.ratio");
    expect(Number(stored)).toBe(Math.round(((start.now + DIVIDER_STEP) / start.content) * 100) / 100);

    await page.reload();
    await expect(titleIn(page, "first")).toHaveValue(a.title, { timeout: 15_000 });
    await expect(titleIn(page, "second")).toHaveValue(b.title, { timeout: 15_000 });
    await expect(sep).toHaveAttribute("aria-valuenow", String(Math.round(Number(stored) * start.content)));

    const box = await boxOf(sep);
    const y = box.y + box.height / 2;
    for (const [dx, edge] of [
      [-600, start.min],
      [600, start.max],
    ] as const) {
      const from = await boxOf(sep);
      await page.mouse.move(from.x + from.width / 2, y);
      await page.mouse.down();
      await page.mouse.move(from.x + from.width / 2 + dx, y, { steps: 8 });
      await page.mouse.up();
      await expect(sep).toHaveAttribute("aria-valuenow", String(edge));
      expect(Number(await storedRatio(page, "split.ratio"))).toBe(Math.round((edge / start.content) * 100) / 100);
    }

    await sep.dblclick();
    await expect(sep).toHaveAttribute("aria-valuenow", String(Math.round(start.content / 2)));
    expect(await storedRatio(page, "split.ratio")).toBeNull();
  });

  test("stacked, the divider is horizontal, moves with ArrowDown and by drag within 240 px per note, keeps its own ratio across a reload, and a double-click resets it", async ({ browser }) => {
    const owner = await newUser(browser, "alice", { viewport: STACKED });
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    const { page } = owner;
    await openCompare(page, a, b);
    await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "stacked");
    const sep = divider(page);
    await expect(sep).toHaveAttribute("aria-orientation", "horizontal");
    const start = await dividerValue(page);
    expect(start.min).toBe(STACKED_NOTE_MIN_HEIGHT);

    await sep.focus();
    await page.keyboard.press("ArrowDown");
    await expect(sep).toHaveAttribute("aria-valuenow", String(start.now + DIVIDER_STEP));
    const stored = await storedRatio(page, "split.ratioStacked");
    expect(Number(stored)).toBe(Math.round(((start.now + DIVIDER_STEP) / start.content) * 100) / 100);
    expect(await storedRatio(page, "split.ratio")).toBeNull();

    await page.reload();
    await expect(titleIn(page, "first")).toHaveValue(a.title, { timeout: 15_000 });
    await expect(titleIn(page, "second")).toHaveValue(b.title, { timeout: 15_000 });
    await expect(sep).toHaveAttribute("aria-valuenow", String(Math.round(Number(stored) * start.content)));

    const across = await boxOf(sep);
    const x = across.x + across.width / 2;
    for (const [targetY, edge] of [
      [5, start.min],
      [STACKED.height - 5, start.max],
    ] as const) {
      const from = await boxOf(sep);
      await page.mouse.move(x, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(x, targetY, { steps: 8 });
      await page.mouse.up();
      await expect(sep).toHaveAttribute("aria-valuenow", String(edge));
      expect(Number(await storedRatio(page, "split.ratioStacked"))).toBe(Math.round((edge / start.content) * 100) / 100);
    }
    expect(await storedRatio(page, "split.ratio")).toBeNull();

    await sep.dblclick();
    await expect(sep).toHaveAttribute("aria-valuenow", String(Math.round(start.content / 2)));
    expect(await storedRatio(page, "split.ratioStacked")).toBeNull();
  });

  for (const [layout, viewport] of [
    ["row", WIDE],
    ["stacked", STACKED],
  ] as const) {
    test(`${layout}: Sync scrolling moves the other note to the same share of its length from either note, stays on across a swap, and is off again once the second note is closed and reopened`, async ({ browser }) => {
      const owner = await newUser(browser, "alice", { viewport });
      const s = stamp();
      const lines = (word: string, n: number) => Array.from({ length: n }, (_, i) => `${word} line ${i + 1}`).join("\n\n");
      const a = await createNoteFor(owner, `${s} alpha`, lines("alpha", 90));
      const b = await createNoteFor(owner, `${s} bravo`, lines("bravo", 35));
      const { page } = owner;
      await openCompare(page, a, b);
      await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", layout);
      await expect(editorIn(page, "first")).toContainText("alpha line 90");
      await expect(editorIn(page, "second")).toContainText("bravo line 35");
      const sync = page.getByRole("button", { name: "Sync scrolling", exact: true });
      await expect(sync).toHaveAttribute("aria-pressed", "false");
      // Clearly different lengths, so following by pixels instead of by share would show.
      const first = await scrollState(page, "first");
      const second = await scrollState(page, "second");
      expect(second.range, "the second note scrolls").toBeGreaterThan(0);
      expect(first.range, "the first note is the longer one").toBeGreaterThan(2 * second.range);

      await scrollToShare(page, "second", 0.4);
      await afterFrames(page);
      expect((await scrollState(page, "first")).top, "off: the first note stays").toBe(0);
      await scrollToShare(page, "second", 0);

      await sync.click();
      await expect(sync).toHaveAttribute("aria-pressed", "true");
      await scrollToShare(page, "first", 0.5);
      await expect.poll(async () => (await scrollState(page, "second")).share).toBeCloseTo(0.5, 1);
      const firstTop = (await scrollState(page, "first")).top;
      await afterFrames(page);
      expect((await scrollState(page, "first")).top, "the second note's move doesn't scroll the first back").toBe(firstTop);

      await scrollToShare(page, "second", 0.2);
      await expect.poll(async () => (await scrollState(page, "first")).share).toBeCloseTo(0.2, 1);

      await expect(swapButton(page)).not.toHaveAttribute("aria-disabled", "true");
      await swapButton(page).click();
      await expect(titleIn(page, "first")).toHaveValue(b.title, { timeout: 15_000 });
      await expect(titleIn(page, "second")).toHaveValue(a.title, { timeout: 15_000 });
      await expect(editorIn(page, "second")).toContainText("alpha line 90");
      await expect(editorIn(page, "first")).toContainText("bravo line 35");
      await expect(sync).toHaveAttribute("aria-pressed", "true");
      await scrollToShare(page, "second", 0.7);
      await expect.poll(async () => (await scrollState(page, "first")).share).toBeCloseTo(0.7, 1);

      await sideOf(page, "second").getByRole("button", { name: "Close this note", exact: true }).click();
      await expect.poll(() => paneOf(page)).toBeNull();
      // The address changes before the page renders it: Back right away could return before the second note ever closed.
      await expect(sideOf(page, "second")).toHaveCount(0);
      await page.goBack();
      await expect(titleIn(page, "second")).toHaveValue(a.title, { timeout: 15_000 });
      await expect(sync).toHaveAttribute("aria-pressed", "false");
      await expect(editorIn(page, "second")).toContainText("alpha line 90");
      expect((await scrollState(page, "second")).range, "the reopened second note scrolls").toBeGreaterThan(0);
      const before = (await scrollState(page, "second")).top;
      await scrollToShare(page, "first", 0);
      await scrollToShare(page, "first", 0.9);
      await afterFrames(page);
      expect((await scrollState(page, "second")).top, "off after reopening: the second note stays").toBe(before);
    });
  }
});

test.describe("wheel", () => {
  test("after a press in one note the wheel scrolls it, while the other is still gliding", async ({ playwright }) => {
    // Playwright's own wheel jumps without gliding, and Chromium only keeps the wheel on a note that glides: this flag gives the
    // page a wheel gesture with the notches of a mouse.
    const browser = await playwright.chromium.launch({ args: ["--enable-gpu-benchmarking", "--enable-smooth-scrolling"] });
    try {
      const owner = await newUser(browser, "alice", { baseURL: E2E_ORIGIN });
      const s = stamp();
      const lines = (word: string) => Array.from({ length: 150 }, (_, i) => `${word} line ${i + 1}`).join("\n\n");
      const a = await createNoteFor(owner, `${s} alpha`, lines("alpha"));
      const b = await createNoteFor(owner, `${s} bravo`, lines("bravo"));
      const { page } = owner;
      await openCompare(page, a, b);
      await expect(editorIn(page, "first")).toContainText("alpha line 150");
      await expect(editorIn(page, "second")).toContainText("bravo line 150");
      const middle = async (side: Side) => {
        const box = await boxOf(sideOf(page, side));
        return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
      };
      const from = await middle("first");
      const to = await middle("second");

      // Long enough to be still running after the wheel over the second note.
      await page.evaluate(({ x, y }) => {
        const bench = (window as unknown as { chrome: { gpuBenchmarking: { MOUSE_INPUT: number; smoothScrollBy(...args: unknown[]): boolean } } }).chrome.gpuBenchmarking;
        const [pixels, pixelsPerSecond, precise] = [4000, 1000, false];
        bench.smoothScrollBy(pixels, () => document.body.setAttribute("data-gesture-ended", ""), x, y, bench.MOUSE_INPUT, "down", pixelsPerSecond, precise);
      }, from);
      await expect.poll(async () => (await scrollState(page, "first")).top, { intervals: [20] }).toBeGreaterThan(0);
      await page.mouse.click(to.x, to.y);
      for (let i = 0; i < 4; i++) await page.mouse.wheel(0, 100);
      await expect.poll(async () => (await scrollState(page, "second")).top).toBe(400);
      expect(await page.locator("body").getAttribute("data-gesture-ended"), "the first note was still being scrolled").toBeNull();
    } finally {
      await browser.close();
    }
  });
});

test.describe("small windows", () => {
  test("on a phone ?pane= is dropped, only the first note shows, its ⋮ has no compare item, and a wider window doesn't bring it back", async ({ browser }) => {
    const owner = await newUser(browser, "alice", { viewport: PHONE });
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    const { page } = owner;
    await page.goto(`${a.path}?pane=${b.id}`);
    await expect(titleIn(page, "first")).toHaveValue(a.title, { timeout: 15_000 });
    await expect.poll(() => paneOf(page)).toBeNull();
    await expect(sideOf(page, "second")).toHaveCount(0);
    await expect(page.getByText("bravo body")).toHaveCount(0);

    await page.getByRole("button", { name: "More", exact: true }).click();
    const menu = page.getByRole("menu");
    await expect(menu.getByRole("menuitem", { name: "Delete", exact: true })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Compare side by side…", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();

    await page.setViewportSize(WIDE);
    await expect(titleIn(page, "first")).toHaveValue(a.title);
    expect(paneOf(page)).toBeNull();
    await expect(sideOf(page, "second")).toHaveCount(0);
  });

  test("a window too short for two notes shows only the first and keeps ?pane=; the picker works there, the chosen note appears when there is room, and its row then opens it as the single note", async ({ browser }) => {
    const owner = await newUser(browser, "alice", { viewport: SHORT });
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    const c = await createNoteFor(owner, `${s} charlie`, "charlie body");
    const { page } = owner;

    await page.goto(`${a.path}?pane=${b.id}`);
    await expect(titleIn(page, "first")).toHaveValue(a.title, { timeout: 15_000 });
    await expect(sideOf(page, "second")).toBeAttached();
    await expect(sideOf(page, "second")).toBeHidden();
    await expect(layoutRoot(page)).toHaveCount(0);
    expect(paneOf(page)).toBe(b.id);

    await page.setViewportSize(STACKED);
    await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "stacked");
    await expect(titleIn(page, "second")).toHaveValue(b.title, { timeout: 15_000 });
    await titleIn(page, "second").focus();
    await page.setViewportSize(SHORT);
    await expect(sideOf(page, "second")).toBeHidden();
    await expect(titleIn(page, "first")).toBeFocused();

    const picker = await openPicker(page);
    await expect(pickRow(picker, c.title)).toBeVisible({ timeout: 15_000 });
    await expect(pickRow(picker, b.title)).toHaveCount(0);
    await pickRow(picker, c.title).click();
    await expect.poll(() => paneOf(page)).toBe(c.id);
    await expect(sideOf(page, "second")).toBeHidden();
    await expect(titleIn(page, "first")).toBeFocused();

    await page.setViewportSize(STACKED);
    await expect(titleIn(page, "second")).toHaveValue(c.title, { timeout: 15_000 });

    await page.setViewportSize(SHORT);
    await expect(sideOf(page, "second")).toBeHidden();
    const drawer = await openListOnCompact(page);
    const panel = await showSidebarTab(page, "My notes", drawer);
    await rowLink(panel, c.title).click();
    await expect(titleIn(page, "first")).toHaveValue(c.title, { timeout: 15_000 });
    await expect.poll(() => pathnameOf(page)).toBe(c.path);
    expect(paneOf(page)).toBeNull();
  });
});
