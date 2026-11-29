import { expect, test, type Locator, type Page } from "@playwright/test";
import { ADMIN, createNote, editorLocator, loginAs, noteIdFromUrl, solidPng, waitForEditorSelection } from "./helpers.js";

/**
 * Images inside table cells: pasting and dragging them in. Real mouse, 1440x900.
 * - Content is pasted as markdown through the clipboard; the document is read from the main editor's ProseMirror state.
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
