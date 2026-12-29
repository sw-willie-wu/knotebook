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
import { ADMIN, MAIN_EDITOR_SELECTOR, clickEndOfParagraph, randomEmail, reEscape } from "./helpers.js";

// #579: the side panel beside two notes. Sizes follow `apps/web/src/lib/split-layout.ts`: side by side from a notes area of
// 2 × 400 + 12 px, where an open panel and its 12 px gap come out of that area; stacked from a height of 2 × 240 + 12 px.
const STACKED_NOTE_MIN_HEIGHT = 240;
const NOTE_DRAG_MIN = 240;
// What a capped panel leaves for the notes: the first note's header, with its sidebar button, fits in it.
const NOTES_BESIDE_CAPPED_PANEL = 288;
// Pinned sidebar: side by side even with a 320 px panel open.
const ROOMY = { width: 1800, height: 900 };
// Pinned sidebar: side by side, stacked once a 320 px panel opens.
const WIDE = { width: 1440, height: 900 };
const PINNED_NARROW = { width: 1280, height: 800 };
const STACKED = { width: 800, height: 800 };
// Under 2 × 240 + 12 high: only the first note shows.
const SHORT = { width: 800, height: 480 };
const NARROWEST = { width: 640, height: 800 };

const PASSWORD = "e2e-compare-panels-pw";
const PANEL_WIDTH_KEY = "versions.panelWidth";
const CORNER_COLLAPSED_KEY = "cornerStack.collapsed";

type Side = "first" | "second";
type PanelKind = "comments" | "references" | "versions" | "chat";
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
  return `E2E cmpp ${Date.now().toString(36)}${runs.toString(36)}`;
}

/** Fresh account per test: its sidebar holds only this test's notes, and the per-user limits start empty. */
async function newUser(browser: Browser, name: string, options: BrowserContextOptions = {}): Promise<User> {
  const invite = await admin.post("/api/admin/invites", { data: { expiresInDays: 1 } });
  expect(invite.status(), await invite.text()).toBe(201);
  const { token } = (await invite.json()) as { token: string };
  const context = await browser.newContext({ viewport: ROOMY, ...options });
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

async function shareReadOnly(owner: User, note: Note, email: string): Promise<void> {
  const res = await owner.page.request.put(`/api/notes/${note.id}/shares`, { data: { email, role: "viewer" } });
  expect(res.status(), await res.text()).toBe(200);
}

async function addNoteReference(user: User, from: Note, to: Note): Promise<void> {
  const res = await user.page.request.post(`/api/notes/${from.id}/references`, { data: { targets: [{ kind: "note", noteId: to.id }] } });
  expect(res.status(), await res.text()).toBe(201);
}

const sideOf = (page: Page, side: Side): Locator => page.locator(`[data-split-side="${side}"]`);
const titleIn = (page: Page, side: Side): Locator => sideOf(page, side).getByRole("textbox", { name: "Note title", exact: true });
const editorIn = (page: Page, side: Side): Locator => page.locator(`[data-split-side="${side}"] ${MAIN_EDITOR_SELECTOR}`).first();
const layoutRoot = (page: Page): Locator => page.locator("[data-split-layout]");
const panelHost = (page: Page): Locator => page.locator("[data-split-layout] > div:last-child");
const panelOf = (page: Page, kind: PanelKind): Locator => page.getByTestId(`${kind}-panel`);
const bubbleIn = (page: Page, side: Side, kind: PanelKind): Locator => sideOf(page, side).getByTestId(`${kind}-bubble`);
const ownerLine = (panel: Locator): Locator => panel.getByTestId("panel-owner");
const sidebarOf = (page: Page): Locator => page.getByRole("complementary").filter({ has: page.getByRole("tablist", { name: "Sidebar sections" }) });
const divider = (page: Page): Locator => page.getByRole("separator", { name: "Resize the two notes", exact: true });
const swapButton = (page: Page): Locator => page.getByRole("button", { name: "Swap", exact: true });
const paneOf = (page: Page): string | null => new URL(page.url()).searchParams.get("pane");
const pathnameOf = (page: Page): string => new URL(page.url()).pathname;
const stored = (page: Page, key: string): Promise<string | null> => page.evaluate((k) => window.localStorage.getItem(k), key);

async function openCompare(page: Page, first: Note, second: Note): Promise<void> {
  await page.goto(`${first.path}?pane=${second.id}`);
  await expect(titleIn(page, "first")).toHaveValue(first.title, { timeout: 15_000 });
  await expect(titleIn(page, "second")).toHaveValue(second.title, { timeout: 15_000 });
}

async function openNote(page: Page, note: Note): Promise<void> {
  await page.goto(note.path);
  await expect(titleIn(page, "first")).toHaveValue(note.title, { timeout: 15_000 });
}

async function openPanel(page: Page, side: Side, kind: PanelKind): Promise<Locator> {
  await bubbleIn(page, side, kind).click();
  const panel = panelOf(page, kind);
  // Counted first: while one panel replaces another, both can be in the page for a moment.
  await expect(panel).toHaveCount(1, { timeout: 15_000 });
  await expect(panel).toBeVisible();
  return panel;
}

/** The panel sits beside both notes, not inside either of them. */
async function expectInHost(page: Page, kind: PanelKind): Promise<void> {
  await expect(panelHost(page).getByTestId(`${kind}-panel`)).toBeVisible();
  for (const side of ["first", "second"] as const) await expect(sideOf(page, side).getByTestId(`${kind}-panel`)).toHaveCount(0);
}

async function borderTopWidth(page: Page, side: Side): Promise<string> {
  return sideOf(page, side)
    .locator("[data-note-header-slot]")
    .first()
    .evaluate((slot) => getComputedStyle(slot.parentElement as Element).borderTopWidth);
}

async function expectOwnerEdge(page: Page, owner: Side): Promise<void> {
  const other: Side = owner === "first" ? "second" : "first";
  await expect.poll(() => borderTopWidth(page, owner), { message: `${owner} note's card marks the panel's note` }).toBe("2px");
  await expect.poll(() => borderTopWidth(page, other), { message: `${other} note's card has no mark` }).not.toBe("2px");
}

async function openRowMenu(page: Page, scope: Locator, title: string): Promise<Locator> {
  const actions = scope.getByRole("button", { name: `Note actions for ${title}`, exact: true });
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

/** A toast on screen takes the first Esc for itself. */
async function waitForNoToasts(page: Page): Promise<void> {
  await expect(page.getByRole("region", { name: /^Notifications/ }).getByRole("listitem")).toHaveCount(0, { timeout: 15_000 });
}

async function boxOf(target: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  await expect(target).toBeVisible();
  const box = await target.boundingBox();
  if (box === null) throw new Error("no bounding box");
  return box;
}

async function notesAreaBox(page: Page): Promise<{ width: number; height: number }> {
  return sideOf(page, "first").evaluate((el) => {
    const r = (el.parentElement as Element).getBoundingClientRect();
    return { width: r.width, height: r.height };
  });
}

/** The note's own scrolling area, between its header and the row below it. */
async function scrollAreaOf(editor: Locator): Promise<{ top: number; bottom: number }> {
  return editor.evaluate((el) => {
    for (let box = el.parentElement; box !== null; box = box.parentElement) {
      if (/auto|scroll/.test(getComputedStyle(box).overflowY)) {
        const r = box.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom };
      }
    }
    throw new Error("the note has no scrolling area");
  });
}

/** Moves the stacked divider until the first note is at its minimum height. */
async function firstNoteToMinimumHeight(page: Page): Promise<void> {
  const sep = divider(page);
  await expect(sep).toHaveAttribute("aria-orientation", "horizontal");
  const across = await boxOf(sep);
  const x = across.x + across.width / 2;
  await page.mouse.move(x, across.y + across.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, 5, { steps: 8 });
  await page.mouse.up();
  await expect(sep).toHaveAttribute("aria-valuenow", String(STACKED_NOTE_MIN_HEIGHT));
  await expect.poll(async () => Math.round((await boxOf(sideOf(page, "first"))).height)).toBe(STACKED_NOTE_MIN_HEIGHT);
}

/** Every value the layout attribute takes from now on, read back with `recordedLayouts`. */
async function recordLayouts(page: Page): Promise<void> {
  await layoutRoot(page).evaluate((root) => {
    const seen: (string | null)[] = [];
    (window as unknown as { __layouts: (string | null)[] }).__layouts = seen;
    // A replaced root would leave this observer with nothing to record.
    (window as unknown as { __layoutRoot: Element }).__layoutRoot = root;
    new MutationObserver(() => seen.push(root.getAttribute("data-split-layout"))).observe(root, { attributes: true, attributeFilter: ["data-split-layout"] });
  });
}

const recordedLayouts = (page: Page): Promise<(string | null)[]> => page.evaluate(() => (window as unknown as { __layouts: (string | null)[] }).__layouts);

const stackShowsBubbles = (page: Page, side: Side): Locator => sideOf(page, side).getByTestId("corner-bubbles");
const cornerToggle = (page: Page, side: Side): Locator => sideOf(page, side).getByTestId("corner-toggle");

test.describe("one panel for two notes", () => {
  test("a comments panel open before the second note opens stays with the first; references from the second take its place; closing it puts focus on the second note's button", async ({ browser }) => {
    const owner = await newUser(browser, "alice");
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    const { page } = owner;
    await openNote(page, a);
    const comments = await openPanel(page, "first", "comments");
    await expect(comments.getByText("No comments yet.")).toBeVisible({ timeout: 15_000 });

    await sidebarOf(page).getByRole("tab", { name: "My notes", exact: true }).click();
    const bRow = await openRowMenu(page, sidebarOf(page).getByRole("tabpanel"), b.title);
    await bRow.getByRole("menuitem", { name: "Open alongside", exact: true }).click();
    await expect(titleIn(page, "second")).toHaveValue(b.title, { timeout: 15_000 });
    await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "row");
    await expect(comments).toBeVisible();
    await expectInHost(page, "comments");
    await expect(ownerLine(comments)).toHaveText(`For ${a.title}`);
    await expectOwnerEdge(page, "first");

    // The panel narrows the notes area under side-by-side width, and back.
    const commentsElement = await comments.elementHandle();
    if (commentsElement === null) throw new Error("comments panel not found");
    await page.setViewportSize(WIDE);
    await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "stacked");
    await expect(comments).toBeVisible();
    await expectInHost(page, "comments");
    await page.setViewportSize(ROOMY);
    await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "row");
    expect(await commentsElement.evaluate((el) => el.isConnected), "the same comments panel across both re-flows").toBe(true);
    await expect(ownerLine(comments)).toHaveText(`For ${a.title}`);

    const references = await openPanel(page, "second", "references");
    await expect(comments).toHaveCount(0);
    await expectInHost(page, "references");
    await expect(ownerLine(references)).toHaveText(`For ${b.title}`);
    await expectOwnerEdge(page, "second");

    await typeAtEnd(page, editorIn(page, "first"), ` typed ${s}`);
    await expect(editorIn(page, "first")).toContainText(`typed ${s}`);
    await expect(references).toBeVisible();
    await expect(ownerLine(references)).toHaveText(`For ${b.title}`);

    await references.getByRole("button", { name: "Close references", exact: true }).click();
    await expect(references).toHaveCount(0);
    await expect(bubbleIn(page, "second", "references")).toBeFocused();
    await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "row");
  });

  test("a version preview and Apply change only the panel's note; Esc in the second note's preview ends that preview and leaves the panel open", async ({ browser }) => {
    const owner = await newUser(browser, "alice");
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    const { page } = owner;
    await openCompare(page, a, b);

    await typeAtEnd(page, editorIn(page, "second"), " b-own");
    await typeAtEnd(page, editorIn(page, "first"), " a-saved");
    await saveVersionByKeyboard(page, `first ${s}`);
    await typeAtEnd(page, editorIn(page, "first"), " a-later");
    await expect(editorIn(page, "first")).toContainText("a-later");

    const versions = await openPanel(page, "first", "versions");
    await expect(ownerLine(versions)).toHaveText(`For ${a.title}`);
    await versions.getByRole("button", { name: new RegExp(`^${reEscape(`first ${s}`)} \\(`) }).click();
    await expect(sideOf(page, "first").getByTestId("preview-banner")).toBeVisible({ timeout: 15_000 });
    await expect(sideOf(page, "second").getByTestId("preview-banner")).toHaveCount(0);
    await expect(editorIn(page, "second")).toContainText("b-own");

    await page.getByTestId("versions-footer").getByRole("button", { name: new RegExp(`^Apply ${reEscape(`first ${s}`)} \\(`) }).click();
    const apply = page.getByRole("dialog", { name: new RegExp(`^Apply ${reEscape(`first ${s}`)} \\(`) });
    await expect(apply).toBeVisible();
    await apply.getByRole("button", { name: "Apply without saving" }).click();
    await expect(sideOf(page, "first").getByTestId("preview-banner")).toHaveCount(0, { timeout: 15_000 });
    await expect(editorIn(page, "first")).toContainText("a-saved");
    await expect(editorIn(page, "first")).not.toContainText("a-later");
    await expect(editorIn(page, "second")).toContainText("bravo body b-own");

    await typeAtEnd(page, editorIn(page, "second"), " b-saved");
    await saveVersionByKeyboard(page, `second ${s}`);
    const secondVersions = await openPanel(page, "second", "versions");
    await expect(ownerLine(secondVersions)).toHaveText(`For ${b.title}`);
    await waitForNoToasts(page);
    await secondVersions.getByRole("button", { name: new RegExp(`^${reEscape(`second ${s}`)} \\(`) }).click();
    await expect(sideOf(page, "second").getByTestId("preview-banner")).toBeVisible({ timeout: 15_000 });
    await expect(sideOf(page, "first").getByTestId("preview-banner")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(sideOf(page, "second").getByTestId("preview-banner")).toBeHidden();
    await expect(secondVersions).toBeVisible();
    await expect(editorIn(page, "second")).toContainText("b-saved");
    await expect(editorIn(page, "first")).toContainText("a-saved");
  });

  test("a comment on a selection in the first note replaces the second note's panel; a swap takes the panel, the unsent comment and its passage to the note's new place once, with no other layout in between", async ({ browser }) => {
    const owner = await newUser(browser, "alice", { viewport: WIDE });
    const s = stamp();
    const passage = `The passage to discuss ${s}.`;
    const a = await createNoteFor(owner, `${s} alpha`, `alpha body\n\n${passage}`);
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    const { page } = owner;
    await openCompare(page, a, b);
    await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "row");

    const references = await openPanel(page, "second", "references");
    await expect(ownerLine(references)).toHaveText(`For ${b.title}`);
    // Side by side doesn't fit beside a panel at this width: stacked only because of it.
    await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "stacked");

    await editorIn(page, "first").locator(".bn-inline-content", { hasText: passage }).selectText();
    await page.getByRole("button", { name: "Comment", exact: true }).click();
    const comments = panelOf(page, "comments");
    const composer = comments.getByRole("textbox", { name: "Comment", exact: true });
    await expect(composer).toBeVisible({ timeout: 15_000 });
    await expect(references).toHaveCount(0);
    await expect(ownerLine(comments)).toHaveText(`For ${a.title}`);
    await expect(comments.getByTestId("composer-anchor")).toContainText(passage);
    const draft = `not sent yet ${s}`;
    await composer.click();
    await page.keyboard.type(draft);
    await expect(composer).toHaveValue(draft);
    await expectOwnerEdge(page, "first");

    await recordLayouts(page);
    await swapButton(page).click();
    await expect(titleIn(page, "first")).toHaveValue(b.title, { timeout: 15_000 });
    await expect(titleIn(page, "second")).toHaveValue(a.title, { timeout: 15_000 });
    await expect(swapButton(page)).not.toHaveAttribute("aria-disabled", "true");

    await expect(comments).toBeVisible({ timeout: 15_000 });
    await expectInHost(page, "comments");
    await expect(ownerLine(comments)).toHaveText(`For ${a.title}`);
    await expectOwnerEdge(page, "second");
    await expect(composer).toHaveValue(draft);
    await expect(page.getByTestId("comment-composer")).toHaveCount(1);
    await expect(page.getByTestId("composer-anchor")).toHaveCount(1);
    await expect(comments.getByTestId("composer-anchor")).toContainText(passage);
    await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "stacked");
    expect(await layoutRoot(page).evaluate((root) => root === (window as unknown as { __layoutRoot: Element }).__layoutRoot), "same layout root across the swap").toBe(true);
    expect((await recordedLayouts(page)).filter((layout) => layout !== "stacked"), "other layouts while swapping").toEqual([]);
  });

  test("✕ on the first note leaves the second with its panel; ✕ on the panel's note closes it", async ({ browser }) => {
    const owner = await newUser(browser, "alice");
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    const { page } = owner;

    await openCompare(page, a, b);
    await openPanel(page, "second", "references");
    await sideOf(page, "first").getByRole("button", { name: "Close this note", exact: true }).click();
    await expect(titleIn(page, "first")).toHaveValue(b.title, { timeout: 15_000 });
    await expect.poll(() => pathnameOf(page)).toBe(b.path);
    expect(paneOf(page)).toBeNull();
    await expect(panelOf(page, "references")).toBeVisible({ timeout: 15_000 });
    await expect(sideOf(page, "first").getByTestId("references-panel")).toHaveCount(1);
    // One note: nothing to tell apart.
    await expect(ownerLine(panelOf(page, "references"))).toHaveCount(0);

    await openCompare(page, a, b);
    await openPanel(page, "second", "references");
    await expect(ownerLine(panelOf(page, "references"))).toHaveText(`For ${b.title}`);
    await sideOf(page, "second").getByRole("button", { name: "Close this note", exact: true }).click();
    await expect.poll(() => paneOf(page)).toBeNull();
    await expect(sideOf(page, "second")).toHaveCount(0);
    await expect(titleIn(page, "first")).toHaveValue(a.title);
    await expect(panelOf(page, "references")).toHaveCount(0);
  });

  test("deleting the first note from its ⋮ while the second note's panel is open lands on the second note with that panel", async ({ browser }) => {
    const owner = await newUser(browser, "alice");
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    const { page } = owner;
    await openCompare(page, a, b);
    await openPanel(page, "second", "comments");
    await expect(ownerLine(panelOf(page, "comments"))).toHaveText(`For ${b.title}`);
    await sideOf(page, "first").getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
    await expect.poll(() => pathnameOf(page)).toBe(b.path);
    expect(paneOf(page)).toBeNull();
    await expect(titleIn(page, "first")).toHaveValue(b.title, { timeout: 15_000 });
    await expect(panelOf(page, "comments")).toBeVisible({ timeout: 15_000 });
    await expect(sideOf(page, "first").getByTestId("comments-panel")).toHaveCount(1);
  });

  test("a reference opened from the second note's panel and a link in the second note move only the second note, and its panel stays open for each next note", async ({ browser }) => {
    const owner = await newUser(browser, "alice");
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const c = await createNoteFor(owner, `${s} charlie`, "charlie body");
    const d = await createNoteFor(owner, `${s} delta`, "delta body");
    const b = await createNoteFor(owner, `${s} bravo`, `See [[${c.title}]].`);
    await addNoteReference(owner, b, d);
    const { page } = owner;
    await openCompare(page, a, b);

    const references = await openPanel(page, "second", "references");
    const noteRefs = references.getByTestId("references-category-note");
    await expect(noteRefs.getByText(d.title, { exact: true })).toBeVisible({ timeout: 15_000 });
    await noteRefs.getByRole("link", { name: "Open", exact: true }).click();
    await expect.poll(() => paneOf(page)).toBe(d.id);
    await expect(titleIn(page, "second")).toHaveValue(d.title, { timeout: 15_000 });
    expect(pathnameOf(page)).toBe(a.path);
    await expect(titleIn(page, "first")).toHaveValue(a.title);
    await expect(references).toBeVisible();
    await expect(ownerLine(references)).toHaveText(`For ${d.title}`);

    await page.goBack();
    await expect.poll(() => paneOf(page)).toBe(b.id);
    await expect(titleIn(page, "second")).toHaveValue(b.title, { timeout: 15_000 });
    await expect(ownerLine(references)).toHaveText(`For ${b.title}`);

    const link = editorIn(page, "second").locator('[data-inline-content-type="wikilink"]', { hasText: c.title });
    await expect(link).toHaveCount(1, { timeout: 15_000 });
    await link.click();
    await expect.poll(() => paneOf(page)).toBe(c.id);
    await expect(titleIn(page, "second")).toHaveValue(c.title, { timeout: 15_000 });
    expect(pathnameOf(page)).toBe(a.path);
    await expect(references).toBeVisible();
    await expect(ownerLine(references)).toHaveText(`For ${c.title}`);
    await expectOwnerEdge(page, "second");
  });

  test("with the first note read-only and the second editable, the second note's version history follows it on a swap and on ✕ on the first note", async ({ browser }) => {
    const alice = await newUser(browser, "alice");
    const bob = await newUser(browser, "bob");
    const s = stamp();
    const shared = await createNoteFor(alice, `${s} shared`, "shared body");
    await shareReadOnly(alice, shared, bob.email);
    const own = await createNoteFor(bob, `${s} own`, "own body");
    const { page } = bob;
    const readOnlyTitle = (side: Side): Locator => sideOf(page, side).getByRole("heading", { name: shared.title, exact: true });

    await page.goto(`${shared.path}?pane=${own.id}`);
    await expect(readOnlyTitle("first")).toBeVisible({ timeout: 15_000 });
    await expect(titleIn(page, "second")).toHaveValue(own.title, { timeout: 15_000 });
    const versions = await openPanel(page, "second", "versions");
    await expect(ownerLine(versions)).toHaveText(`For ${own.title}`);

    await swapButton(page).click();
    await expect(titleIn(page, "first")).toHaveValue(own.title, { timeout: 15_000 });
    await expect(readOnlyTitle("second")).toBeVisible({ timeout: 15_000 });
    await expect(versions).toBeVisible({ timeout: 15_000 });
    await expectInHost(page, "versions");
    await expect(ownerLine(versions)).toHaveText(`For ${own.title}`);
    await expectOwnerEdge(page, "first");

    await page.goto(`${shared.path}?pane=${own.id}`);
    await expect(readOnlyTitle("first")).toBeVisible({ timeout: 15_000 });
    await expect(titleIn(page, "second")).toHaveValue(own.title, { timeout: 15_000 });
    await openPanel(page, "second", "versions");
    await sideOf(page, "first").getByRole("button", { name: "Close this note", exact: true }).click();
    await expect(titleIn(page, "first")).toHaveValue(own.title, { timeout: 15_000 });
    await expect.poll(() => pathnameOf(page)).toBe(own.path);
    expect(paneOf(page)).toBeNull();
    await expect(panelOf(page, "versions")).toBeVisible({ timeout: 15_000 });
    await expect(sideOf(page, "first").getByTestId("versions-panel")).toHaveCount(1);
  });

  test("a window too short for two notes hides the second note's panel with it, and both come back when there is room", async ({ browser }) => {
    const owner = await newUser(browser, "alice", { viewport: STACKED });
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    const { page } = owner;
    await openCompare(page, a, b);
    await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "stacked");
    const comments = await openPanel(page, "second", "comments");
    await expectInHost(page, "comments");

    await page.setViewportSize(SHORT);
    await expect(sideOf(page, "second")).toBeHidden();
    await expect(layoutRoot(page)).toHaveCount(0);
    await expect(comments).toBeAttached();
    await expect(comments).toBeHidden();
    await expect(titleIn(page, "first")).toHaveValue(a.title);
    expect(paneOf(page)).toBe(b.id);

    await page.setViewportSize(STACKED);
    await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "stacked");
    await expect(titleIn(page, "second")).toHaveValue(b.title);
    await expect(comments).toBeVisible();
    await expectInHost(page, "comments");
    await expect(ownerLine(comments)).toHaveText(`For ${b.title}`);
  });
});

test.describe("panel width", () => {
  test("at 1280 with a 320 px sidebar, a 560 px panel stacks the notes and leaves each at least 240 px both ways", async ({ browser }) => {
    const owner = await newUser(browser, "alice", { viewport: PINNED_NARROW });
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    const { page } = owner;
    await openNote(page, a);
    await page.evaluate((k) => {
      window.localStorage.setItem("sidebar.width", "320");
      window.localStorage.setItem(k, "560");
    }, PANEL_WIDTH_KEY);
    await openCompare(page, a, b);
    await expect(sidebarOf(page)).toBeVisible();
    await expect.poll(async () => Math.round((await boxOf(sidebarOf(page))).width)).toBe(320);
    await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "row");

    const comments = await openPanel(page, "first", "comments");
    await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "stacked");
    await expect.poll(async () => Math.round((await boxOf(comments)).width)).toBe(560);
    for (const side of ["first", "second"] as const) {
      const box = await boxOf(sideOf(page, side));
      expect(box.width, `${side} note's width`).toBeGreaterThanOrEqual(NOTE_DRAG_MIN);
      expect(box.height, `${side} note's height`).toBeGreaterThanOrEqual(STACKED_NOTE_MIN_HEIGHT);
    }
  });

  test("at 640×800 a 560 px panel shows narrower so 288 px of notes remain with the first note's ✕ inside, and the stored width is still 560 after closing it", async ({ browser }) => {
    const owner = await newUser(browser, "alice", { viewport: NARROWEST });
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    const { page } = owner;
    await openNote(page, a);
    await page.evaluate((k) => window.localStorage.setItem(k, "560"), PANEL_WIDTH_KEY);
    await openCompare(page, a, b);
    await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "stacked");

    const comments = await openPanel(page, "first", "comments");
    await expectInHost(page, "comments");
    await expect.poll(async () => Math.round((await notesAreaBox(page)).width)).toBe(NOTES_BESIDE_CAPPED_PANEL);
    const part = await boxOf(sideOf(page, "first"));
    const close = await boxOf(sideOf(page, "first").getByRole("button", { name: "Close this note", exact: true }));
    expect(close.x + close.width, "the first note's ✕ is inside its note").toBeLessThanOrEqual(part.x + part.width);
    const shown = (await boxOf(comments)).width;
    expect(shown, "the panel's shown width").toBeLessThan(560);
    expect(shown).toBeGreaterThan(0);
    await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "stacked");
    expect(await stored(page, PANEL_WIDTH_KEY)).toBe("560");

    await comments.getByRole("button", { name: "Close comments", exact: true }).click();
    await expect(comments).toHaveCount(0);
    await expect(bubbleIn(page, "first", "comments")).toBeFocused();
    expect(await stored(page, PANEL_WIDTH_KEY)).toBe("560");
  });
});

test.describe("a note at the stacked minimum height", () => {
  test("shows only the toggle of its corner buttons; the toggle opens that note's buttons alone without storing it; when the note gets room again under a collapsed preference, focus on its button moves to its toggle", async ({ browser }) => {
    const owner = await newUser(browser, "alice", { viewport: STACKED });
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    const { page } = owner;
    await openCompare(page, a, b);
    await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "stacked");
    await expect(stackShowsBubbles(page, "first")).toBeVisible();
    await firstNoteToMinimumHeight(page);

    await expect(cornerToggle(page, "first")).toHaveAttribute("aria-expanded", "false");
    await expect(stackShowsBubbles(page, "first")).toHaveCount(0);
    await expect(stackShowsBubbles(page, "second")).toBeVisible();
    expect(await stored(page, CORNER_COLLAPSED_KEY)).toBeNull();

    await cornerToggle(page, "first").click();
    await expect(stackShowsBubbles(page, "first")).toBeVisible();
    await expect(stackShowsBubbles(page, "second")).toBeVisible();
    await cornerToggle(page, "first").click();
    await expect(stackShowsBubbles(page, "first")).toHaveCount(0);
    await expect(stackShowsBubbles(page, "second")).toBeVisible();
    expect(await stored(page, CORNER_COLLAPSED_KEY)).toBeNull();

    // The second note has room, so its toggle is the stored preference, which the short note doesn't follow.
    await cornerToggle(page, "second").click();
    await expect(stackShowsBubbles(page, "second")).toHaveCount(0);
    await expect.poll(() => stored(page, CORNER_COLLAPSED_KEY)).toBe("1");
    await cornerToggle(page, "first").click();
    await expect(stackShowsBubbles(page, "first")).toBeVisible();
    await expect(stackShowsBubbles(page, "second")).toHaveCount(0);
    expect(await stored(page, CORNER_COLLAPSED_KEY)).toBe("1");

    await bubbleIn(page, "first", "versions").focus();
    await expect(bubbleIn(page, "first", "versions")).toBeFocused();
    await page.setViewportSize(WIDE);
    await expect(layoutRoot(page)).toHaveAttribute("data-split-layout", "row");
    await expect(stackShowsBubbles(page, "first")).toHaveCount(0);
    await expect(cornerToggle(page, "first")).toBeFocused();
  });

  test("the / and [[ menus and the formatting and link toolbars open inside the short note's scrolling area, covering neither its header nor the other note", async ({ browser }, testInfo) => {
    const owner = await newUser(browser, "alice", { viewport: STACKED });
    const s = stamp();
    const firstLine = `first paragraph ${s}`;
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    const a = await createNoteFor(
      owner,
      `${s} alpha`,
      [firstLine, `pick these words ${s}`, `[an outside link](https://example.com/kn-${Date.now()})`, ...Array.from({ length: 12 }, (_, i) => `line ${i + 1}`)].join("\n\n"),
    );
    const { page } = owner;
    await openCompare(page, a, b);
    await firstNoteToMinimumHeight(page);
    const area = await scrollAreaOf(editorIn(page, "first"));
    // Kept with the test's output: what these look like is what docs/known-limitations/compare-view.md describes.
    const expectInsideArea = async (name: string, popover: Locator) => {
      const box = await boxOf(popover);
      await page.screenshot({ path: testInfo.outputPath(`${name}.png`) });
      expect(box.y, `${name} top ${box.y}, scrolling area ${JSON.stringify(area)}`).toBeGreaterThanOrEqual(area.top - 1);
      expect(box.y + box.height, `${name} bottom ${box.y + box.height}, scrolling area ${JSON.stringify(area)}`).toBeLessThanOrEqual(area.bottom + 1);
    };

    await clickEndOfParagraph(page, editorIn(page, "first").locator(".bn-inline-content", { hasText: firstLine }));
    await page.keyboard.press("Enter");
    await page.keyboard.type("/");
    const menu = page.locator(".bn-suggestion-menu");
    await expect(menu).toBeVisible();
    await expectInsideArea("slash-menu", menu);
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();

    await page.keyboard.type("[[");
    await expect(menu).toBeVisible();
    await expect(menu.getByText(b.title, { exact: true })).toBeAttached({ timeout: 10_000 });
    await expectInsideArea("link-menu", menu);
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");
    await expect(menu).toBeHidden();

    await editorIn(page, "first").locator(".bn-inline-content", { hasText: `pick these words ${s}` }).selectText();
    const formatting = page.locator(".bn-formatting-toolbar");
    await expect(formatting).toBeVisible();
    await expectInsideArea("formatting-toolbar", formatting);
    await page.keyboard.press("ArrowRight");

    await editorIn(page, "first").locator('a[data-inline-content-type="link"]', { hasText: "an outside link" }).hover();
    const linkToolbar = page.locator(".bn-link-toolbar");
    await expect(linkToolbar).toBeVisible();
    await expectInsideArea("link-toolbar", linkToolbar);
  });
});

// Chat is a site-wide switch, and the corner stacks counted above have no chat button: it is on only around these tests.
test.describe("chat beside two notes", () => {
  const provider = `E2E compare chat provider ${Date.now().toString(36)}`;
  let chatWasOn = false;

  test.beforeAll(async () => {
    const settings = await admin.get("/api/admin/ai/chat/settings");
    expect(settings.status(), await settings.text()).toBe(200);
    chatWasOn = ((await settings.json()) as { enabled: boolean }).enabled;
    const created = await admin.post("/api/admin/ai/providers", { data: { name: provider, type: "openai_compatible", baseUrl: "http://ai-stub:9500/chat" } });
    expect(created.ok(), await created.text()).toBe(true);
    const { id: providerId } = (await created.json()) as { id: string };
    const model = await admin.post("/api/admin/ai/models", {
      data: { providerId, modelId: "e2e-compare-chat-model", displayName: `${provider} model`, isDefault: false, enabled: true },
    });
    expect(model.ok(), await model.text()).toBe(true);
    const { id: modelId } = (await model.json()) as { id: string };
    const check = await admin.post(`/api/admin/ai/models/${modelId}/tool-check`, { timeout: 30_000 });
    expect(check.status(), await check.text()).toBe(200);
    expect(((await check.json()) as { result: string }).result).toBe("supported");
    const on = await admin.patch("/api/admin/ai/chat/settings", { data: { enabled: true } });
    expect(on.status(), await on.text()).toBe(200);
  });

  test.afterAll(async () => {
    const restored = await admin.patch("/api/admin/ai/chat/settings", { data: { enabled: chatWasOn } });
    expect(restored.status(), await restored.text()).toBe(200);
    const listed = await admin.get("/api/admin/ai/providers");
    expect(listed.status()).toBe(200);
    const { providers } = (await listed.json()) as { providers: Array<{ id: string; name: string }> };
    for (const made of providers.filter((p) => p.name === provider)) {
      const disabled = await admin.patch(`/api/admin/ai/providers/${made.id}`, { data: { enabled: false } });
      expect(disabled.status(), await disabled.text()).toBe(200);
    }
  });

  test("a conversation open beside the second note goes with it on a swap, and to the first place when the first note is closed", async ({ browser }) => {
    const owner = await newUser(browser, "alice", { viewport: WIDE });
    const s = stamp();
    const a = await createNoteFor(owner, `${s} alpha`, "alpha body");
    const b = await createNoteFor(owner, `${s} bravo`, "bravo body");
    const { page } = owner;
    await openCompare(page, a, b);

    const chat = await openPanel(page, "second", "chat");
    await chat.getByRole("button", { name: "New chat", exact: true }).click();
    await expect(page.getByTestId("chat-panel-notice")).toHaveText(`Added ‹${b.title}› to this conversation's references.`);
    const question = `hello ${s}`;
    const input = chat.getByRole("textbox", { name: "Ask a question…", exact: true });
    await input.fill(question);
    await expect(chat.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
    await input.press("Enter");
    const heading = chat.getByRole("heading", { level: 2 });
    await expect(heading).toHaveText(question, { timeout: 20_000 });
    // The stub model's answer to a question with no keyword in it.
    await expect(chat).toContainText("E2E rewritten text", { timeout: 20_000 });
    await expect(ownerLine(chat)).toHaveText(`For ${b.title}`);
    await expectOwnerEdge(page, "second");

    await expect(swapButton(page)).not.toHaveAttribute("aria-disabled", "true");
    await swapButton(page).click();
    await expect(titleIn(page, "first")).toHaveValue(b.title, { timeout: 15_000 });
    await expect(titleIn(page, "second")).toHaveValue(a.title, { timeout: 15_000 });
    await expect(chat).toHaveCount(1, { timeout: 15_000 });
    await expectInHost(page, "chat");
    await expect(ownerLine(chat)).toHaveText(`For ${b.title}`);
    await expect(heading).toHaveText(question);
    await expect(chat).toContainText("E2E rewritten text");
    await expectOwnerEdge(page, "first");

    await expect(swapButton(page)).not.toHaveAttribute("aria-disabled", "true");
    await swapButton(page).click();
    await expect(titleIn(page, "first")).toHaveValue(a.title, { timeout: 15_000 });
    await expect(titleIn(page, "second")).toHaveValue(b.title, { timeout: 15_000 });
    await expect(chat).toHaveCount(1, { timeout: 15_000 });
    await expect(ownerLine(chat)).toHaveText(`For ${b.title}`);
    await expectOwnerEdge(page, "second");

    await sideOf(page, "first").getByRole("button", { name: "Close this note", exact: true }).click();
    await expect(titleIn(page, "first")).toHaveValue(b.title, { timeout: 15_000 });
    await expect.poll(() => pathnameOf(page)).toBe(b.path);
    expect(paneOf(page)).toBeNull();
    await expect(chat).toHaveCount(1, { timeout: 15_000 });
    await expect(sideOf(page, "first").getByTestId("chat-panel")).toHaveCount(1);
    await expect(heading).toHaveText(question);
    await expect(chat).toContainText("E2E rewritten text");
    await expect(ownerLine(chat)).toHaveCount(0);
  });
});
