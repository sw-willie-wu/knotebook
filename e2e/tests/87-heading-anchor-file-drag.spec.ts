import { expect, test, type Page } from "@playwright/test";
import { E2E_ORIGIN } from "../ports.js";
import { ADMIN, clickEndOfParagraph, editorLocator, loginAs, solidPng } from "./helpers.js";

/**
 * A file dragged in from outside the browser while the caret is in a heading. Real browser, 1440x900.
 * The drag is synthetic: a real `DataTransfer` holding a `File`, dispatched as `dragenter`/`dragover`/`drop` on whatever
 * `elementFromPoint` returns, which is what a browser hit-tests during a real drag. A browser only delivers `drop` to a target whose
 * `dragover` was canceled; otherwise it opens the file itself, so the drop is dispatched only when `dragover` was canceled.
 */

const RUN = Date.now();
const HASH = 'button[aria-label="Copy link to this section"]';

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
});

async function openHeadingNote(page: Page): Promise<void> {
  const res = await page.request.post("/api/notes", {
    headers: { Origin: E2E_ORIGIN },
    data: { title: `E2E heading file drag ${RUN}`, content: "# Drop on heading\n\nbelow\n" },
  });
  expect(res.status(), await res.text()).toBe(201);
  const note = (await res.json()) as { slug: string; ownerHandle: string };
  await page.goto(`/n/${note.ownerHandle}/${note.slug}`);
  await expect(page.getByRole("textbox", { name: "Note title" })).toBeVisible({ timeout: 15_000 });
  await expect(editorLocator(page).locator("h1", { hasText: "Drop on heading" })).toBeVisible({ timeout: 15_000 });
}

/** Starts a drag from outside the page and moves it over (x, y); returns whether the element there is "#" and whether it accepted the drag. */
async function dragFileOver(page: Page, x: number, y: number, png: Buffer): Promise<{ onHash: boolean; accepted: boolean }> {
  return page.evaluate(
    ({ x, y, base64 }) => {
      const data = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([data], "dropped.png", { type: "image/png" }));
      (window as unknown as { __kbDragData: DataTransfer }).__kbDragData = dt;
      document.documentElement.dispatchEvent(new DragEvent("dragenter", { dataTransfer: dt, clientX: 0, clientY: 0, bubbles: true, cancelable: true }));
      const target = document.elementFromPoint(x, y)!;
      target.dispatchEvent(new DragEvent("dragenter", { dataTransfer: dt, clientX: x, clientY: y, bubbles: true, cancelable: true }));
      const over = new DragEvent("dragover", { dataTransfer: dt, clientX: x, clientY: y, bubbles: true, cancelable: true });
      target.dispatchEvent(over);
      return { onHash: target.closest('button[aria-label="Copy link to this section"]') !== null, accepted: over.defaultPrevented };
    },
    { x, y, base64: png.toString("base64") },
  );
}

/** Another `dragover` at (x, y), then the drop if that `dragover` was canceled. */
async function dropAt(page: Page, x: number, y: number): Promise<{ onHash: boolean; accepted: boolean }> {
  return page.evaluate(
    ({ x, y }) => {
      const dt = (window as unknown as { __kbDragData: DataTransfer }).__kbDragData;
      const target = document.elementFromPoint(x, y)!;
      const over = new DragEvent("dragover", { dataTransfer: dt, clientX: x, clientY: y, bubbles: true, cancelable: true });
      target.dispatchEvent(over);
      if (over.defaultPrevented) target.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, clientX: x, clientY: y, bubbles: true, cancelable: true }));
      return { onHash: target.closest('button[aria-label="Copy link to this section"]') !== null, accepted: over.defaultPrevented };
    },
    { x, y },
  );
}

test("87-1 a file dragged in from outside hides the heading's # and dropping where it was puts the image in the note", async ({ page }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await loginAs(page, ADMIN.email, ADMIN.password);
  await openHeadingNote(page);

  await clickEndOfParagraph(page, editorLocator(page).locator("h1", { hasText: "Drop on heading" }));
  const hash = page.locator(HASH);
  await expect(hash).toBeVisible();
  const box = (await hash.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;

  const entered = await dragFileOver(page, x, y, solidPng(120, 60));
  expect(entered).toEqual({ onHash: false, accepted: true });
  await expect(hash).toBeHidden();
  expect(await dropAt(page, x, y)).toEqual({ onHash: false, accepted: true });

  const image = editorLocator(page).locator('[data-content-type="image"] img[src*="/api/uploads/"]');
  await expect(image).toHaveCount(1, { timeout: 15_000 });
  const order = await editorLocator(page).evaluate((el) =>
    Array.from(el.querySelectorAll(":scope > .bn-block-group > .bn-block-outer > .bn-block > .bn-block-content")).map((c) => c.getAttribute("data-content-type")),
  );
  expect(order).toEqual(["heading", "image", "paragraph"]);
  expect(errors.filter((m) => !m.includes("ResizeObserver loop"))).toEqual([]);
});
