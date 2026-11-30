import { expect, test, type Locator, type Page } from "@playwright/test";
import { ADMIN, createNote, editorLocator, loginAs, noteIdFromUrl, solidPng, waitForEditorSelection } from "./helpers.js";

/**
 * - Cell images are made by pasting a table whose `<img>` already carries `data-inline-content-type="inlineImage"` (a clipboard with
 *   only `text/html`); the image is an asset the app itself serves, so it loads and has a size.
 * - Selection state is read from the main editor's ProseMirror state (`view.dom.editor.view`).
 * - Every case collects `pageerror` and asserts there is none at the end (`ResizeObserver loop` is a known benign browser message, excluded).
 */

const RUN = Date.now();
const IMAGE_SRC = "/icon-192.png";
const CELL_IMAGE = ".kb-cell-image";
const TOOLBAR = ".bn-formatting-toolbar";

function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(`${e.message}\n${e.stack ?? ""}`));
  return errors;
}

function expectNoPageErrors(errors: string[]): void {
  expect(errors.filter((m) => !m.includes("ResizeObserver loop")), "pageerror").toEqual([]);
}

async function startNote(page: Page, label: string): Promise<string[]> {
  const errors = collectPageErrors(page);
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E cell images ${label} ${RUN}`);
  return errors;
}

/** `cells`: one row; each cell's HTML. */
async function pasteTable(page: Page, cells: string[]): Promise<void> {
  await pasteTableHtml(page, `<table><tbody><tr>${cells.map((c) => `<td>${c}</td>`).join("")}</tr></tbody></table>`);
}

async function pasteTableHtml(page: Page, html: string): Promise<void> {
  const chromium = page.context().browser()?.browserType().name() === "chromium";
  if (chromium) await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(page.url()).origin });
  await editorLocator(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  await waitForEditorSelection(page);
  if (chromium) {
    await page.evaluate(async (h) => {
      await navigator.clipboard.write([new ClipboardItem({ "text/html": new Blob([h], { type: "text/html" }) })]);
    }, html);
    await page.keyboard.press("ControlOrMeta+v");
  } else {
    // Playwright can't grant clipboard permissions in Firefox or WebKit, and Firefox drops the data of a constructed paste event.
    // ProseMirror's pasteHTML runs transformPastedHTML and the parse rules but skips the editor's own paste handler; these cases
    // only need the table in place.
    await editorLocator(page).evaluate((el, h) => {
      (el as Element & { editor?: { view?: { pasteHTML(html: string): boolean } } }).editor!.view!.pasteHTML(h);
    }, html);
  }
  const img = editorLocator(page).locator(`${CELL_IMAGE} img`).first();
  await expect(img).toBeVisible({ timeout: 10_000 });
  await expect.poll(() => img.evaluate((el) => (el as HTMLImageElement).naturalWidth), { timeout: 10_000 }).toBeGreaterThan(0);
}

const imageHtml = (width: number) => `<img data-inline-content-type="inlineImage" src="${IMAGE_SRC}" width="${width}" alt="icon">`;

interface SelectionInfo {
  type: string;
  node: string | null;
  parent: string;
  before: string | null;
  after: string | null;
  cellText: string;
}

async function selectionInfo(page: Page): Promise<SelectionInfo | string> {
  return editorLocator(page).evaluate((el) => {
    type N = { type: { name: string }; text?: string; textContent: string };
    type Sel = { toJSON(): { type: string }; node?: N; $from: { parent: N; nodeBefore: N | null; nodeAfter: N | null } };
    const view = (el as Element & { editor?: { view?: { state: { selection: Sel } } } }).editor?.view;
    if (!view) return "no-editor";
    const sel = view.state.selection;
    const name = (n: N | null) => (n === null ? null : n.type.name === "text" ? `text:${n.text}` : n.type.name);
    return {
      type: sel.toJSON().type,
      node: sel.node ? sel.node.type.name : null,
      parent: sel.$from.parent.type.name,
      before: name(sel.$from.nodeBefore),
      after: name(sel.$from.nodeAfter),
      cellText: sel.$from.parent.textContent,
    };
  });
}

/** Each table paragraph's content, an image written as `[img]`, cells joined by ` | `. */
async function cellsOf(page: Page): Promise<string> {
  return editorLocator(page).evaluate((el) => {
    type N = { type: { name: string }; text?: string; forEach(f: (c: N) => void): void; descendants(f: (n: N) => boolean | void): void };
    const view = (el as Element & { editor?: { view?: { state: { doc: N } } } }).editor?.view;
    if (!view) return "no-editor";
    const out: string[] = [];
    view.state.doc.descendants((n) => {
      if (n.type.name !== "tableParagraph") return true;
      let s = "";
      n.forEach((c) => {
        s += c.type.name === "inlineImage" ? "[img]" : (c.text ?? `<${c.type.name}>`);
      });
      out.push(s);
      return false;
    });
    return out.join(" | ");
  });
}

/** Like `cellsOf` per table cell: paragraphs inside one cell joined by `/`, cells by ` | `. */
async function cellsByCell(page: Page): Promise<string> {
  return editorLocator(page).evaluate((el) => {
    type N = { type: { name: string }; text?: string; forEach(f: (c: N) => void): void; descendants(f: (n: N) => boolean | void): void };
    const view = (el as Element & { editor?: { view?: { state: { doc: N } } } }).editor?.view;
    if (!view) return "no-editor";
    const out: string[] = [];
    view.state.doc.descendants((n) => {
      if (n.type.name !== "tableCell" && n.type.name !== "tableHeader") return true;
      const paragraphs: string[] = [];
      n.forEach((p) => {
        let s = "";
        p.forEach((c) => {
          s += c.type.name === "inlineImage" ? "[img]" : (c.text ?? `<${c.type.name}>`);
        });
        paragraphs.push(s);
      });
      out.push(paragraphs.join("/"));
      return false;
    });
    return out.join(" | ");
  });
}

test.describe("82 table cell images: selection and keyboard", () => {
  test("82-1 clicking a cell image frames it, the toolbar has only a delete button, the table handles, side menu and comments raise no error, Esc hides the toolbar and clicking elsewhere ends the selection", async ({ page }) => {
    const errors = await startNote(page, "select");
    await pasteTable(page, [`a${imageHtml(120)}b`, "c"]);
    expect(await cellsOf(page)).toBe("a[img]b | c");
    const wrapper = editorLocator(page).locator(CELL_IMAGE).first();

    await wrapper.locator("img").click();
    await expect(wrapper).toHaveClass(/ProseMirror-selectednode/);
    await expect.poll(() => selectionInfo(page)).toMatchObject({ type: "node", node: "inlineImage" });
    const frame = await wrapper.evaluate((el) => {
      const s = getComputedStyle(el);
      return { style: s.outlineStyle, width: s.outlineWidth };
    });
    expect(frame).toEqual({ style: "solid", width: "2px" });

    const toolbar = page.locator(TOOLBAR);
    await expect(toolbar).toBeVisible();
    await expect(toolbar.locator("button")).toHaveCount(1);
    await expect(toolbar.locator("button[data-kb-cell-image-delete]")).toHaveCount(1);

    const table = editorLocator(page).locator("table").first();
    const cellC = table.locator("td").nth(1);
    await cellC.hover();
    await expect(page.locator(".bn-table-handle").first()).toBeVisible();
    await page.mouse.move(0, 0);
    await wrapper.hover();
    await expect(page.locator(".bn-side-menu")).toBeVisible();
    await expect(wrapper).toHaveClass(/ProseMirror-selectednode/);
    await expect(toolbar.locator("button")).toHaveCount(1);

    // Esc hides the toolbar and keeps the selection, as it does for a selected image block.
    await page.keyboard.press("Escape");
    await expect(toolbar).toHaveCount(0);
    await expect.poll(() => selectionInfo(page)).toMatchObject({ type: "node", node: "inlineImage" });
    await expect(wrapper).toHaveClass(/ProseMirror-selectednode/);

    await page.getByTestId("comments-bubble").click();
    await expect(page.getByTestId("comments-panel")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("comments-bubble").click();
    await expect(page.getByTestId("comments-panel")).toHaveCount(0);

    await wrapper.locator("img").click();
    await expect(wrapper).toHaveClass(/ProseMirror-selectednode/);
    await expect(toolbar.locator("button[data-kb-cell-image-delete]")).toHaveCount(1);
    await cellC.click();
    await expect.poll(() => selectionInfo(page)).toMatchObject({ type: "text", parent: "tableParagraph", cellText: "c" });
    await expect(wrapper).not.toHaveClass(/ProseMirror-selectednode/);
    await expect(toolbar).toHaveCount(0);
    expect(await cellsOf(page)).toBe("a[img]b | c");
    expectNoPageErrors(errors);
  });

  test("82-2 with the caret after an image at the end of a cell, arrow keys select the image and then pass it, and typing after it stays in the cell", async ({ page }) => {
    const errors = await startNote(page, "arrows");
    await pasteTable(page, [`a${imageHtml(120)}`, "c"]);
    expect(await cellsOf(page)).toBe("a[img] | c");
    const wrapper = editorLocator(page).locator(CELL_IMAGE).first();

    await caretAtEndOfFirstCell(page);
    const afterImage = { type: "text", parent: "tableParagraph", before: "inlineImage", after: null };
    const beforeImage = { type: "text", parent: "tableParagraph", before: "text:a", after: "inlineImage" };
    const imageSelected = { type: "node", node: "inlineImage" };
    await expect.poll(() => selectionInfo(page)).toMatchObject(afterImage);

    await page.keyboard.press("ArrowLeft");
    await expect.poll(() => selectionInfo(page)).toMatchObject(imageSelected);
    await expect(wrapper).toHaveClass(/ProseMirror-selectednode/);
    await page.keyboard.press("ArrowLeft");
    await expect.poll(() => selectionInfo(page)).toMatchObject(beforeImage);
    await expect(wrapper).not.toHaveClass(/ProseMirror-selectednode/);

    await page.keyboard.press("ArrowRight");
    await expect.poll(() => selectionInfo(page)).toMatchObject(imageSelected);
    await expect(wrapper).toHaveClass(/ProseMirror-selectednode/);
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => selectionInfo(page)).toMatchObject(afterImage);
    await expect(wrapper).not.toHaveClass(/ProseMirror-selectednode/);

    await page.keyboard.type("xy");
    await expect.poll(() => cellsOf(page)).toBe("a[img]xy | c");
    expectNoPageErrors(errors);
  });
});

const HANDLE = '[data-kb-cell-image-part="handle"]';

type PMNode = {
  type: { name: string };
  attrs: Record<string, unknown>;
  nodeSize: number;
  childCount: number;
  child(i: number): PMNode;
  descendants(f: (n: PMNode, pos: number) => boolean | void): void;
};
type PMView = {
  state: { doc: PMNode & { toJSON(): unknown }; tr: { setNodeAttribute(pos: number, name: string, value: unknown): unknown } };
  dispatch(tr: unknown): void;
};
type EditorElement = Element & { editor?: { view?: PMView } };

/** Sets every cell's `colwidth` column by column (`null`: no width) in every table; tables without merged cells only. */
async function setColumnWidths(page: Page, widths: (number | null)[]): Promise<void> {
  await editorLocator(page).evaluate((el, w) => {
    const view = (el as EditorElement).editor!.view!;
    const tr = view.state.tr;
    view.state.doc.descendants((table, pos) => {
      if (table.type.name !== "table") return true;
      let rowPos = pos + 1;
      for (let r = 0; r < table.childCount; r++) {
        const row = table.child(r);
        let cellPos = rowPos + 1;
        for (let c = 0; c < row.childCount; c++) {
          const width = w[c];
          tr.setNodeAttribute(cellPos, "colwidth", width === null || width === undefined ? null : [width]);
          cellPos += row.child(c).nodeSize;
        }
        rowPos += row.nodeSize;
      }
      return false;
    });
    view.dispatch(tr);
  }, widths);
}

/** Stored `width` of every cell image, in document order. */
async function imageWidths(page: Page): Promise<number[]> {
  return editorLocator(page).evaluate((el) => {
    const out: number[] = [];
    (el as EditorElement).editor!.view!.state.doc.descendants((n) => {
      if (n.type.name === "inlineImage") out.push(n.attrs.width as number);
    });
    return out;
  });
}

async function docJson(page: Page): Promise<string> {
  return editorLocator(page).evaluate((el) => JSON.stringify((el as EditorElement).editor!.view!.state.doc.toJSON()));
}

/** Horizontal padding plus borders of `cell`. */
async function chromeOf(cell: Locator): Promise<number> {
  return cell.evaluate((el) => {
    const s = getComputedStyle(el);
    return [s.paddingLeft, s.paddingRight, s.borderLeftWidth, s.borderRightWidth].reduce((sum, v) => sum + (Number.parseFloat(v) || 0), 0);
  });
}

const centerOf = (box: { x: number; y: number; width: number; height: number }) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });

/** Mouse drag in `steps` moves; returns the most `.prosemirror-dropcursor-*` elements seen while moving. */
async function mouseDrag(page: Page, from: { x: number; y: number }, dx: number, steps = 12): Promise<number> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  let cursors = 0;
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(from.x + (dx * i) / steps, from.y);
    cursors = Math.max(cursors, await page.locator('[class*="prosemirror-dropcursor"]').count());
  }
  await page.mouse.up();
  return cursors;
}

async function selectImage(wrapper: Locator): Promise<Locator> {
  await wrapper.locator("img").click();
  await expect(wrapper).toHaveClass(/ProseMirror-selectednode/);
  const handle = wrapper.locator(HANDLE);
  await expect(handle).toBeVisible();
  return handle;
}

type DragCounter = Window & { kbDragStarts?: number };

test.describe("82 table cell images: width and resize", () => {
  test("82-3 dragging the handle of a selected image 120px right widens it without a drop cursor, a native drag or moving it, and changes only its width", async ({ page }) => {
    const errors = await startNote(page, "resize");
    await pasteTable(page, [`a${imageHtml(120)}`, "c"]);
    const wrapper = editorLocator(page).locator(CELL_IMAGE).first();
    const handle = await selectImage(wrapper);
    const before = await docJson(page);
    const boxBefore = (await wrapper.boundingBox())!;
    await page.evaluate(() => {
      (window as DragCounter).kbDragStarts = 0;
      document.addEventListener("dragstart", () => ((window as DragCounter).kbDragStarts! += 1), true);
    });

    const cursors = await mouseDrag(page, centerOf((await handle.boundingBox())!), 120);
    expect(cursors).toBe(0);
    expect(await page.evaluate(() => (window as DragCounter).kbDragStarts)).toBe(0);
    await expect.poll(() => imageWidths(page)).toEqual([240]);
    const boxAfter = (await wrapper.boundingBox())!;
    expect(Math.abs(boxAfter.x - boxBefore.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(boxAfter.y - boxBefore.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(boxAfter.width - 240)).toBeLessThanOrEqual(1);
    const after = await docJson(page);
    expect(after.split('"width":240').length).toBe(2);
    expect(after.replace('"width":240', '"width":120')).toBe(before);
    expect(await cellsOf(page)).toBe("a[img] | c");
    expectNoPageErrors(errors);
  });

  test("82-4 in a sized column, dragging the image past the column width widens the column to the image plus the cell's padding and borders", async ({ page }) => {
    const errors = await startNote(page, "column");
    await pasteTable(page, [imageHtml(120), "c"]);
    await setColumnWidths(page, [150, null]);
    const cell = editorLocator(page).locator("td").first();
    await expect(cell).toHaveAttribute("colwidth", "150");
    const wrapper = editorLocator(page).locator(CELL_IMAGE).first();
    const handle = await selectImage(wrapper);
    const chrome = await chromeOf(cell);
    expect(chrome).toBeGreaterThan(0);

    await mouseDrag(page, centerOf((await handle.boundingBox())!), 80);
    await expect.poll(() => imageWidths(page)).toEqual([200]);
    await expect(cell).toHaveAttribute("colwidth", String(200 + Math.ceil(chrome)));
    const img = (await wrapper.locator("img").boundingBox())!;
    const td = (await cell.boundingBox())!;
    expect(Math.abs(img.width - 200)).toBeLessThanOrEqual(1);
    expect(td.width).toBeGreaterThanOrEqual(img.width + chrome - 1);
    expectNoPageErrors(errors);
  });

  test("82-5 narrowing the column with the table's own border handle shrinks the image on screen but keeps its width; widening it back restores the image", async ({ page }) => {
    const errors = await startNote(page, "border");
    await pasteTable(page, [imageHtml(120), "c"]);
    await setColumnWidths(page, [200, null]);
    const cell = editorLocator(page).locator("td").first();
    const img = editorLocator(page).locator(`${CELL_IMAGE} img`).first();
    const chrome = await chromeOf(cell);
    const colwidth = async () => Number((await cell.getAttribute("colwidth")) ?? "0");

    const border = async () => {
      const box = (await cell.boundingBox())!;
      return { x: box.x + box.width - 2, y: box.y + box.height / 2 };
    };
    const at = await border();
    await page.mouse.move(at.x - 20, at.y);
    await page.mouse.move(at.x, at.y);
    await expect(editorLocator(page).locator(".column-resize-handle")).toHaveCount(1);
    await mouseDrag(page, at, -140);
    await expect.poll(colwidth).toBeLessThan(120);
    const narrow = await colwidth();
    // Firefox's box can come out a few hundred-thousandths of a pixel over.
    await expect.poll(async () => (await img.boundingBox())!.width).toBeLessThanOrEqual(narrow - chrome + 1.5);
    expect(await imageWidths(page)).toEqual([120]);

    const back = await border();
    await page.mouse.move(back.x - 20, back.y);
    await page.mouse.move(back.x, back.y);
    await expect(editorLocator(page).locator(".column-resize-handle")).toHaveCount(1);
    await mouseDrag(page, back, 160);
    await expect.poll(colwidth).toBeGreaterThan(120 + chrome);
    await expect.poll(async () => Math.round((await img.boundingBox())!.width)).toBe(120);
    expect(await imageWidths(page)).toEqual([120]);
    expectNoPageErrors(errors);
  });

  test("82-6 automatic-layout columns grow to the image, a merged cell without widths shows the image at its width, and wide tables scroll instead of widening the text column", async ({ page }) => {
    const errors = await startNote(page, "layout auto");
    await pasteTable(page, [imageHtml(400), "c"]);
    const cell = editorLocator(page).locator("td").first();
    expect(await cell.getAttribute("colwidth")).toBeNull();
    const chrome = await chromeOf(cell);
    const img = editorLocator(page).locator(`${CELL_IMAGE} img`).first();
    expect(Math.abs((await img.boundingBox())!.width - 400)).toBeLessThanOrEqual(1);
    expect((await cell.boundingBox())!.width).toBeGreaterThanOrEqual(400 + chrome - 1);

    await createNote(page, `E2E cell images layout merged ${RUN}`);
    await pasteTableHtml(page, `<table><tbody><tr><td colspan="2">${imageHtml(300)}</td><td>z</td></tr><tr><td>x</td><td>y</td><td>w</td></tr></tbody></table>`);
    const merged = editorLocator(page).locator("td").first();
    await expect(merged).toHaveAttribute("colspan", "2");
    test.info().annotations.push({ type: "merged cell colwidth", description: String(await merged.getAttribute("colwidth")) });
    const mergedImg = editorLocator(page).locator(`${CELL_IMAGE} img`).first();
    expect(Math.abs((await mergedImg.boundingBox())!.width - 300)).toBeLessThanOrEqual(1);

    await createNote(page, `E2E cell images layout wide ${RUN}`);
    const editorWidth = (await editorLocator(page).boundingBox())!.width;
    await pasteTable(page, [imageHtml(600), imageHtml(600), imageHtml(600)]);
    const imgs = editorLocator(page).locator(`${CELL_IMAGE} img`);
    await expect(imgs).toHaveCount(3);
    for (let i = 0; i < 3; i++) {
      await expect.poll(() => imgs.nth(i).evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      expect(Math.abs((await imgs.nth(i).boundingBox())!.width - 600)).toBeLessThanOrEqual(1);
    }
    const scroll = await editorLocator(page)
      .locator(".tableWrapper")
      .first()
      .evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
    expect(scroll.scrollWidth).toBeGreaterThan(scroll.clientWidth);
    expect(Math.abs((await editorLocator(page).boundingBox())!.width - editorWidth)).toBeLessThanOrEqual(1);
    expectNoPageErrors(errors);
  });

  test("82-7 on a touch screen, dragging the handle resizes the image without scrolling the page or the table", async ({ browser }) => {
    const context = await browser.newContext({ hasTouch: true });
    try {
      const page = await context.newPage();
      const errors = await startNote(page, "touch");
      await pasteTable(page, [imageHtml(120), imageHtml(1200)]);
      const wrapper = editorLocator(page).locator(CELL_IMAGE).first();
      const tableWrapper = editorLocator(page).locator(".tableWrapper").first();
      expect(await tableWrapper.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
      expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);

      // The paste leaves the caret after the wide image, which scrolls the table to its right end.
      await tableWrapper.evaluate((el) => (el.scrollLeft = 0));
      const imgBox = (await wrapper.locator("img").boundingBox())!;
      expect(imgBox.x).toBeGreaterThan(0);
      await page.touchscreen.tap(imgBox.x + imgBox.width / 2, imgBox.y + imgBox.height / 2);
      await expect(wrapper).toHaveClass(/ProseMirror-selectednode/);
      const handle = wrapper.locator(HANDLE);
      await expect(handle).toBeVisible();
      const box = (await handle.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(24);

      const scrollsOf = () =>
        tableWrapper.evaluate((el) => {
          const out = [window.scrollX, window.scrollY, el.scrollLeft];
          for (let at: Element | null = el.parentElement; at; at = at.parentElement) out.push(at.scrollLeft, at.scrollTop);
          return out;
        });
      const before = await scrollsOf();
      const from = centerOf(box);
      const cdp = await context.newCDPSession(page);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: from.x, y: from.y }] });
      for (let i = 1; i <= 10; i++) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: from.x + 10 * i, y: from.y }] });
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await cdp.detach();

      await expect.poll(() => imageWidths(page)).toEqual([220, 1200]);
      expect(await scrollsOf()).toEqual(before);
      expectNoPageErrors(errors);
    } finally {
      await context.close();
    }
  });
});

function zoomButton(page: Page): Locator {
  return page.locator("[data-kb-zoom-layer]").getByRole("button", { name: "Zoom in", exact: true });
}

type Rect = { x: number; y: number; width: number; height: number };

function overlap(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

/** Puts the caret at the end of the first cell's paragraph, i.e. right after a trailing image. */
async function caretAtEndOfFirstCell(page: Page): Promise<void> {
  // Clicks the cell's leading text, not the gap after the image: that gap is about as narrow as the cell padding, and a click within
  // 5px of the column border starts a prosemirror-tables column resize instead of placing the caret.
  const text = await editorLocator(page)
    .locator("td")
    .first()
    .evaluate((td) => {
      const node = document.createTreeWalker(td, NodeFilter.SHOW_TEXT).nextNode();
      if (node === null) return null;
      const range = document.createRange();
      range.selectNodeContents(node);
      const r = range.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
  expect(text, "first cell has leading text").not.toBeNull();
  await page.mouse.click(text!.x, text!.y);
  await page.keyboard.press("End");
}

/** The collaborative undo manager merges edits made less than half a second apart: wait until the document has been still for longer than that. */
async function waitUndoBoundary(page: Page): Promise<void> {
  let last = await docJson(page);
  let since = Date.now();
  await expect
    .poll(
      async () => {
        const now = await docJson(page);
        if (now !== last) {
          last = now;
          since = Date.now();
        }
        return Date.now() - since;
      },
      { intervals: [100] },
    )
    .toBeGreaterThan(700);
}

test.describe("82 table cell images: zoom, delete, move, input", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("82-8 selecting a 160px cell image shows the frame and a zoom button that opens the viewer, and the zoom button does not overlap the resize handle", async ({ page }) => {
    const errors = await startNote(page, "zoom");
    await pasteTable(page, [imageHtml(160), "c"]);
    const wrapper = editorLocator(page).locator(CELL_IMAGE).first();
    const handle = await selectImage(wrapper);
    const button = zoomButton(page);
    await expect(button).toBeVisible();
    expect((await wrapper.boundingBox())!.width).toBeGreaterThan(150);
    const buttonBox = (await button.boundingBox())!;
    const handleBox = (await handle.boundingBox())!;
    expect(overlap(buttonBox, handleBox), `zoom ${JSON.stringify(buttonBox)} handle ${JSON.stringify(handleBox)}`).toBe(false);

    await button.click();
    const dialog = page.getByRole("dialog", { name: "icon" });
    await expect(dialog).toBeVisible();
    await expect(dialog.locator("img")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    expectNoPageErrors(errors);
  });

  test("82-9 on a read-only public page clicking a cell image opens the viewer directly and the image is read through the public upload path", async ({ page, browser }) => {
    test.setTimeout(120_000);
    const errors = await startNote(page, "public");
    const origin = new URL(page.url()).origin;
    const id = await noteIdFromUrl(page);
    const upload = await page.request.post(`/api/notes/${id}/uploads`, {
      headers: { Origin: origin },
      multipart: { file: { name: "cell.png", mimeType: "image/png", buffer: solidPng(120, 80) } },
    });
    expect(upload.status(), await upload.text()).toBe(201);
    const { url } = (await upload.json()) as { url: string };
    await pasteTable(page, [`<img data-inline-content-type="inlineImage" src="${url}" width="120" alt="cell">`, "c"]);
    expect(await cellsOf(page)).toBe("[img] | c");
    // Chromium makes a clipboard image's url absolute; the public path only maps the relative upload form.
    const stored = await editorLocator(page).evaluate((el) => {
      const out: unknown[] = [];
      (el as EditorElement).editor!.view!.state.doc.descendants((n) => {
        if (n.type.name === "inlineImage") out.push(n.attrs.url);
      });
      return out;
    });
    expect(stored).toEqual([url]);
    const res = await page.request.put(`/api/notes/${id}/public-link`, { headers: { Origin: origin } });
    expect(res.status(), await res.text()).toBe(200);
    const { token } = (await res.json()) as { token: string };
    await expect(async () => {
      const pub = await page.request.get(`/api/public/notes/${token}`);
      expect(pub.status()).toBe(200);
      const body = (await pub.json()) as { ydoc: string };
      expect(Buffer.from(body.ydoc, "base64").toString("utf8")).toContain("/api/uploads/");
    }).toPass({ timeout: 20_000 });

    const anonymous = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const pub = await anonymous.newPage();
      const pubErrors = collectPageErrors(pub);
      const img = pub.locator(`${CELL_IMAGE} img`);
      await pub.goto(`/p/${token}`);
      await expect(img).toBeVisible();
      await expect(img).toHaveAttribute("src", new RegExp(`/api/public/notes/${token}/uploads/`));
      await expect.poll(() => img.evaluate((el) => (el as HTMLImageElement).naturalWidth), { timeout: 15_000 }).toBeGreaterThan(0);
      await img.click();
      const dialog = pub.getByRole("dialog", { name: "cell" });
      await expect(dialog).toBeVisible();
      await expect(dialog.locator("img")).toBeVisible();
      await pub.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      expectNoPageErrors(pubErrors);
    } finally {
      await anonymous.close();
    }
    expectNoPageErrors(errors);
  });

  test("82-10 Backspace with the caret right after a cell image deletes it, and Delete on a selected cell image deletes it", async ({ page }) => {
    const errors = await startNote(page, "delete");
    await pasteTable(page, [`a${imageHtml(100)}`, `${imageHtml(100)}b`]);
    expect(await cellsOf(page)).toBe("a[img] | [img]b");
    await caretAtEndOfFirstCell(page);
    await expect.poll(() => selectionInfo(page)).toMatchObject({ type: "text", before: "inlineImage", after: null });
    await page.keyboard.press("Backspace");
    await expect.poll(() => cellsOf(page)).toBe("a | [img]b");

    const remaining = editorLocator(page).locator(CELL_IMAGE);
    await expect(remaining).toHaveCount(1);
    await remaining.locator("img").click();
    await expect(remaining).toHaveClass(/ProseMirror-selectednode/);
    await page.keyboard.press("Delete");
    await expect.poll(() => cellsOf(page)).toBe("a | b");
    await expect(remaining).toHaveCount(0);
    expectNoPageErrors(errors);
  });

  test("82-11 dragging a selected cell image into the next cell moves it there, and one undo puts it back", async ({ page }) => {
    const errors = await startNote(page, "move");
    await pasteTable(page, [`a${imageHtml(100)}`, "bbbbbbbb"]);
    expect(await cellsOf(page)).toBe("a[img] | bbbbbbbb");
    const wrapper = editorLocator(page).locator(CELL_IMAGE).first();
    await waitUndoBoundary(page);
    await wrapper.locator("img").click();
    await expect(wrapper).toHaveClass(/ProseMirror-selectednode/);
    const from = centerOf((await wrapper.locator("img").boundingBox())!);
    const line = (await editorLocator(page).locator("td").nth(1).locator(":scope > *").first().boundingBox())!;
    const to = { x: line.x + 20, y: line.y + line.height / 2 };

    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    for (let i = 1; i <= 15; i++) await page.mouse.move(from.x + ((to.x - from.x) * i) / 15, from.y + ((to.y - from.y) * i) / 15);
    await page.mouse.up();
    await expect.poll(() => cellsByCell(page)).toMatch(/^a \| b+\[img\]b+$|^a \| \[img\]b+$/);
    expect(await cellsByCell(page)).not.toContain("/");
    await expect(editorLocator(page).locator(CELL_IMAGE)).toHaveCount(1);

    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => cellsByCell(page)).toBe("a[img] | bbbbbbbb");
    expectNoPageErrors(errors);
  });

  test("82-12 typing after a cell image stays in the cell, and IME composition in front of the image lands before it without leaving the cell", async ({ page, browserName }) => {
    const errors = await startNote(page, "ime");
    await pasteTable(page, [`a${imageHtml(100)}`, "c"]);
    await caretAtEndOfFirstCell(page);
    await expect.poll(() => selectionInfo(page)).toMatchObject({ type: "text", before: "inlineImage", after: null });
    await page.keyboard.type("abc");
    await expect.poll(() => cellsOf(page)).toBe("a[img]abc | c");
    await expect(editorLocator(page).locator(CELL_IMAGE)).toHaveCount(1);

    // Only the composition part needs the DevTools protocol.
    if (browserName !== "chromium") test.info().annotations.push({ type: "skipped", description: "IME composition needs Chromium CDP" });
    if (browserName === "chromium") {
      for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowLeft");
      await expect.poll(() => selectionInfo(page)).toMatchObject({ type: "text", before: "inlineImage" });
      await page.keyboard.press("ArrowLeft");
      await expect.poll(() => selectionInfo(page)).toMatchObject({ type: "node", node: "inlineImage" });
      await page.keyboard.press("ArrowLeft");
      await expect.poll(() => selectionInfo(page)).toMatchObject({ type: "text", before: "text:a", after: "inlineImage" });
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Input.imeSetComposition", { text: "ㄓ", selectionStart: 1, selectionEnd: 1 });
      await cdp.send("Input.imeSetComposition", { text: "中", selectionStart: 1, selectionEnd: 1 });
      await cdp.send("Input.insertText", { text: "中" });
      await cdp.detach();
      await expect.poll(() => cellsOf(page)).toBe("a中[img]abc | c");
      await expect(editorLocator(page).locator("td")).toHaveCount(2);
      await expect(editorLocator(page).locator(CELL_IMAGE)).toHaveCount(1);
    }
    expectNoPageErrors(errors);
  });

  test("82-13 on a phone-width screen, tapping a cell image shows the toolbar delete button and pressing it deletes the image", async ({ browser }) => {
    const context = await browser.newContext({ hasTouch: true, viewport: { width: 390, height: 844 } });
    try {
      const page = await context.newPage();
      const errors = await startNote(page, "mobile");
      await pasteTable(page, [`a${imageHtml(100)}`, "c"]);
      const wrapper = editorLocator(page).locator(CELL_IMAGE).first();
      const box = (await wrapper.locator("img").boundingBox())!;
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      await expect(wrapper).toHaveClass(/ProseMirror-selectednode/);
      const del = page.locator("button[data-kb-cell-image-delete]");
      await expect(del).toBeVisible();
      const delBox = (await del.boundingBox())!;
      expect(delBox.x).toBeGreaterThanOrEqual(0);
      expect(delBox.x + delBox.width).toBeLessThanOrEqual(390);
      await del.tap();
      await expect.poll(() => cellsOf(page)).toBe("a | c");
      await expect(editorLocator(page).locator(CELL_IMAGE)).toHaveCount(0);
      expectNoPageErrors(errors);
    } finally {
      await context.close();
    }
  });
});
