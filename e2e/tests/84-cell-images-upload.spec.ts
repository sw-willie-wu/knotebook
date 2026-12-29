import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { E2E_ORIGIN } from "../ports.js";
import { ADMIN, clickEndOfParagraph, editorLocator, loginAs, noteIdFromUrl, solidPng, toastWithTitle, waitForEditorSelection } from "./helpers.js";

/**
 * Images uploaded into table cells: pasted, dropped, from the `/Image` panel and from the phone toolbar. Real browser, 1440x900 unless stated.
 * - Notes are created through the API with a small table, so each case starts from the same cells (`h | c` over `ab | xy`).
 * - Files are pasted and dropped as synthetic events carrying a real `DataTransfer`; no file chooser is involved.
 * - Slow and failing uploads are made with `page.route` on the upload endpoint.
 * - The document is read from the main editor's ProseMirror state.
 */

const RUN = Date.now();
const UPLOAD_ROUTE = "**/api/notes/*/uploads";
const TABLE_MARKDOWN = "| h | c |\n| --- | --- |\n| ab | xy |\n";
const CELL_IMAGE = ".kb-cell-image";
const STATUS = '[data-kb-cell-image-part="status"]';
const PANEL = "[data-cell-image-panel]";

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
});

function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  return errors;
}

function expectNoPageErrors(errors: string[]): void {
  expect(errors.filter((m) => !m.includes("ResizeObserver loop")), "pageerror").toEqual([]);
}

interface NoteRef {
  id: string;
  path: string;
}

async function createTableNote(page: Page, label: string): Promise<NoteRef> {
  const res = await page.request.post("/api/notes", {
    headers: { Origin: E2E_ORIGIN },
    data: { title: `E2E cell upload ${label} ${RUN}`, content: TABLE_MARKDOWN },
  });
  expect(res.status(), await res.text()).toBe(201);
  const note = (await res.json()) as { id: string; slug: string; ownerHandle: string };
  return { id: note.id, path: `/n/${note.ownerHandle}/${note.slug}` };
}

async function openNote(page: Page, note: NoteRef): Promise<void> {
  await page.goto(note.path);
  await expect(page.getByRole("textbox", { name: "Note title" })).toBeVisible({ timeout: 15_000 });
  await expect(editorLocator(page).locator("td", { hasText: "ab" })).toBeVisible({ timeout: 15_000 });
}

async function startNote(page: Page, label: string): Promise<{ note: NoteRef; errors: string[] }> {
  const errors = collectPageErrors(page);
  await loginAs(page, ADMIN.email, ADMIN.password);
  const note = await createTableNote(page, label);
  await openNote(page, note);
  return { note, errors };
}

const cellParagraph = (page: Page, text: string): Locator => editorLocator(page).locator("td p, th p").filter({ hasText: new RegExp(`^${text}$`) });

/** Puts the caret at the end of the cell whose text is `text` (a click within 5 px of a column border would start a column resize). */
async function caretAtEndOfCell(page: Page, text: string): Promise<void> {
  await clickEndOfParagraph(page, cellParagraph(page, text));
}

/** Pastes `bytes` as a file in a synthetic paste event at the current caret. */
async function pasteFile(page: Page, name: string, type: string, bytes: Uint8Array): Promise<void> {
  await page.evaluate(
    ({ name, type, base64 }) => {
      const data = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([data], name, { type }));
      const target = document.querySelector('[data-testid="note-editor"] [contenteditable="true"]');
      if (!target) throw new Error("editor not found");
      const event = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
      // Firefox drops the data a constructed paste event is given.
      if (event.clipboardData?.files.length !== 1) Object.defineProperty(event, "clipboardData", { value: dt });
      target.dispatchEvent(event);
    },
    { name, type, base64: Buffer.from(bytes).toString("base64") },
  );
}

/** Drops `bytes` as a file onto the leading character of the cell whose text is `text`. */
async function dropFileOnCell(page: Page, text: string, name: string, type: string, bytes: Uint8Array): Promise<void> {
  await editorLocator(page).evaluate(
    (el, { text, name, type, base64 }) => {
      const p = Array.from(el.querySelectorAll("td p, th p")).find((n) => n.textContent === text);
      const node = p ? document.createTreeWalker(p, NodeFilter.SHOW_TEXT).nextNode() : null;
      if (!node) throw new Error(`no cell with text ${text}`);
      const range = document.createRange();
      range.setStart(node, 0);
      range.setEnd(node, 1);
      const r = range.getBoundingClientRect();
      const x = r.right;
      const y = r.top + r.height / 2;
      const data = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([data], name, { type }));
      const target = document.elementFromPoint(x, y) ?? el;
      target.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, clientX: x, clientY: y, bubbles: true, cancelable: true }));
      target.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, clientX: x, clientY: y, bubbles: true, cancelable: true }));
    },
    { text, name, type, base64: Buffer.from(bytes).toString("base64") },
  );
}

type CellItem = string | { url: string; name: string; width: number };

/** Top-level block types, and the text and inline images of every table cell. */
async function docState(page: Page): Promise<{ blocks: string[]; cells: CellItem[][] }> {
  return editorLocator(page).evaluate((el) => {
    type PmNode = {
      type: { name: string };
      isText: boolean;
      text?: string;
      attrs: Record<string, unknown>;
      firstChild: PmNode | null;
      forEach(f: (n: PmNode) => void): void;
      descendants(f: (n: PmNode) => boolean | void): void;
    };
    const view = (el as Element & { editor?: { view?: { state: { doc: PmNode } } } }).editor?.view;
    if (!view) throw new Error("no-editor");
    const blocks: string[] = [];
    view.state.doc.firstChild!.forEach((b) => void blocks.push(b.firstChild!.type.name));
    const cells: CellItem[][] = [];
    view.state.doc.descendants((n) => {
      if (n.type.name !== "tableParagraph") return true;
      const items: CellItem[] = [];
      n.forEach((c) => void items.push(c.isText ? c.text! : { url: String(c.attrs.url), name: String(c.attrs.name), width: Number(c.attrs.width) }));
      cells.push(items);
      return false;
    });
    return { blocks, cells };
  });
}

const cellsOf = async (page: Page) => (await docState(page)).cells;

/** The image of the cell whose first text is `text`, once it has loaded. */
async function loadedImage(page: Page, cellText: string): Promise<Locator> {
  const img = editorLocator(page).locator("td, th").filter({ hasText: cellText }).locator(`${CELL_IMAGE} img`).first();
  await expect(img).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => img.evaluate((e) => (e as HTMLImageElement).naturalWidth), { timeout: 15_000 }).toBeGreaterThan(0);
  return img;
}

// A placeholder's own text is part of its cell's text, so cells are not matched by text here: each case has one placeholder.
const placeholder = (page: Page): Locator => editorLocator(page).locator(`td ${CELL_IMAGE}[data-kb-pending], th ${CELL_IMAGE}[data-kb-pending]`);

/** Holds every upload request until `release()`; the held requests then go on to the server. */
async function holdUploads(page: Page): Promise<{ release: () => void; received: () => number }> {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const held: Route[] = [];
  await page.route(UPLOAD_ROUTE, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    held.push(route);
    await gate;
    await route.continue();
  });
  return { release: open, received: () => held.length };
}

async function failUploads(page: Page): Promise<void> {
  await page.route(UPLOAD_ROUTE, (route) => (route.request().method() === "POST" ? route.fulfill({ status: 500 }) : route.continue()));
}

const noToasts = (page: Page): Locator => page.getByRole("region", { name: /^Notifications/ }).getByRole("listitem");

type Rect = { x: number; y: number; width: number; height: number };
type Point = { x: number; y: number };

async function boxOf(locator: Locator): Promise<Rect> {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  return box!;
}

const centerOf = (r: Rect): Point => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });

async function moveInSteps(page: Page, from: Point, to: Point, steps: number): Promise<void> {
  for (let i = 1; i <= steps; i++) await page.mouse.move(from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps);
}

/** Presses on `from`, drags in steps over the second cell, and reports whether a drop cursor was drawn just before release. */
async function dragAcross(page: Page, from: Point, toCellText: string): Promise<{ cursors: number }> {
  const target = centerOf(await boxOf(cellParagraph(page, toCellText)));
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await moveInSteps(page, from, { x: from.x + 10, y: from.y + 10 }, 4);
  await moveInSteps(page, { x: from.x + 10, y: from.y + 10 }, target, 15);
  await moveInSteps(page, target, { x: target.x, y: target.y + 1 }, 1);
  const cursors = await page.locator('[class*="prosemirror-dropcursor"]').count();
  await page.mouse.up();
  return { cursors };
}

type DragCounter = Window & { kbDragStarts?: number; kbDragPrevented?: number };

/** Counts `dragstart` events (capture, so even a stopped one is seen) and how many of them end up default-prevented. */
async function countDragStarts(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as DragCounter;
    w.kbDragStarts = 0;
    w.kbDragPrevented = 0;
    document.addEventListener("dragstart", () => (w.kbDragStarts! += 1), true);
    window.addEventListener("dragstart", (e) => (e.defaultPrevented ? (w.kbDragPrevented! += 1) : undefined));
  });
}

const dragStarts = (page: Page) => page.evaluate(() => ({ started: (window as DragCounter).kbDragStarts, prevented: (window as DragCounter).kbDragPrevented }));

/** Selects the placeholder just pasted (the caret is right after it) and presses on its frame, outside the status box (which keeps its own presses). */
async function dragSelectedPlaceholder(page: Page, pending: Locator): Promise<{ cursors: number }> {
  await page.keyboard.press("ArrowLeft");
  await expect(pending).toHaveClass(/ProseMirror-selectednode/);
  await countDragStarts(page);
  const box = await boxOf(pending);
  return dragAcross(page, { x: box.x + 1, y: box.y + box.height / 2 }, "xy");
}

test("84-1 a screenshot pasted into a cell shows progress and lands about 160 px wide; a small image keeps its own size", async ({ page }) => {
  test.setTimeout(120_000);
  const { errors } = await startNote(page, "paste");
  const held = await holdUploads(page);

  await caretAtEndOfCell(page, "ab");
  await pasteFile(page, "shot.png", "image/png", solidPng(400, 200));
  const pending = placeholder(page);
  await expect(pending).toBeVisible({ timeout: 10_000 });
  await expect(pending.locator(STATUS).getByRole("progressbar")).toBeVisible();
  await expect(pending.locator(STATUS)).toContainText("shot.png");
  held.release();

  const wide = await loadedImage(page, "ab");
  await expect(placeholder(page)).toHaveCount(0);
  expect((await boxOf(wide)).width).toBeCloseTo(160, 0);
  expect(await wide.evaluate((e) => (e as HTMLImageElement).naturalWidth)).toBe(400);

  await caretAtEndOfCell(page, "xy");
  await pasteFile(page, "tiny.png", "image/png", solidPng(80, 80));
  const small = await loadedImage(page, "xy");
  await expect.poll(async () => (await boxOf(small)).width).toBeCloseTo(80, 0);

  const cells = await cellsOf(page);
  expect(cells[2]).toEqual(["ab", { url: expect.stringMatching(/^\/api\/uploads\//), name: "shot.png", width: 160 }]);
  expect(cells[3]).toEqual(["xy", { url: expect.stringMatching(/^\/api\/uploads\//), name: "tiny.png", width: 80 }]);
  expectNoPageErrors(errors);
});

test("84-2 a failed upload shows its reason and Retry in the cell with no toast; Retry then lands the image", async ({ page }) => {
  test.setTimeout(120_000);
  const { errors } = await startNote(page, "failure");
  await failUploads(page);

  await caretAtEndOfCell(page, "ab");
  await pasteFile(page, "shot.png", "image/png", solidPng(120, 60));
  const pending = placeholder(page);
  const status = pending.locator(STATUS);
  await expect(status).toHaveAttribute("data-upload-state", "failed", { timeout: 15_000 });
  await expect(status.locator("p.text-destructive")).toBeVisible();
  await expect(status.locator("p.text-destructive")).toHaveText("Something went wrong. Please try again.");
  const retry = status.getByRole("button", { name: /^Retry/ });
  await expect(retry).toBeVisible();
  await expect(noToasts(page)).toHaveCount(0);
  await expect(toastWithTitle(page, "Something went wrong. Please try again.")).toHaveCount(0);
  expect((await cellsOf(page))[2]).toEqual(["ab", { url: "", name: "shot.png", width: 160 }]);

  await page.unroute(UPLOAD_ROUTE);
  await expect(retry).toBeEnabled({ timeout: 15_000 });
  await retry.click();
  const img = await loadedImage(page, "ab");
  await expect(placeholder(page)).toHaveCount(0);
  await expect(noToasts(page)).toHaveCount(0);
  await expect.poll(async () => (await boxOf(img)).width).toBeCloseTo(120, 0);
  expect((await cellsOf(page))[2]).toEqual(["ab", { url: expect.stringMatching(/^\/api\/uploads\//), name: "shot.png", width: 120 }]);
  expectNoPageErrors(errors);
});

test("84-3 an image file dropped on a cell becomes a placeholder at the drop point and then the image", async ({ page }) => {
  test.setTimeout(120_000);
  const { errors } = await startNote(page, "drop");
  const held = await holdUploads(page);

  await dropFileOnCell(page, "ab", "dropped.png", "image/png", solidPng(300, 100));
  await expect(placeholder(page)).toBeVisible({ timeout: 10_000 });
  expect((await cellsOf(page))[2]).toEqual(["a", { url: "", name: "dropped.png", width: 160 }, "b"]);
  held.release();

  const img = await loadedImage(page, "ab");
  expect((await boxOf(img)).width).toBeCloseTo(160, 0);
  expect((await cellsOf(page))[2]).toEqual(["a", { url: expect.stringMatching(/^\/api\/uploads\//), name: "dropped.png", width: 160 }, "b"]);
  expectNoPageErrors(errors);
});

test("84-4 /Image in a cell opens the panel: a file from the Upload tab and an address from the Embed tab both land in the cell", async ({ page }) => {
  test.setTimeout(120_000);
  const { errors } = await startNote(page, "panel");
  const noteId = await noteIdFromUrl(page);
  const res = await page.request.post(`/api/notes/${noteId}/uploads`, {
    headers: { Origin: E2E_ORIGIN },
    multipart: { file: { name: "site.png", mimeType: "image/png", buffer: solidPng(90, 90) } },
  });
  expect(res.status()).toBe(201);
  const siteUrl = ((await res.json()) as { url: string }).url;

  await caretAtEndOfCell(page, "ab");
  await page.keyboard.type("/Image");
  const item = page.locator(".bn-suggestion-menu-item").filter({ hasText: /^Image/ }).first();
  await expect(item).toBeVisible();
  await item.click();
  const panel = page.locator(PANEL);
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("tab", { name: "Upload" })).toHaveAttribute("aria-selected", "true");
  expect(await cellsOf(page)).toEqual([["h"], ["c"], ["ab"], ["xy"]]);
  await panel.getByLabel("Choose an image file to upload").setInputFiles({ name: "chosen.png", mimeType: "image/png", buffer: solidPng(200, 100) });
  await expect(panel).toBeHidden();
  const uploaded = await loadedImage(page, "ab");
  expect((await boxOf(uploaded)).width).toBeCloseTo(160, 0);
  expect((await cellsOf(page))[2]).toEqual(["ab", { url: expect.stringMatching(/^\/api\/uploads\//), name: "chosen.png", width: 160 }]);

  await caretAtEndOfCell(page, "xy");
  await page.keyboard.type("/Image");
  await expect(item).toBeVisible();
  await item.click();
  await expect(panel).toBeVisible();
  await panel.getByRole("tab", { name: "Embed link" }).click();
  await panel.getByLabel("Link to embed").fill(`${E2E_ORIGIN}${siteUrl}`);
  await panel.getByRole("button", { name: "Embed" }).click();
  await expect(panel).toBeHidden();
  const embedded = await loadedImage(page, "xy");
  await expect.poll(async () => (await boxOf(embedded)).width).toBeCloseTo(160, 0);
  expect((await cellsOf(page))[3]).toEqual(["xy", { url: siteUrl, name: "", width: 160 }]);
  expectNoPageErrors(errors);
});

test("84-5 an uploading placeholder cannot be dragged: selected and pulled to another cell, it stays where it was", async ({ page }) => {
  test.setTimeout(120_000);
  const { errors } = await startNote(page, "uploading drag");
  const held = await holdUploads(page);

  await caretAtEndOfCell(page, "ab");
  await pasteFile(page, "slow.png", "image/png", solidPng(200, 100));
  const pending = placeholder(page);
  await expect(pending.locator(STATUS).getByRole("progressbar")).toBeVisible({ timeout: 10_000 });
  const before = await docState(page);

  const drag = await dragSelectedPlaceholder(page, pending);
  expect(drag.cursors).toBe(0);
  expect(await dragStarts(page)).toEqual({ started: 1, prevented: 1 });
  await expect(placeholder(page)).toBeVisible();
  expect(await docState(page)).toEqual(before);

  held.release();
  const img = await loadedImage(page, "ab");
  // Control: the same press-and-pull on the landed image does start a native drag, so the refusal above is the placeholder's.
  await img.click();
  await expect(editorLocator(page).locator(CELL_IMAGE)).toHaveClass(/ProseMirror-selectednode/);
  await countDragStarts(page);
  const box = await boxOf(img);
  const control = await dragAcross(page, centerOf(box), "xy");
  expect(control.cursors).toBeGreaterThan(0);
  expect((await dragStarts(page)).started).toBeGreaterThan(0);
  expectNoPageErrors(errors);
});

test("84-7 a failed placeholder cannot be dragged from its status line: no drop cursor, nothing moves, the document is unchanged", async ({ page }) => {
  test.setTimeout(120_000);
  const { errors } = await startNote(page, "failed drag");
  await failUploads(page);

  await caretAtEndOfCell(page, "ab");
  await pasteFile(page, "bad.png", "image/png", solidPng(200, 100));
  const pending = placeholder(page);
  const status = pending.locator(STATUS);
  await expect(status).toHaveAttribute("data-upload-state", "failed", { timeout: 15_000 });
  const retry = status.getByRole("button", { name: /^Retry/ });
  await expect(retry).toBeVisible();
  const before = await docState(page);

  const drag = await dragSelectedPlaceholder(page, pending);
  expect(drag.cursors).toBe(0);
  expect(await dragStarts(page)).toEqual({ started: 1, prevented: 1 });
  await expect(placeholder(page)).toBeVisible();
  await expect(status).toHaveAttribute("data-upload-state", "failed");
  expect(await docState(page)).toEqual(before);
  expectNoPageErrors(errors);
});

test("84-8 a file that is not an image is refused: pasted into a cell it leaves the cell alone, chosen in the panel it shows the reason", async ({ page }) => {
  test.setTimeout(120_000);
  const { errors } = await startNote(page, "not image");
  const before = await cellsOf(page);

  await caretAtEndOfCell(page, "ab");
  await pasteFile(page, "notes.txt", "text/plain", Buffer.from("hello"));
  // Handled the way it was before cell images: a file block after the table.
  await expect.poll(async () => (await docState(page)).blocks).toContain("file");
  await expect(editorLocator(page).locator(CELL_IMAGE)).toHaveCount(0);
  expect(await cellsOf(page)).toEqual(before);

  await caretAtEndOfCell(page, "xy");
  await page.keyboard.type("/Image");
  await page.locator(".bn-suggestion-menu-item").filter({ hasText: /^Image/ }).first().click();
  const panel = page.locator(PANEL);
  await expect(panel).toBeVisible();
  await panel.getByLabel("Choose an image file to upload").setInputFiles({ name: "doc.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n") });
  await expect(panel.getByRole("alert")).toHaveText("This file isn't an image, so it can't go in a table cell.");
  await expect(panel).toBeVisible();
  await expect(editorLocator(page).locator(CELL_IMAGE)).toHaveCount(0);
  expect((await cellsOf(page))[3]).toEqual(["xy"]);
  expectNoPageErrors(errors);
});

test("84-9 leaving the note while an image uploads: the image still lands in its cell", async ({ page }) => {
  test.setTimeout(120_000);
  // The write waits for the file to be decoded; slowed down, it always comes well after the upload's response.
  await page.addInitScript(() => {
    const decode = window.createImageBitmap.bind(window) as (blob: ImageBitmapSource) => Promise<ImageBitmap>;
    window.createImageBitmap = ((blob: ImageBitmapSource) => new Promise((resolve) => setTimeout(resolve, 500)).then(() => decode(blob))) as typeof createImageBitmap;
  });
  const { note, errors } = await startNote(page, "leave");
  const held = await holdUploads(page);

  await caretAtEndOfCell(page, "ab");
  await pasteFile(page, "away.png", "image/png", solidPng(100, 100));
  await expect(placeholder(page)).toBeVisible({ timeout: 10_000 });
  await expect.poll(() => held.received()).toBe(1);

  const posted = page.waitForResponse((r) => /\/api\/notes\/[^/]+\/uploads$/.test(new URL(r.url()).pathname) && r.request().method() === "POST");
  // A client-side navigation: a page load would end the page's scripts and with them the upload.
  await page.getByRole("button", { name: "New note", exact: true }).click();
  await expect(page).not.toHaveURL(new RegExp(note.path));
  await expect(editorLocator(page).locator("td", { hasText: "ab" })).toHaveCount(0);
  // Sent once the image is written into the note. The upload's own response comes before the write, and a page load in between drops it.
  const finished = page.waitForResponse((r) => /\/api\/uploads\/[^/]+\/finished$/.test(new URL(r.url()).pathname));
  held.release();
  expect((await posted).status()).toBe(201);
  await finished;

  await openNote(page, note);
  await expect
    .poll(async () => (await cellsOf(page))[2], { timeout: 15_000 })
    .toEqual(["ab", { url: expect.stringMatching(/^\/api\/uploads\//), name: "away.png", width: 100 }]);
  await loadedImage(page, "ab");
  expectNoPageErrors(errors);
});

test("84-10 a placeholder in a narrow sized column stays inside its cell", async ({ page }) => {
  test.setTimeout(120_000);
  const { errors } = await startNote(page, "narrow");
  await editorLocator(page).evaluate((el) => {
    type View = { state: { tr: { setNodeAttribute(pos: number, name: string, v: unknown): unknown }; doc: { descendants(f: (n: { type: { name: string } }, pos: number) => boolean | void): void } }; dispatch(tr: unknown): void };
    const view = (el as Element & { editor?: { view?: View } }).editor!.view!;
    const tr = view.state.tr;
    view.state.doc.descendants((node, pos) => {
      if (node.type.name === "tableCell" || node.type.name === "tableHeader") tr.setNodeAttribute(pos, "colwidth", [70]);
    });
    view.dispatch(tr);
  });
  const held = await holdUploads(page);

  await caretAtEndOfCell(page, "ab");
  await pasteFile(page, "a-rather-long-file-name.png", "image/png", solidPng(300, 150));
  const pending = placeholder(page);
  await expect(pending).toBeVisible({ timeout: 10_000 });
  const cell = editorLocator(page).locator("td").filter({ hasText: "ab" });
  const cellBox = await boxOf(cell);
  const box = await boxOf(pending);
  expect(box.x).toBeGreaterThanOrEqual(cellBox.x - 1);
  expect(box.x + box.width).toBeLessThanOrEqual(cellBox.x + cellBox.width + 1);
  const status = pending.locator(STATUS);
  expect(await status.evaluate((e) => e.scrollWidth <= e.clientWidth + 1)).toBe(true);

  held.release();
  const img = await loadedImage(page, "ab");
  const landed = await boxOf(img);
  const cellAfter = await boxOf(cell);
  expect(landed.x + landed.width).toBeLessThanOrEqual(cellAfter.x + cellAfter.width + 1);
  expectNoPageErrors(errors);
});

test.describe("phone width", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test("84-6 the editing toolbar's image button opens the panel in a cell; the toolbar stays and the panel sits clear of it", async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 390, height: 844 });
    const errors = collectPageErrors(page);
    await loginAs(page, ADMIN.email, ADMIN.password);
    const note = await createTableNote(page, "phone");
    await openNote(page, note);

    await cellParagraph(page, "ab").tap();
    await page.keyboard.press("End");
    await waitForEditorSelection(page);
    const toolbar = page.locator("[data-mobile-edit-toolbar]");
    await expect(toolbar).toBeVisible({ timeout: 10_000 });
    await toolbar.getByRole("button", { name: "Insert image" }).tap();

    const panel = page.locator(PANEL);
    await expect(panel).toBeVisible();
    await expect(toolbar).toBeVisible();
    const p = await boxOf(panel);
    const t = await boxOf(toolbar);
    const view = page.viewportSize()!;
    expect(p.x).toBeGreaterThanOrEqual(0);
    expect(p.x + p.width).toBeLessThanOrEqual(view.width + 1);
    expect(p.y).toBeGreaterThanOrEqual(0);
    expect(p.y + p.height <= t.y + 1 || p.y >= t.y + t.height - 1, "panel overlaps the toolbar").toBe(true);
    expect(await cellsOf(page)).toEqual([["h"], ["c"], ["ab"], ["xy"]]);

    await panel.getByLabel("Choose an image file to upload").setInputFiles({ name: "phone.png", mimeType: "image/png", buffer: solidPng(100, 100) });
    await expect(panel).toBeHidden();
    await loadedImage(page, "ab");
    expect((await cellsOf(page))[2]).toEqual(["ab", { url: expect.stringMatching(/^\/api\/uploads\//), name: "phone.png", width: 100 }]);
    expectNoPageErrors(errors);
  });
});
