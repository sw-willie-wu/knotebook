import { expect, test, type Page, type Response } from "@playwright/test";
import { ADMIN, createNote, editorLocator, loginAs, solidPng, toastWithTitle } from "./helpers.js";

/**
 * Pasting images that come with text (#632, #635), in a real browser. The clipboard is a synthetic `ClipboardEvent`
 * carrying a real `DataTransfer`, built like the one a browser's "Copy image" or a copied web page selection gives.
 */

const UPLOADS = /\/api\/notes\/[^/]+\/uploads$/;
const isUploadPost = (r: Response) => UPLOADS.test(new URL(r.url()).pathname) && r.request().method() === "POST";
const SAVE_FIRST = "This item can't be inserted directly here. Save it as a file first, then drag it in.";
const IMAGES_DROPPED = "Some images couldn't be added. Save them as files and drag them in.";

interface Clipboard {
  data: Record<string, string>;
  file?: { name: string; type: string; base64: string };
}

async function startNote(page: Page, label: string): Promise<string[]> {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E paste images ${label} ${Date.now()}`);
  const editor = editorLocator(page);
  await editor.click();
  await page.keyboard.type("Start");
  return errors;
}

async function paste(page: Page, clipboard: Clipboard): Promise<void> {
  await page.evaluate(({ data, file }) => {
    const dt = new DataTransfer();
    for (const [type, value] of Object.entries(data)) dt.setData(type, value);
    if (file) dt.items.add(new File([Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0))], file.name, { type: file.type }));
    const target = document.querySelector('[data-testid="note-editor"] [contenteditable="true"]');
    if (!target) throw new Error("editor not found");
    target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, clipboard);
}

/** The `url` of every image block in the main editor's document. */
async function imageUrls(page: Page): Promise<string[]> {
  return editorLocator(page).evaluate((el) => {
    type PmNode = { type: { name: string }; attrs: Record<string, unknown>; descendants(f: (n: PmNode) => boolean | void): void };
    const view = (el as Element & { editor?: { view?: { state: { doc: PmNode } } } }).editor?.view;
    if (!view) throw new Error("no-editor");
    const urls: string[] = [];
    view.state.doc.descendants((node) => {
      if (node.type.name === "image") urls.push(String(node.attrs.url));
    });
    return urls;
  });
}

const pngBase64 = (width: number, height: number) => solidPng(width, height).toString("base64");

function expectNoPageErrors(errors: string[]): void {
  expect(errors.filter((m) => !m.includes("ResizeObserver loop")), "pageerror").toEqual([]);
}

test("88-1 a browser's Copy image (text/html with the image file) pasted into a paragraph uploads the file", async ({ page }) => {
  const errors = await startNote(page, "copy-image");
  const posted = page.waitForResponse(isUploadPost);
  await paste(page, {
    data: { "text/html": '<meta charset="utf-8"><img src="https://img.example.test/photo.png" alt="A photo">' },
    file: { name: "photo.png", type: "image/png", base64: pngBase64(120, 60) },
  });

  expect((await posted).status()).toBe(201);
  await expect.poll(() => imageUrls(page), { timeout: 20_000 }).toEqual([expect.stringMatching(/^\/api\/uploads\/[^/]+$/)]);
  await expect(editorLocator(page).locator('img[src*="/api/uploads/"]')).toHaveCount(1);
  await expect(toastWithTitle(page, SAVE_FIRST)).toHaveCount(0);
  expectNoPageErrors(errors);
});

test("88-2 text with a data: image keeps the text and uploads the image between it", async ({ page }) => {
  const errors = await startNote(page, "data-image");
  const posted = page.waitForResponse(isUploadPost);
  await paste(page, {
    data: {
      "text/plain": "Before the picture.\n\nAfter the picture.",
      "text/html": `<p>Before the picture.</p><img src="data:image/png;base64,${pngBase64(40, 20)}"><p>After the picture.</p>`,
    },
  });

  expect((await posted).status()).toBe(201);
  await expect.poll(() => imageUrls(page), { timeout: 20_000 }).toEqual([expect.stringMatching(/^\/api\/uploads\/[^/]+$/)]);
  const editor = editorLocator(page);
  await expect(editor).toContainText("Before the picture.");
  await expect(editor).toContainText("After the picture.");
  const order = await editor.evaluate((el) =>
    Array.from(el.querySelectorAll(".bn-block-content")).map((n) => (n.getAttribute("data-content-type") === "image" ? "[image]" : (n.textContent ?? ""))),
  );
  expect(order.findIndex((t) => t.includes("Before the picture."))).toBeLessThan(order.indexOf("[image]"));
  expect(order.indexOf("[image]")).toBeLessThan(order.indexOf("After the picture."));
  expectNoPageErrors(errors);
});

test("88-3 text with a file: image (as Word copies it) keeps the text, leaves the image out and says so", async ({ page }) => {
  const errors = await startNote(page, "file-image");
  await paste(page, {
    data: {
      "text/plain": "Paragraph one.\n\nParagraph two.",
      "text/html": '<p>Paragraph one.</p><p><img width=133 height=67 src="file:///C:/Temp/msohtmlclip1/01/clip_image002.png"></p><p>Paragraph two.</p>',
    },
  });

  await expect(toastWithTitle(page, IMAGES_DROPPED)).toBeVisible();
  await expect(editorLocator(page)).toContainText("Paragraph two.");
  expect(await imageUrls(page)).toEqual([]);
  expectNoPageErrors(errors);
});
