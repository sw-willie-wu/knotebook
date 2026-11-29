import { expect, test, type Locator, type Page } from "@playwright/test";
import { ADMIN, clickEndOfParagraph, createNote, editorLocator, loginAs, noteIdFromUrl, solidPng, waitForEditorSelection } from "./helpers.js";

/**
 * Images inside table cells: pasting and dragging them in. Real mouse, 1440x900.
 * - Setup content is pasted as markdown; web-page and cell-image clipboards are synthetic paste events. The document is read from the main editor's ProseMirror state.
 * - Drags move in steps like `48-columns-drag.spec.ts` (press, a small move, 15 steps to the end point, a final nudge before release).
 * - Geometry is compared only as relative values or element sizes, never absolute page positions.
 */

const RUN = Date.now();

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

function originOf(page: Page): string {
  return new URL(page.url()).origin;
}

async function uploadPng(page: Page, width: number, height: number): Promise<string> {
  const noteId = await noteIdFromUrl(page);
  const res = await page.request.post(`/api/notes/${noteId}/uploads`, {
    headers: { Origin: originOf(page) },
    multipart: { file: { name: `p${width}x${height}.png`, mimeType: "image/png", buffer: solidPng(width, height) } },
  });
  expect(res.status()).toBe(201);
  return ((await res.json()) as { url: string }).url;
}

async function pasteMarkdown(page: Page, markdown: string): Promise<void> {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: originOf(page) });
  await editorLocator(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  await waitForEditorSelection(page);
  await page.evaluate((text) => navigator.clipboard.writeText(text), markdown);
  await page.keyboard.press("ControlOrMeta+v");
}

type CellItem = string | { url: string; name: string; width: number };

/** Top-level block types, and the text and inline images of every table cell, from the ProseMirror document. */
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

type Rect = { x: number; y: number; width: number; height: number };
type Point = { x: number; y: number };

/** Hovers `block` and waits until the side menu sits beside it (the click made while pasting leaves the menu on another block first). */
async function hoverForSideMenu(page: Page, block: Locator): Promise<void> {
  await block.hover();
  await expect(page.getByRole("button", { name: "Open block menu" })).toBeVisible();
  await expect(async () => {
    const menu = (await page.locator(".bn-side-menu").boundingBox()) as Rect | null;
    const box = (await block.boundingBox()) as Rect | null;
    expect(menu).not.toBeNull();
    expect(box).not.toBeNull();
    const overlap = menu!.y < box!.y + box!.height && box!.y < menu!.y + menu!.height;
    const center = menu!.x + menu!.width / 2;
    expect({ overlap, nearLeft: center > box!.x - 100 && center < box!.x + 4 }).toEqual({ overlap: true, nearLeft: true });
  }).toPass({ timeout: 5_000 });
}

async function moveInSteps(page: Page, from: Point, to: Point, steps: number): Promise<void> {
  for (let i = 1; i <= steps; i++) await page.mouse.move(from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps);
}

async function dragHandleTo(page: Page, source: Locator, end: Point, beforeUp: () => Promise<void>): Promise<void> {
  await hoverForSideMenu(page, source);
  const h = (await page.getByRole("button", { name: "Open block menu" }).boundingBox())!;
  const start = { x: h.x + h.width / 2, y: h.y + h.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  const nudge = { x: start.x + 10, y: start.y + 10 };
  await moveInSteps(page, start, nudge, 5);
  await moveInSteps(page, nudge, end, 15);
  await moveInSteps(page, end, { x: end.x, y: end.y + 1 }, 1);
  await beforeUp();
  await page.mouse.up();
}

/** The point between the first and second character of the cell whose text is `text`. */
async function pointInsideCellText(page: Page, text: string): Promise<Point> {
  return editorLocator(page).evaluate((el, t) => {
    const p = Array.from(el.querySelectorAll("td p, th p, td .bn-inline-content, th .bn-inline-content")).find((n) => n.textContent === t);
    const node = p ? document.createTreeWalker(p, NodeFilter.SHOW_TEXT).nextNode() : null;
    if (!node) throw new Error(`no cell with text ${t}`);
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, 1);
    const r = range.getBoundingClientRect();
    return { x: r.right, y: r.top + r.height / 2 };
  }, text);
}

test("83-1 dragging an image block's handle into a cell's text: an inline drop cursor before release, a 160px cell image after, one Ctrl+Z restores", async ({ page }) => {
  test.setTimeout(120_000);
  const errors = collectPageErrors(page);
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E cell images drag ${RUN}`);
  const url = await uploadPng(page, 400, 200);
  await pasteMarkdown(page, `![pic](${url})\n\n| h | c |\n| --- | --- |\n| ab | x |\n`);
  await expect.poll(async () => (await docState(page)).blocks, { timeout: 15_000 }).toEqual(expect.arrayContaining(["image", "table"]));
  const before = await docState(page);
  const img = editorLocator(page).locator(`.bn-block-outer img[src*="${url}"]`);
  await expect(img).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => img.evaluate((e) => (e as HTMLImageElement).naturalWidth), { timeout: 15_000 }).toBe(400);

  const source = editorLocator(page).locator(".bn-block-outer").filter({ has: page.locator(`img[src*="${url}"]`) }).last();
  const end = await pointInsideCellText(page, "ab");
  let cursor: { inline: number; block: number } | null = null;
  await dragHandleTo(page, source, end, async () => {
    await expect(page.locator(".prosemirror-dropcursor-inline")).toBeVisible();
    cursor = await page.evaluate(() => ({
      inline: document.querySelectorAll(".prosemirror-dropcursor-inline").length,
      block: document.querySelectorAll(".prosemirror-dropcursor-block, .prosemirror-dropcursor-vertical").length,
    }));
  });
  expect(cursor).toEqual({ inline: 1, block: 0 });

  await expect.poll(async () => (await docState(page)).cells.flat().filter((c) => typeof c === "object")).toEqual([{ url, name: "pic", width: 160 }]);
  const after = await docState(page);
  expect(after.blocks).not.toContain("image");
  expect(after.cells.find((c) => c.some((i) => typeof i === "object"))).toEqual(["a", { url, name: "pic", width: 160 }, "b"]);
  const cellImage = editorLocator(page).locator("td .kb-cell-image img, th .kb-cell-image img");
  await expect(cellImage).toBeVisible();
  const box = (await cellImage.boundingBox())!;
  expect(Math.abs(box.width - 160), JSON.stringify(box)).toBeLessThanOrEqual(1);

  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => docState(page)).toEqual(before);
  expectNoPageErrors(errors);
});

/** Playwright's keyboard paste can only carry the system clipboard's own flavours; a synthetic event is the way to give `text/html` and `text/plain` together, as a browser copy does. */
async function pasteWebClipboard(page: Page, html: string, plain: string): Promise<void> {
  await page.evaluate(
    ({ markup, text }) => {
      const dt = new DataTransfer();
      dt.setData("text/html", markup);
      dt.setData("text/plain", text);
      const target = document.querySelector('[data-testid="note-editor"] [contenteditable="true"]');
      if (!target) throw new Error("editor not found");
      target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    },
    { markup: html, text: plain },
  );
}

async function clickCell(page: Page, text: string): Promise<void> {
  const cell = editorLocator(page).locator("td, th").filter({ hasText: new RegExp(`^${text}$`) });
  await cell.first().click();
  await page.keyboard.press("End");
  await waitForEditorSelection(page);
}

async function strayInlineImages(page: Page): Promise<number> {
  return editorLocator(page).evaluate((el) => {
    type PmNode = { type: { name: string }; descendants(f: (n: PmNode, pos: number, parent: PmNode | null) => boolean | void): void };
    const view = (el as Element & { editor?: { view?: { state: { doc: PmNode } } } }).editor?.view;
    if (!view) throw new Error("no-editor");
    let stray = 0;
    view.state.doc.descendants((n, _pos, parent) => {
      if (n.type.name === "inlineImage" && parent?.type.name !== "tableParagraph") stray++;
    });
    return stray;
  });
}

async function newNoteWithTable(page: Page, title: string, markdown: (url: string) => string): Promise<string> {
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, title);
  const url = await uploadPng(page, 400, 200);
  await pasteMarkdown(page, markdown(url));
  await expect.poll(async () => (await docState(page)).blocks, { timeout: 15_000 }).toContain("table");
  return url;
}

const TABLE_MD = () => "| h | c |\n| --- | --- |\n| ab | x |\n\nafter\n";

test("83-2 a web-page clipboard (table html with an unmarked img plus TSV text) pasted into a cell and at the top level leaves the image in a cell at about 160px", async ({ page }) => {
  test.setTimeout(120_000);
  const errors = collectPageErrors(page);
  const url = await newNoteWithTable(page, `E2E cell images web paste ${RUN}`, TABLE_MD);
  const html = `<table><tbody><tr><td><img src="${url}" alt="shot"></td><td>file_name_v2.png</td></tr></tbody></table>`;

  await clickCell(page, "ab");
  await pasteWebClipboard(page, html, "\tfile_name_v2.png");
  await expect.poll(async () => (await docState(page)).cells.flat().filter((c) => typeof c === "object").length, { timeout: 15_000 }).toBe(1);
  expect((await docState(page)).cells.flat().filter((c) => typeof c === "object")).toEqual([{ url, name: "shot", width: 160 }]);
  const inCell = editorLocator(page).locator("td .kb-cell-image img, th .kb-cell-image img");
  await expect(inCell).toHaveCount(1);
  await expect(inCell.first()).toBeVisible();
  await expect.poll(async () => Math.abs(((await inCell.first().boundingBox())?.width ?? 0) - 160)).toBeLessThanOrEqual(1);

  await editorLocator(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  await waitForEditorSelection(page);
  await pasteWebClipboard(page, html, "\tfile_name_v2.png");
  await expect.poll(async () => (await docState(page)).cells.flat().filter((c) => typeof c === "object").length, { timeout: 15_000 }).toBe(2);
  const state = await docState(page);
  expect(state.cells.flat().filter((c) => typeof c === "object")).toEqual([
    { url, name: "shot", width: 160 },
    { url, name: "shot", width: 160 },
  ]);
  expect(state.blocks).not.toContain("image");
  expect(await strayInlineImages(page)).toBe(0);
  const all = editorLocator(page).locator("td .kb-cell-image img, th .kb-cell-image img");
  await expect(all).toHaveCount(2);
  for (let i = 0; i < 2; i++) {
    await expect.poll(async () => Math.abs(((await all.nth(i).boundingBox())?.width ?? 0) - 160)).toBeLessThanOrEqual(1);
  }
  expectNoPageErrors(errors);
});

test("83-3 dragging an existing image block to the end of another cell's text shows an inline cursor first, gives a 160px cell image, and one Ctrl+Z undoes it", async ({ page }) => {
  test.setTimeout(120_000);
  const errors = collectPageErrors(page);
  const url = await newNoteWithTable(page, `E2E cell images block drag ${RUN}`, (u) => `![wide](${u})\n\n${TABLE_MD()}`);
  await expect.poll(async () => (await docState(page)).blocks, { timeout: 15_000 }).toContain("image");
  const img = editorLocator(page).locator(`.bn-block-outer img[src*="${url}"]`);
  await expect.poll(() => img.evaluate((e) => (e as HTMLImageElement).naturalWidth), { timeout: 15_000 }).toBe(400);
  const before = await docState(page);

  const source = editorLocator(page).locator(".bn-block-outer").filter({ has: page.locator(`img[src*="${url}"]`) }).last();
  const end = await pointInsideCellText(page, "x");
  let inlineCursors = 0;
  await dragHandleTo(page, source, end, async () => {
    await expect(page.locator(".prosemirror-dropcursor-inline")).toBeVisible();
    inlineCursors = await page.locator(".prosemirror-dropcursor-inline").count();
  });
  expect(inlineCursors).toBe(1);

  await expect.poll(async () => (await docState(page)).cells.flat().filter((c) => typeof c === "object").length, { timeout: 15_000 }).toBe(1);
  const cellImage = editorLocator(page).locator("td .kb-cell-image img, th .kb-cell-image img");
  await expect(cellImage).toBeVisible();
  await expect.poll(async () => Math.abs(((await cellImage.boundingBox())?.width ?? 0) - 160)).toBeLessThanOrEqual(1);
  const dropped = await docState(page);
  expect(dropped.blocks).not.toContain("image");
  expect(dropped.cells.find((c) => c.some((i) => typeof i === "object"))).toEqual(["x", { url, name: "wide", width: 160 }]);

  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => docState(page)).toEqual(before);
  expectNoPageErrors(errors);
});

/** Puts a cell image of the given width into the cell whose text is `cellText`, through the same web-page paste as 83-2. */
async function putCellImage(page: Page, cellText: string, url: string, width: number): Promise<void> {
  await clickCell(page, cellText);
  await pasteWebClipboard(page, `<table><tbody><tr><td><img src="${url}" alt="pic" width="${width}"></td></tr></tbody></table>`, "");
  await expect(editorLocator(page).locator("td .kb-cell-image img, th .kb-cell-image img")).toHaveCount(1, { timeout: 15_000 });
}

test("83-4 a selected cell image dragged below a paragraph outside the table becomes an image block whose previewWidth is the old width", async ({ page }) => {
  test.setTimeout(120_000);
  const errors = collectPageErrors(page);
  const url = await newNoteWithTable(page, `E2E cell images leave ${RUN}`, TABLE_MD);
  await putCellImage(page, "x", url, 240);
  const cellImage = editorLocator(page).locator("td .kb-cell-image img, th .kb-cell-image img");
  await cellImage.click();
  await expect(editorLocator(page).locator(".kb-cell-image.ProseMirror-selectednode")).toHaveCount(1);

  const from = (await cellImage.boundingBox()) as Rect;
  const after = (await editorLocator(page).locator("p, .bn-inline-content").filter({ hasText: /^after$/ }).first().boundingBox()) as Rect;
  const start = { x: from.x + from.width / 2, y: from.y + from.height / 2 };
  const end = { x: after.x + after.width / 2, y: after.y + after.height - 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await moveInSteps(page, start, { x: start.x + 10, y: start.y + 10 }, 5);
  await moveInSteps(page, { x: start.x + 10, y: start.y + 10 }, end, 15);
  await page.mouse.up();

  await expect.poll(async () => (await docState(page)).blocks, { timeout: 15_000 }).toContain("image");
  const state = await docState(page);
  expect(state.blocks.indexOf("image")).toBeGreaterThan(state.blocks.indexOf("table"));
  expect(state.blocks.indexOf("image")).toBeGreaterThan(state.blocks.indexOf("paragraph"));
  expect(state.cells.flat().filter((c) => typeof c === "object")).toEqual([]);
  expect(await strayInlineImages(page)).toBe(0);
  const block = editorLocator(page).locator(`.bn-block-outer:has(img[src*="${url}"])`).last();
  const props = await editorLocator(page).evaluate((el) => {
    type PmNode = { type: { name: string }; attrs: Record<string, unknown>; descendants(f: (n: PmNode) => boolean | void): void };
    const view = (el as Element & { editor?: { view?: { state: { doc: PmNode } } } }).editor?.view;
    let found: Record<string, unknown> | null = null;
    view!.state.doc.descendants((n) => {
      if (n.type.name === "image") found = { url: n.attrs.url, previewWidth: n.attrs.previewWidth };
    });
    return found;
  });
  expect(props).toEqual({ url, previewWidth: 240 });
  await expect(block).toBeVisible();
  expectNoPageErrors(errors);
});

test("83-5 a copied selected cell image pastes as an image block at the top level and as a cell image in another cell", async ({ page }) => {
  test.setTimeout(120_000);
  const errors = collectPageErrors(page);
  const url = await newNoteWithTable(page, `E2E cell images copy ${RUN}`, TABLE_MD);
  await putCellImage(page, "x", url, 200);
  const cellImage = editorLocator(page).locator("td .kb-cell-image img, th .kb-cell-image img");
  await cellImage.click();
  await expect(editorLocator(page).locator(".kb-cell-image.ProseMirror-selectednode")).toHaveCount(1);
  await page.keyboard.press("ControlOrMeta+c");

  await clickEndOfParagraph(page, editorLocator(page).locator("p, .bn-inline-content").filter({ hasText: /^after$/ }).first());
  await page.keyboard.press("ControlOrMeta+v");
  await expect.poll(async () => (await docState(page)).blocks, { timeout: 15_000 }).toContain("image");
  const props = await editorLocator(page).evaluate((el) => {
    type PmNode = { type: { name: string }; attrs: Record<string, unknown>; descendants(f: (n: PmNode) => boolean | void): void };
    const view = (el as Element & { editor?: { view?: { state: { doc: PmNode } } } }).editor?.view;
    const found: Record<string, unknown>[] = [];
    view!.state.doc.descendants((n) => {
      if (n.type.name === "image") found.push({ url: n.attrs.url, previewWidth: n.attrs.previewWidth });
    });
    return found;
  });
  expect(props).toEqual([{ url, previewWidth: 200 }]);
  expect(await strayInlineImages(page)).toBe(0);

  await clickCell(page, "ab");
  await page.keyboard.press("ControlOrMeta+v");
  await expect.poll(async () => (await docState(page)).cells.flat().filter((c) => typeof c === "object").length, { timeout: 15_000 }).toBe(2);
  const state = await docState(page);
  expect(state.cells.flat().filter((c) => typeof c === "object")).toEqual([
    { url, name: "pic", width: 200 },
    { url, name: "pic", width: 200 },
  ]);
  expect(state.blocks.filter((b) => b === "image")).toHaveLength(1);
  expect(await strayInlineImages(page)).toBe(0);
  expectNoPageErrors(errors);
});

test("83-6 a table copied from rendered page content (the browser makes its img src absolute) pastes into a cell with the upload url stored relative", async ({ page }) => {
  test.setTimeout(120_000);
  const errors = collectPageErrors(page);
  const url = await newNoteWithTable(page, `E2E cell images absolute src ${RUN}`, TABLE_MD);
  await page.evaluate((src) => {
    const box = document.createElement("div");
    box.id = "e2e-copy-source";
    box.innerHTML = `<table><tbody><tr><td><img src="${src}" alt="shot" width="120"></td></tr></tbody></table>`;
    document.body.appendChild(box);
    (document.activeElement as HTMLElement | null)?.blur();
    const range = document.createRange();
    range.selectNode(box.querySelector("table")!);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  }, url);
  await page.keyboard.press("ControlOrMeta+c");
  await page.evaluate(() => document.getElementById("e2e-copy-source")!.remove());

  await page.evaluate(() => {
    const w = window as unknown as { __pastedHtml: string[] };
    w.__pastedHtml = [];
    window.addEventListener("paste", (e) => void w.__pastedHtml.push((e as ClipboardEvent).clipboardData?.getData("text/html") ?? ""), { capture: true });
  });
  await clickCell(page, "ab");
  await page.keyboard.press("ControlOrMeta+v");
  await expect.poll(async () => (await docState(page)).cells.flat().filter((c) => typeof c === "object").length, { timeout: 15_000 }).toBe(1);
  const pasted = await page.evaluate(() => (window as unknown as { __pastedHtml: string[] }).__pastedHtml);
  expect(pasted.join("\n"), "the clipboard carries the absolute form").toContain(`src="${originOf(page)}${url}"`);
  expect((await docState(page)).cells.flat().filter((c) => typeof c === "object")).toEqual([{ url, name: "shot", width: 120 }]);
  await expect(editorLocator(page).locator("td .kb-cell-image img, th .kb-cell-image img")).toBeVisible();
  expectNoPageErrors(errors);
});
