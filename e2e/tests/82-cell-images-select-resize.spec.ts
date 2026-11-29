import { expect, test, type Page } from "@playwright/test";
import { ADMIN, createNote, editorLocator, loginAs, waitForEditorSelection } from "./helpers.js";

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
  const html = `<table><tbody><tr>${cells.map((c) => `<td>${c}</td>`).join("")}</tr></tbody></table>`;
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(page.url()).origin });
  await editorLocator(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  await waitForEditorSelection(page);
  await page.evaluate(async (h) => {
    await navigator.clipboard.write([new ClipboardItem({ "text/html": new Blob([h], { type: "text/html" }) })]);
  }, html);
  await page.keyboard.press("ControlOrMeta+v");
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
    const cellA = editorLocator(page).locator("td").first();

    const cellBox = (await cellA.boundingBox())!;
    const imageBox = (await wrapper.boundingBox())!;
    await page.mouse.click(Math.min(imageBox.x + imageBox.width + 6, cellBox.x + cellBox.width - 4), imageBox.y + imageBox.height / 2);
    await page.keyboard.press("End");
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
