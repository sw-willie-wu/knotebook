import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { E2E_ORIGIN } from "../ports.js";
import { ADMIN, clickEndOfParagraph, createUserViaInvite, editorLocator, loginAs, randomEmail, waitForEditorSelection } from "./helpers.js";

/**
 * #634: the copy button of code blocks, Mermaid diagrams and formulas, in a real browser: the real clipboard, the caret
 * staying where it was (unit tests can't see focus), the read-only page of a viewer, a touch phone where there is no hover,
 * and what the note's own copy and export contain.
 */

const RUN = Date.now();
const CODE = 'const answer = 42;\nconsole.log("answer", answer);';
const MERMAID = "graph TD\n  A[Start] --> B[End]";
const TEX = String.raw`\frac{a}{b} + \sqrt{x}`;
const CONTENT = ["Intro line", "", "```ts", CODE, "```", "", "```mermaid", MERMAID, "```", "", "```math", TEX, "```", "", "Outro line", ""].join("\n");

type Created = { id: string; title: string; slug: string; ownerHandle: string };
const pathOf = (n: Created) => `/n/${n.ownerHandle}/${n.slug}`;

async function createNoteViaApi(page: Page, title: string): Promise<Created> {
  const res = await page.request.post("/api/notes", { data: { title, content: CONTENT } });
  expect(res.status(), `POST /api/notes → ${res.status()} ${await res.text()}`).toBe(201);
  return (await res.json()) as Created;
}

const block = (page: Page, type: "codeBlock" | "mermaid" | "math") => page.locator(`[data-testid="note-editor"] [data-content-type="${type}"]`);
const copyButton = (scope: Locator) => scope.locator("button[data-kb-block-copy]");
const clipboardText = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

async function grantClipboard(context: BrowserContext): Promise<void> {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: E2E_ORIGIN });
}

/** Waits until the diagram and the formula are drawn, so the buttons sit where they will stay. */
async function waitForBlocks(page: Page): Promise<void> {
  await expect(block(page, "codeBlock")).toHaveCount(1, { timeout: 15_000 });
  await expect(block(page, "mermaid").locator("svg").first()).toBeVisible({ timeout: 20_000 });
  await expect(block(page, "math").locator(".katex-display")).toBeVisible({ timeout: 20_000 });
}

/** Clicks the block's copy button, checks the clipboard and the Copied state, and waits for it to revert. */
async function copyAndCheck(page: Page, scope: Locator, expected: string): Promise<void> {
  await page.evaluate(() => navigator.clipboard.writeText("(clipboard before)"));
  const button = copyButton(scope);
  await expect(button).toHaveAttribute("aria-label", "Copy");
  await button.click();
  await expect(button).toHaveAttribute("aria-label", "Copied");
  await expect.poll(() => clipboardText(page)).toBe(expected);
  await expect(button).toHaveAttribute("aria-label", "Copy", { timeout: 5_000 });
}

test("89-1 editor: each block's button copies its source, the caret stays where it was, and the language picker still works", async ({ page }) => {
  test.setTimeout(120_000);
  await loginAs(page, ADMIN.email, ADMIN.password);
  await grantClipboard(page.context());
  const note = await createNoteViaApi(page, `E2E code copy ${RUN}`);
  await page.goto(pathOf(note));
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue(note.title, { timeout: 15_000 });
  await waitForBlocks(page);

  const editor = editorLocator(page);
  await clickEndOfParagraph(page, editor.getByText("Intro line", { exact: true }));
  await waitForEditorSelection(page);

  const code = block(page, "codeBlock");
  await copyAndCheck(page, code, CODE);
  await copyAndCheck(page, block(page, "mermaid"), MERMAID);
  await copyAndCheck(page, block(page, "math"), TEX);

  // Typing lands where the caret was before the three presses: none of them took focus or moved the selection.
  await page.keyboard.type("XY");
  await expect(editor.getByText("Intro lineXY", { exact: true })).toBeVisible();
  await expect(code.locator("code")).toHaveText(CODE);
  await expect(page.getByRole("textbox", { name: "LaTeX source" })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Mermaid source" })).toHaveCount(0);

  // The picker sits next to the button and still changes the language; the button copies the code, not the label.
  const select = code.locator("select");
  await select.selectOption("python");
  await expect(select).toHaveValue("python");
  await copyAndCheck(page, block(page, "codeBlock"), CODE);
});

test("89-2 the button is not note content: copying the whole note and the markdown export leave it out", async ({ page }) => {
  test.setTimeout(120_000);
  await loginAs(page, ADMIN.email, ADMIN.password);
  await grantClipboard(page.context());
  const note = await createNoteViaApi(page, `E2E code copy export ${RUN}`);
  await page.goto(pathOf(note));
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue(note.title, { timeout: 15_000 });
  await waitForBlocks(page);

  const editor = editorLocator(page);
  await clickEndOfParagraph(page, editor.getByText("Outro line", { exact: true }));
  await waitForEditorSelection(page);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ControlOrMeta+c");
  const copied = await clipboardText(page);
  expect(copied).toContain("Intro line");
  expect(copied).toContain(CODE);
  expect(copied).toContain("Outro line");
  expect(copied).not.toMatch(/Copy|複製/);

  const res = await page.request.get(`/api/notes/${note.id}/content`);
  expect(res.status()).toBe(200);
  const { markdown } = (await res.json()) as { markdown: string };
  // The ```ts fence is stored under the language's canonical id.
  expect(markdown).toContain(["```typescript", CODE, "```"].join("\n"));
  expect(markdown).toContain(["```mermaid", MERMAID, "```"].join("\n"));
  expect(markdown).toContain(["```math", TEX, "```"].join("\n"));
  expect(markdown).not.toMatch(/Copy|複製/);
});

test("89-3 a viewer's read-only page has the buttons and they copy", async ({ browser }) => {
  test.setTimeout(180_000);
  const viewer = { email: randomEmail(), password: "e2e-code-copy-viewer-pw" };
  const owner = await browser.newContext();
  let note: Created;
  try {
    const page = await owner.newPage();
    await loginAs(page, ADMIN.email, ADMIN.password);
    await page.goto("/");
    await createUserViaInvite(page, viewer);
    note = await createNoteViaApi(page, `E2E code copy viewer ${RUN}`);
    const shared = await page.request.put(`/api/notes/${note.id}/shares`, { data: { email: viewer.email, role: "viewer" } });
    expect(shared.status(), await shared.text()).toBe(200);
  } finally {
    await owner.close();
  }

  const context = await browser.newContext();
  try {
    await grantClipboard(context);
    const page = await context.newPage();
    await loginAs(page, viewer.email, viewer.password);
    await page.goto(pathOf(note));
    await expect(page.getByRole("status").filter({ hasText: /^Read-only/ })).toBeVisible({ timeout: 15_000 });
    await waitForBlocks(page);
    await expect(editorLocator(page)).toHaveCount(0);
    await expect(block(page, "codeBlock").locator("select")).toBeDisabled();

    await copyAndCheck(page, block(page, "codeBlock"), CODE);
    await copyAndCheck(page, block(page, "mermaid"), MERMAID);
    await copyAndCheck(page, block(page, "math"), TEX);
    await expect(page.getByRole("textbox", { name: "Mermaid source" })).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("89-4 phone: the buttons show without hover and a tap copies", async ({ browser }) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  try {
    await grantClipboard(context);
    const page = await context.newPage();
    await loginAs(page, ADMIN.email, ADMIN.password);
    const note = await createNoteViaApi(page, `E2E code copy phone ${RUN}`);
    await page.goto(pathOf(note));
    await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue(note.title, { timeout: 15_000 });
    await waitForBlocks(page);

    for (const type of ["codeBlock", "mermaid", "math"] as const) {
      const button = copyButton(block(page, type));
      await button.scrollIntoViewIfNeeded();
      // The opacity that counts is the product along the ancestors (the Mermaid and math groups fade, not the button).
      const shown = await button.evaluate((el) => {
        let opacity = 1;
        for (let node: Element | null = el; node; node = node.parentElement) opacity *= Number(getComputedStyle(node).opacity);
        return opacity;
      });
      expect(shown, `${type}: the button must be visible on touch, where nothing hovers`).toBeGreaterThan(0.3);
    }

    const button = copyButton(block(page, "codeBlock"));
    const box = await button.boundingBox();
    if (!box) throw new Error("the copy button has no box");
    await page.evaluate(() => navigator.clipboard.writeText("(clipboard before)"));
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await expect(button).toHaveAttribute("aria-label", "Copied");
    await expect.poll(() => clipboardText(page)).toBe(CODE);
  } finally {
    await context.close();
  }
});
