import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { E2E_ORIGIN } from "../ports.js";
import { createNote, editorLocator, loginAs, waitForEditorSelection } from "./helpers.js";
import { apiCreateNote, createAccount, openNote, PASSWORD, waitForNoteTitle, type Account } from "./knowledge-helpers.js";

/**
 * HTML frames (#695) in the note editor: inserting them (slash menu, typed fence, paste), editing the source, copying,
 * resizing, the size cap on paste and in the source editor, and DOM moves that must never stop a frame.
 * Readers, presentations and what a frame can and cannot do are in 106-frame-block-readers.spec.ts.
 */

const FRAME_BLOCK = '[data-testid="note-editor"] [data-content-type="frame"]';
const CODE_BLOCK = '[data-testid="note-editor"] [data-content-type="codeBlock"]';
const FRAME_HOST_SRC = "/frame-host?mode=static";
const FRAME_HTML_MAX_BYTES = 131_072;
const DEFAULT_HEIGHT = 320;

interface FrameWatch {
  __frameStates: string[];
  __iframeInserts: Array<Record<string, string>>;
  __iframeAttrChanges: string[];
}

// Runs in every frame of the page; only the top window records, so the sandboxed documents are left alone.
function watchFrames(): void {
  if (window.top !== window) return;
  const w = window as unknown as FrameWatch;
  w.__frameStates = [];
  w.__iframeInserts = [];
  w.__iframeAttrChanges = [];
  const states = new Set(["empty", "tooLarge", "pending", "static", "hostFailed", "stopped", "editing"]);
  const recordState = (el: Element) => {
    const value = el.getAttribute("data-state");
    if (value !== null && states.has(value) && el.parentElement?.closest('[data-content-type="frame"]')) w.__frameStates.push(value);
  };
  const snapshot = (el: Element) => Object.fromEntries(el.getAttributeNames().map((name) => [name, el.getAttribute(name) ?? ""]));
  new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === "attributes") {
        const target = record.target as Element;
        if (target.tagName === "IFRAME" && target.closest("kn-sandbox-frame")) w.__iframeAttrChanges.push(record.attributeName ?? "");
        if (record.attributeName === "data-state") recordState(target);
        continue;
      }
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        for (const iframe of [node, ...node.querySelectorAll("iframe")]) {
          if (iframe.tagName === "IFRAME" && iframe.closest("kn-sandbox-frame")) w.__iframeInserts.push(snapshot(iframe));
        }
        for (const el of [node, ...node.querySelectorAll("[data-state]")]) recordState(el);
      }
    }
  }).observe(document, { subtree: true, childList: true, attributes: true });
}

const frameBlocks = (page: Page): Locator => page.locator(FRAME_BLOCK);
// The block's own root carries data-state; the controls inside may carry other data-state values of their own.
const frameView = (block: Locator): Locator => block.locator("[data-state]").first();
const frameContent = (block: Locator) => block.locator("iframe").contentFrame();
const sourceBox = (page: Page): Locator => page.getByRole("textbox", { name: "HTML source" });
const heightBar = (block: Locator): Locator => block.getByRole("separator", { name: "Frame height" });

async function frameStates(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as FrameWatch).__frameStates);
}

async function startNote(browser: Browser, label: string): Promise<{ context: BrowserContext; page: Page; account: Account; title: string }> {
  const account = await createAccount(browser, "Alice");
  const { context, page } = await signIn(browser, account);
  const title = `E2E frame ${label} ${Date.now()}`;
  await createNote(page, title);
  return { context, page, account, title };
}

/** A note whose content comes from the API, so none of it is in the editor's undo history. */
async function startNoteWith(browser: Browser, label: string, markdown: string): Promise<{ context: BrowserContext; page: Page; account: Account; title: string }> {
  const account = await createAccount(browser, "Alice");
  const { context, page } = await signIn(browser, account);
  const title = `E2E frame ${label} ${Date.now()}`;
  const note = await apiCreateNote(page, title, markdown);
  await openNote(page, note, title);
  return { context, page, account, title };
}

async function signIn(browser: Browser, account: Account): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(watchFrames);
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: E2E_ORIGIN });
  const page = await context.newPage();
  await loginAs(page, account.email, PASSWORD);
  return { context, page };
}

async function caretAtEnd(page: Page): Promise<void> {
  await editorLocator(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  await waitForEditorSelection(page);
}

/** A click on the editor's middle can land on a frame (and select it), so a caret after one goes through a paragraph's text. */
async function caretAfterText(page: Page, text: string): Promise<void> {
  await editorLocator(page).getByText(text, { exact: true }).click();
  await page.keyboard.press("End");
  await waitForEditorSelection(page);
}

async function pastePlain(page: Page, text: string): Promise<void> {
  await caretAtEnd(page);
  await page.evaluate((value) => navigator.clipboard.writeText(value), text);
  await page.keyboard.press("ControlOrMeta+v");
}

function fence(html: string): string {
  return ["```frame", html, "```", ""].join("\n");
}

async function expectShown(block: Locator, markerId: string, text: string): Promise<void> {
  await expect(frameView(block)).toHaveAttribute("data-state", "static", { timeout: 15_000 });
  await expect(frameContent(block).locator(`#${markerId}`)).toHaveText(text);
}

test("105-1 /frame inserts a frame with its source open, Esc shows it in a sandboxed iframe whose attributes never change; Edit reopens the source and Copy puts it on the clipboard [sc:frameFence]", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await startNote(browser, "slash");
  try {
    const editor = editorLocator(page);
    await caretAtEnd(page);
    await editor.pressSequentially("/frame");
    await page.getByText("Show HTML, CSS and SVG in the note").click();
    await expect(frameBlocks(page)).toHaveCount(1);
    const block = frameBlocks(page).first();
    await expect(sourceBox(page)).toBeFocused();
    await expect(frameView(block)).toHaveAttribute("data-state", "editing");
    await expect(block.locator("iframe")).toHaveCount(0);

    const source = '<p id="marker" style="color:teal">slash frame</p>';
    await sourceBox(page).fill(source);
    await page.keyboard.press("Escape");
    await expectShown(block, "marker", "slash frame");
    await expect(editor).toBeFocused();

    const iframe = block.locator("iframe");
    await expect(iframe).toHaveCount(1);
    const attributes = await iframe.evaluate((el) => Object.fromEntries(el.getAttributeNames().map((name) => [name, el.getAttribute(name)])));
    expect(attributes).toEqual({
      sandbox: "allow-scripts",
      allow: "",
      referrerpolicy: "no-referrer",
      title: "HTML frame",
      style: "display:block;width:100%;height:100%;border:0",
      src: FRAME_HOST_SRC,
    });
    const watch = await page.evaluate(() => {
      const w = window as unknown as FrameWatch;
      return { inserts: w.__iframeInserts, changes: w.__iframeAttrChanges };
    });
    // The element creates a fresh iframe each time ProseMirror connects it, so there can be more than one insert.
    expect(watch.inserts.length).toBeGreaterThanOrEqual(1);
    for (const inserted of watch.inserts) expect(inserted).toEqual(attributes);
    expect(watch.changes).toEqual([]);

    await block.hover();
    await block.getByRole("button", { name: "Edit HTML source" }).click();
    await expect(sourceBox(page)).toHaveValue(source);
    await expect(sourceBox(page)).toBeEditable();
    await page.keyboard.press("Escape");
    await expectShown(block, "marker", "slash frame");

    await block.hover();
    await block.getByRole("button", { name: "Copy", exact: true }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(source);

    // Closing the source editor mounts a new iframe, with the same attributes, still never changed after insertion.
    const after = await page.evaluate(() => {
      const w = window as unknown as FrameWatch;
      return { inserts: w.__iframeInserts, changes: w.__iframeAttrChanges };
    });
    expect(after.inserts.length).toBeGreaterThan(watch.inserts.length);
    for (const inserted of after.inserts) expect(inserted).toEqual(attributes);
    expect(after.changes).toEqual([]);
  } finally {
    await context.close();
  }
});

test("105-2 typing ```frame then Enter or Space in an empty paragraph makes a frame with its source open; Esc shows it [sc:frameFence]", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await startNote(browser, "fence");
  try {
    const editor = editorLocator(page);
    await caretAtEnd(page);
    const codeBlocks = page.locator(CODE_BLOCK);

    await editor.pressSequentially("```frame");
    await page.keyboard.press("Enter");
    await expect(frameBlocks(page)).toHaveCount(1);
    await expect(codeBlocks).toHaveCount(0);
    await expect(sourceBox(page)).toBeFocused();
    await page.keyboard.type('<p id="one">typed with Enter</p>');
    await page.keyboard.press("Escape");
    await expectShown(frameBlocks(page).first(), "one", "typed with Enter");
    await expect(editor).toBeFocused();

    await editor.pressSequentially("```frame ");
    await expect(frameBlocks(page)).toHaveCount(2);
    await expect(codeBlocks).toHaveCount(0);
    await expect(sourceBox(page)).toBeFocused();
    await page.keyboard.type('<p id="two">typed with Space</p>');
    await page.keyboard.press("Escape");
    await expectShown(frameBlocks(page).nth(1), "two", "typed with Space");
    await expectShown(frameBlocks(page).first(), "one", "typed with Enter");
  } finally {
    await context.close();
  }
});

test("105-3 a pasted ```frame fence becomes a frame, as plain text and as text/html", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await startNote(browser, "paste");
  try {
    await pastePlain(page, [fence('<p id="plain">pasted as plain text</p>'), "after the plain paste", ""].join("\n"));
    await expect(frameBlocks(page)).toHaveCount(1);
    await expectShown(frameBlocks(page).first(), "plain", "pasted as plain text");

    await caretAfterText(page, "after the plain paste");
    await page.keyboard.press("Enter");
    await page.evaluate(async ({ html, text }) => {
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/html": new Blob([html], { type: "text/html" }),
          "text/plain": new Blob([text], { type: "text/plain" }),
        }),
      ]);
    }, {
      html: '<pre><code class="language-frame">&lt;p id="rich"&gt;pasted as html&lt;/p&gt;</code></pre>',
      text: '<p id="rich">pasted as html</p>',
    });
    await page.keyboard.press("ControlOrMeta+v");
    await expect(frameBlocks(page)).toHaveCount(2);
    await expect(page.locator(CODE_BLOCK)).toHaveCount(0);
    await expectShown(frameBlocks(page).nth(1), "rich", "pasted as html");
  } finally {
    await context.close();
  }
});

test("105-4 dragging the bar and the arrow keys change the height, and the height survives a reload", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page, title } = await startNoteWith(browser, "resize", fence('<p id="tall">resizable</p>'));
  try {
    const block = frameBlocks(page).first();
    await expectShown(block, "tall", "resizable");
    const bar = heightBar(block);
    const box = block.locator("[data-frame-box]");
    await expect(bar).toHaveAttribute("aria-valuenow", String(DEFAULT_HEIGHT));
    await expect(box).toHaveCSS("height", `${DEFAULT_HEIGHT}px`);
    const insertsBefore = (await page.evaluate(() => (window as unknown as FrameWatch).__iframeInserts)).length;

    const handle = (await bar.boundingBox())!;
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2 + 100, { steps: 10 });
    await page.mouse.up();
    await expect(bar).toHaveAttribute("aria-valuenow", String(DEFAULT_HEIGHT + 100));

    await bar.focus();
    await page.keyboard.press("ArrowUp");
    await expect(bar).toHaveAttribute("aria-valuenow", String(DEFAULT_HEIGHT + 116));
    await expect(box).toHaveCSS("height", `${DEFAULT_HEIGHT + 116}px`);
    // Resizing keeps the mounted iframe.
    expect((await page.evaluate(() => (window as unknown as FrameWatch).__iframeInserts)).length).toBe(insertsBefore);

    // The change travels to the server over the collaboration socket; a reload before it lands would show the old height.
    await expect(async () => {
      await page.reload();
      await waitForNoteTitle(page, title);
      const reloaded = frameBlocks(page).first();
      await expect(frameView(reloaded)).toHaveAttribute("data-state", "static", { timeout: 15_000 });
      await expect(heightBar(reloaded)).toHaveAttribute("aria-valuenow", String(DEFAULT_HEIGHT + 116), { timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    await expect(frameBlocks(page).first().locator("[data-frame-box]")).toHaveCSS("height", `${DEFAULT_HEIGHT + 116}px`);
    await expect(frameContent(frameBlocks(page).first()).locator("#tall")).toHaveText("resizable");
  } finally {
    await context.close();
  }
});

test("105-5 an over-cap source cannot be saved from the source editor, and an over-cap pasted fence stays a code block tagged frame", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await startNote(browser, "cap");
  try {
    const big = `<p id="big">${"x".repeat(140 * 1024)}</p>`;
    expect(Buffer.byteLength(big, "utf8")).toBeGreaterThan(FRAME_HTML_MAX_BYTES);

    await caretAtEnd(page);
    await editorLocator(page).pressSequentially("```frame");
    await page.keyboard.press("Enter");
    await expect(frameBlocks(page)).toHaveCount(1);
    await expect(sourceBox(page)).toBeFocused();
    await sourceBox(page).fill(big);
    await expect(page.getByRole("alert").filter({ hasText: "Over the 128 KB limit (140.1 KB). Shorten it to save." })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sourceBox(page)).toBeVisible();
    await expect(frameView(frameBlocks(page).first())).toHaveAttribute("data-state", "editing");
    await sourceBox(page).fill('<p id="small">short again</p>');
    await page.keyboard.press("Escape");
    await expectShown(frameBlocks(page).first(), "small", "short again");

    await editorLocator(page).pressSequentially("before the paste");
    await caretAfterText(page, "before the paste");
    await page.keyboard.press("Enter");
    await page.evaluate((value) => navigator.clipboard.writeText(value), fence(big));
    await page.keyboard.press("ControlOrMeta+v");
    const codeBlock = page.locator(CODE_BLOCK);
    await expect(codeBlock).toHaveCount(1, { timeout: 20_000 });
    await expect(frameBlocks(page)).toHaveCount(1);
    await expect(codeBlock).toHaveAttribute("data-language", "frame");
    await expect(codeBlock).toContainText('<p id="big">xxxx');
  } finally {
    await context.close();
  }
});

test("105-6 typing above, dragging blocks across and the frame itself, indenting, a column, undo and redo, and a second tab's edit never stop a frame", async ({ browser }) => {
  test.setTimeout(240_000);
  const markdown = ["above", "", fence('<p id="mover">still here</p>'), "below", "", "neighbour", "", "- one", "- two", "", "  ```frame", '  <p id="nested">nested frame</p>', "  ```", ""].join("\n");
  const { context, page, account } = await startNoteWith(browser, "moves", markdown);
  let other: BrowserContext | undefined;
  try {
    const editor = editorLocator(page);
    const moverBlock = page.locator(`${FRAME_BLOCK}[data-html*="mover"]`);
    const nestedBlock = page.locator(`${FRAME_BLOCK}[data-html*="nested"]`);
    await expectShown(moverBlock, "mover", "still here");
    await expectShown(nestedBlock, "nested", "nested frame");
    const paragraph = (text: string) => editor.locator(".bn-block-outer", { has: page.locator(".bn-inline-content", { hasText: new RegExp(`^${text}`) }) }).last();

    const check = async (step: string) => {
      await expect(frameContent(moverBlock).locator("#mover"), step).toHaveText("still here", { timeout: 15_000 });
      await expect(frameContent(nestedBlock).locator("#nested"), step).toHaveText("nested frame", { timeout: 15_000 });
      for (const block of await frameBlocks(page).all()) await expect(frameView(block), step).toHaveAttribute("data-state", "static");
      expect(await frameStates(page), step).not.toContain("stopped");
    };
    // `shape` reads what the step changed; undo must bring back `before`, redo the shape after the step.
    const undoRedo = async <T>(step: string, shape: () => Promise<T>, before: T) => {
      const after = await shape();
      await page.keyboard.press("ControlOrMeta+z");
      await expect.poll(shape, `${step}, undone`).toEqual(before);
      await check(`${step}, undone`);
      await page.keyboard.press("ControlOrMeta+Shift+z");
      await expect.poll(shape, `${step}, redone`).toEqual(after);
      await check(`${step}, redone`);
    };
    const order = () => blockOrder(page);
    const aboveText = async () => (await paragraph("above").locator(".bn-inline-content").textContent())?.trim();

    await paragraph("above").locator(".bn-inline-content").click();
    await page.keyboard.press("End");
    await waitForEditorSelection(page);
    await page.keyboard.type(" typed");
    await expect(paragraph("above")).toContainText("above typed");
    await check("typing above");
    await undoRedo("typing above", aboveText, "above");

    await dragBlock(page, paragraph("neighbour"), paragraph("above"), "below");
    await expect.poll(order).toEqual(["above typed", "neighbour", "frame", "below", "one", "two"]);
    await check("neighbour dragged across");
    await undoRedo("neighbour dragged across", order, ["above typed", "frame", "below", "neighbour", "one", "two"]);

    await dragBlock(page, moverBlock, paragraph("below"), "below");
    await expect.poll(order).toEqual(["above typed", "neighbour", "below", "frame", "one", "two"]);
    await check("frame dragged");
    await undoRedo("frame dragged", order, ["above typed", "neighbour", "frame", "below", "one", "two"]);

    const nestedAncestors = () => ancestorTexts(nestedBlock);
    await expect.poll(nestedAncestors).toEqual(["two"]);
    await paragraph("two").locator(".bn-inline-content").click();
    await page.keyboard.press("End");
    await waitForEditorSelection(page);
    await page.keyboard.press("Tab");
    await expect.poll(nestedAncestors).toEqual(["two", "one"]);
    await check("indented with the item that holds it");
    await undoRedo("indented", nestedAncestors, ["two"]);
    await page.keyboard.press("Shift+Tab");
    await expect.poll(nestedAncestors).toEqual(["two"]);
    await check("outdented");

    const inColumn = () => page.locator('[data-node-type="column"] [data-content-type="frame"][data-html*="mover"]').count();
    await dragBlock(page, moverBlock, paragraph("neighbour"), "right");
    await expect.poll(inColumn).toBe(1);
    await check("dropped into a column");
    await undoRedo("dropped into a column", inColumn, 0);

    const second = await signIn(browser, account);
    other = second.context;
    await second.page.goto(page.url());
    await waitForNoteTitle(second.page, await page.getByLabel("Note title").inputValue());
    const otherEditor = editorLocator(second.page);
    await otherEditor.waitFor({ timeout: 15_000 });
    await otherEditor.locator(".bn-inline-content", { hasText: /^above typed/ }).click();
    await second.page.keyboard.press("End");
    await waitForEditorSelection(second.page);
    await second.page.keyboard.type(" remote");
    await expect(paragraph("above")).toContainText("above typed remote", { timeout: 15_000 });
    await check("a second tab typing above");
  } finally {
    await other?.close();
    await context.close();
  }
});

/** Top-level blocks: a frame as "frame", a row of columns as "columns", any other block as its own text. */
async function blockOrder(page: Page): Promise<string[]> {
  return editorLocator(page).evaluate((root) =>
    Array.from(root.querySelectorAll(":scope > .bn-block-group > .bn-block-outer")).map((outer) => {
      if (outer.querySelector(':scope > .bn-block > [data-node-type="columnList"]')) return "columns";
      const content = outer.querySelector(":scope > .bn-block > .bn-block-content, :scope > .bn-block > * > .bn-block-content");
      if (content?.getAttribute("data-content-type") === "frame") return "frame";
      return (content?.textContent ?? "").trim();
    }),
  );
}

/** Texts of the blocks that contain `block`, innermost first. */
async function ancestorTexts(block: Locator): Promise<string[]> {
  return block.evaluate((el) => {
    const texts: string[] = [];
    let outer = el.closest(".bn-block-outer")?.parentElement?.closest(".bn-block-outer") ?? null;
    while (outer) {
      texts.push(outer.querySelector(":scope > .bn-block > .bn-block-content")?.textContent?.trim() ?? "");
      outer = outer.parentElement?.closest(".bn-block-outer") ?? null;
    }
    return texts;
  });
}

/**
 * Drags `source` by its side-menu handle and drops it below `target`, or on `target`'s right edge to make a column.
 * A frame block is hovered on its height bar: over the iframe the page gets no pointer events, so the side menu would not move there.
 */
async function dragBlock(page: Page, source: Locator, target: Locator, where: "below" | "right"): Promise<void> {
  const hoverAt = (await source.getAttribute("data-content-type")) === "frame" ? heightBar(source) : source;
  const handle = page.getByRole("button", { name: "Open block menu" });
  await expect(async () => {
    // The side menu follows pointer movement, so leave the block first.
    await page.mouse.move(0, 0);
    await hoverAt.hover();
    await expect(handle).toBeVisible({ timeout: 1_000 });
    const menu = (await page.locator(".bn-side-menu").boundingBox())!;
    const box = (await source.boundingBox())!;
    expect(menu.y < box.y + box.height && box.y < menu.y + menu.height).toBe(true);
  }).toPass({ timeout: 10_000 });
  const h = (await handle.boundingBox())!;
  const t = (await target.boundingBox())!;
  const end = where === "below" ? { x: t.x + t.width / 2, y: t.y + t.height * 0.75 } : { x: t.x + t.width - 4, y: t.y + t.height / 2 };
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await page.mouse.down();
  await page.mouse.move(h.x + h.width / 2 + 10, h.y + h.height / 2 + 10, { steps: 5 });
  await page.mouse.move(end.x, end.y, { steps: 15 });
  await page.mouse.move(end.x + (where === "below" ? 2 : 1), end.y);
  await page.mouse.up();
}
