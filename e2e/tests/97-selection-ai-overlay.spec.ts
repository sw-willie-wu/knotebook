import { test, expect, type Locator, type Page } from "@playwright/test";
import { E2E_ORIGIN } from "../ports.js";
import { ADMIN, chooseSelectOption, adminNav, createNote, editorLocator, loginAs, openSiteAdmin, selectionAiBox, waitForEditorSelection } from "./helpers.js";

/**
 * #265: the selection-AI diff preview is an in-note overlay (ProseMirror decoration): the anchored blocks are dimmed and the preview
 * sits right after them, inside the editor DOM but never in the Y.Doc. Setup creates its own /fast provider with Default model ticked.
 */

const RUN_ID = Date.now();
const PROVIDER_NAME = `E2E Overlay Provider ${RUN_ID}`;
const REWRITTEN_TEXT = "E2E rewritten text"; // FINAL_CONTENT of e2e/stubs/ai-stub.mjs

test.describe.configure({ mode: "serial" });

const para = (n: number) => `Overlay paragraph ${n} for the in-note preview check.`;

async function writeParagraphs(page: Page, paragraphs: string[]): Promise<void> {
  const editor = editorLocator(page);
  await editor.waitFor({ timeout: 15_000 });
  await editor.click();
  for (let i = 0; i < paragraphs.length; i += 1) {
    await editor.pressSequentially(paragraphs[i]!);
    if (i < paragraphs.length - 1) {
      await waitForEditorSelection(page);
      await page.keyboard.press("Enter");
    }
  }
}

/** The note's own blocks (outside the preview host), as text. */
async function noteBlocks(page: Page): Promise<string[]> {
  return editorLocator(page).evaluate((el) =>
    Array.from(el.querySelectorAll(":scope > .bn-block-group > .bn-block-outer")).map((b) => (b.textContent ?? "").trim()),
  );
}

const host = (page: Page) => page.locator(".kb-ai-overlay-host");
const preview = (page: Page) => page.getByTestId("selection-ai-preview");

/** Drag-free multi-block selection: click the first block, then Shift+Down/End over the next ones. */
async function selectBlocks(page: Page, first: string, count: number): Promise<void> {
  await editorLocator(page).getByText(first, { exact: true }).click();
  await waitForEditorSelection(page);
  await page.keyboard.press("Home");
  for (let i = 0; i < count - 1; i += 1) await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+End");
}

async function openBox(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "AI", exact: true }).click();
  const box = selectionAiBox(page);
  await expect(box).toBeVisible();
  return box;
}

async function run(page: Page, box: Locator): Promise<void> {
  const input = box.getByRole("textbox", { name: "Instruction for the selected text" });
  await input.fill("Shorten it");
  await input.press("Enter");
  await expect(preview(page)).toContainText(REWRITTEN_TEXT, { timeout: 15_000 });
}

test("create provider (/fast, Default model ticked) and set apply mode to preview", async ({ browser }) => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await loginAs(page, ADMIN.email, ADMIN.password);
    await openSiteAdmin(page);
    await adminNav(page, "AI agents");
    await page.getByRole("button", { name: "Add provider", exact: true }).click();
    const dlg = page.getByRole("dialog", { name: "Add provider" });
    await dlg.locator("#ai-provider-name").fill(PROVIDER_NAME);
    await chooseSelectOption(page, dlg.locator("#ai-provider-type"), "OpenAI-compatible");
    await dlg.locator("#ai-provider-base-url").fill("http://ai-stub:9500/fast");
    await dlg.getByRole("button", { name: "Create", exact: true }).click();
    await expect(dlg).not.toBeVisible();
    await page.getByRole("row", { name: `${PROVIDER_NAME} details`, exact: true }).getByRole("button", { name: "Add model", exact: true }).click();
    const m = page.getByRole("dialog", { name: "Add model" });
    await m.getByLabel("Model ID", { exact: true }).fill("e2e-overlay-model");
    await m.getByLabel("Display name", { exact: true }).fill(`E2E Overlay Model ${RUN_ID}`);
    await m.getByLabel("Default model", { exact: true }).check();
    await m.getByRole("button", { name: "Create", exact: true }).click();
    await expect(m).not.toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page).toHaveURL(/\/$/);
  } finally {
    await context.close();
  }
});

test("outside media in the result, also in a list item and a details block, reaches neither the preview nor the note, and nothing off the site is requested", async ({ browser }) => {
  const context = await browser.newContext();
  const offSite: string[] = [];
  context.on("request", (request) => {
    const url = new URL(request.url());
    if ((url.protocol === "http:" || url.protocol === "https:") && url.origin !== E2E_ORIGIN) offSite.push(request.url());
  });
  try {
    const page = await context.newPage();
    await loginAs(page, ADMIN.email, ADMIN.password);
    await createNote(page, `E2E overlay ${RUN_ID} outside`);
    const paragraph = "E2E-OUTSIDE-IMAGE paragraph to shorten."; // e2e/stubs/ai-stub.mjs adds outside media to its answer for this word
    await writeParagraphs(page, [paragraph]);
    await selectBlocks(page, paragraph, 1);
    const box = await openBox(page);
    await run(page, box);
    await expect(box.getByTestId("selection-ai-left-out")).toHaveText("3 outside images or media files the AI added were left out.");
    await expect(preview(page).locator("img, video")).toHaveCount(0);
    await box.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(box).toBeHidden();
    await expect.poll(() => noteBlocks(page)).toContain(REWRITTEN_TEXT);
    await expect(editorLocator(page)).toContainText("item");
    await expect(editorLocator(page)).toContainText("more");
    await expect(editorLocator(page).locator("img, video")).toHaveCount(0);
    expect(offSite).toEqual([]);
  } finally {
    await context.close();
  }
});

test("preview appears in place after the anchored blocks, blocks dimmed, doc unchanged until Apply; Cancel restores everything", async ({ browser }) => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await loginAs(page, ADMIN.email, ADMIN.password);
    await createNote(page, `E2E overlay ${RUN_ID} a`);
    const paragraphs = Array.from({ length: 6 }, (_, i) => para(i));
    await writeParagraphs(page, paragraphs);
    const before = await noteBlocks(page);

    await selectBlocks(page, paragraphs[1]!, 2);
    const box = await openBox(page);
    await run(page, box);

    // Placement: host is inside the editor, directly after the last anchored block, before paragraph 3.
    await expect(host(page)).toHaveCount(1);
    await expect(editorLocator(page).locator(".kb-ai-overlay-target")).toHaveCount(2);
    const order = await editorLocator(page).evaluate((el) => {
      const kids = Array.from(el.querySelectorAll(":scope > .bn-block-group > *"));
      return kids.map((k) => (k.classList.contains("kb-ai-overlay-host") ? "HOST" : (k.textContent ?? "").slice(0, 20)));
    });
    expect(order.indexOf("HOST")).toBe(3); // blocks 0,1,2 then host
    expect(order.filter((x) => x === "HOST")).toHaveLength(1);
    const op = await editorLocator(page).locator(".kb-ai-overlay-target").first().evaluate((e) => getComputedStyle(e).opacity);
    expect(Number(op)).toBeLessThan(0.9);

    // The Y.Doc / document is untouched while the preview shows (no preview text in the note's own blocks).
    expect(await noteBlocks(page)).toEqual(before);
    expect(await noteBlocks(page)).not.toContain(REWRITTEN_TEXT);

    // Cancel: everything back, no leftover decoration.
    await box.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(box).toBeHidden();
    await expect(host(page)).toHaveCount(0);
    await expect(editorLocator(page).locator(".kb-ai-overlay-target")).toHaveCount(0);
    expect(await noteBlocks(page)).toEqual(before);

    // Typing still works afterwards.
    await editorLocator(page).getByText(paragraphs[5]!, { exact: true }).click();
    await page.keyboard.press("End");
    await page.keyboard.type(" typed after");
    await expect(editorLocator(page)).toContainText("typed after");
  } finally {
    await context.close();
  }
});

test("Apply replaces the anchored blocks, removes the overlay, and one undo restores", async ({ browser }) => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await loginAs(page, ADMIN.email, ADMIN.password);
    await createNote(page, `E2E overlay ${RUN_ID} b`);
    const paragraphs = Array.from({ length: 5 }, (_, i) => para(i));
    await writeParagraphs(page, paragraphs);
    const before = await noteBlocks(page);

    await selectBlocks(page, paragraphs[1]!, 2);
    const box = await openBox(page);
    await run(page, box);
    await box.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(box).toBeHidden();
    await expect(host(page)).toHaveCount(0);
    await expect(editorLocator(page).locator(".kb-ai-overlay-target")).toHaveCount(0);
    await expect.poll(async () => (await noteBlocks(page)).join("|")).toContain(REWRITTEN_TEXT);
    const after = await noteBlocks(page);
    expect(after).not.toContain(paragraphs[1]!);
    expect(after).toContain(paragraphs[0]!);
    expect(after).toContain(paragraphs[4]!);

    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => noteBlocks(page)).toEqual(before);
  } finally {
    await context.close();
  }
});

test("other blocks stay usable while the preview shows; Escape closes it; a collaborator never sees the preview in the doc", async ({ browser }) => {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  try {
    const page = await ctxA.newPage();
    await loginAs(page, ADMIN.email, ADMIN.password);
    await createNote(page, `E2E overlay ${RUN_ID} c`);
    const noteUrl = page.url();
    const paragraphs = Array.from({ length: 12 }, (_, i) => para(i));
    await writeParagraphs(page, paragraphs);

    const other = await ctxB.newPage();
    await loginAs(other, ADMIN.email, ADMIN.password);
    await other.goto(noteUrl);
    await expect(editorLocator(other)).toContainText(paragraphs[11]!, { timeout: 15_000 });

    await selectBlocks(page, paragraphs[2]!, 2);
    const box = await openBox(page);
    await run(page, box);
    await expect(host(page)).toHaveCount(1);

    // Collaborator: no preview, no dimming, no host, doc identical.
    await expect(host(other)).toHaveCount(0);
    await expect(other.locator(".kb-ai-overlay-target")).toHaveCount(0);
    await expect(editorLocator(other)).not.toContainText(REWRITTEN_TEXT);
    // ... and edits made by the collaborator elsewhere arrive while the preview is open, and the overlay survives them.
    await editorLocator(other).getByText(paragraphs[9]!, { exact: true }).click();
    await waitForEditorSelection(other);
    await other.keyboard.press("End");
    await other.keyboard.type(" REMOTE");
    await expect(editorLocator(page)).toContainText("REMOTE", { timeout: 10_000 });
    await expect(host(page)).toHaveCount(1);
    await expect(preview(page)).toContainText(REWRITTEN_TEXT);

    // Own typing in another block while the preview is up.
    await editorLocator(page).getByText(paragraphs[6]!, { exact: true }).click();
    await page.keyboard.press("End");
    await page.keyboard.type(" LOCAL");
    await expect(editorLocator(page)).toContainText(`${paragraphs[6]} LOCAL`);
    await expect(editorLocator(other)).toContainText(`${paragraphs[6]} LOCAL`, { timeout: 10_000 });
    // Typing elsewhere does not close the box, and the preview stays with it.
    await expect(box).toBeVisible();
    await expect(host(page)).toHaveCount(1);
    await box.focus();
    await page.keyboard.press("Escape");
    await expect(box).toBeHidden();
    await expect(host(page)).toHaveCount(0);
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});

test("screen readers: the preview is a named group and Apply points to it", async ({ browser }) => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await loginAs(page, ADMIN.email, ADMIN.password);
    await createNote(page, `E2E overlay ${RUN_ID} aria`);
    const paragraphs = Array.from({ length: 4 }, (_, i) => para(i));
    await writeParagraphs(page, paragraphs);
    await selectBlocks(page, paragraphs[1]!, 1);
    const box = await openBox(page);
    await run(page, box);
    const group = page.getByRole("group", { name: "AI suggestion", exact: true });
    await expect(group).toHaveCount(1);
    await expect(group).toHaveClass(/kb-ai-overlay-host/);
    const id = await group.getAttribute("id");
    expect(id).toBeTruthy();
    await expect(box.getByRole("button", { name: "Apply", exact: true })).toHaveAttribute("aria-controls", id!);
  } finally {
    await context.close();
  }
});

test("hovering a table in the preview does not bring up the note's table handles or side menu, or throw", async ({ browser }) => {
  const context = await browser.newContext();
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: E2E_ORIGIN });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await loginAs(page, ADMIN.email, ADMIN.password);
    await createNote(page, `E2E overlay ${RUN_ID} table`);
    const editor = editorLocator(page);
    await editor.click();
    await editor.pressSequentially("Plain line above the table");
    await waitForEditorSelection(page);
    await page.keyboard.press("Enter");
    await page.evaluate((text) => navigator.clipboard.writeText(text), "| TblA | TblB |\n| --- | --- |\n| c1 | c2 |\n");
    await page.keyboard.press("ControlOrMeta+v");
    await expect(editor.locator("table")).toHaveCount(1, { timeout: 10_000 });
    await editor.getByText("TblA", { exact: true }).click();
    await waitForEditorSelection(page);
    await page.keyboard.press("Home");
    await page.keyboard.press("Shift+End");
    const box = await openBox(page);
    await run(page, box);
    // Start from a state with no handles: the pointer leaves the note's table for the plain line, then enters the preview.
    const plain = editor.getByText("Plain line above the table", { exact: true });
    await plain.hover();
    await expect(page.locator(".bn-table-handle, .bn-extend-button")).toHaveCount(0);
    // Positive control: over a note block the side menu does show buttons, so the check below is not vacuous.
    await expect(page.locator(".bn-side-menu button").first()).toBeVisible();
    const previewTable = host(page).locator("table");
    await expect(previewTable).toHaveCount(1); // the original table is shown as the deleted block
    const cell = previewTable.getByText("TblB", { exact: true });
    await cell.hover();
    await page.mouse.move((await cell.boundingBox())!.x + 5, (await cell.boundingBox())!.y + 8, { steps: 6 });
    await page.waitForTimeout(500);
    await expect(page.locator(".bn-table-handle, .bn-extend-button")).toHaveCount(0);
    // The side menu still sees the hover, but the preview's block ids are not in the note, so it must show no buttons.
    await expect(page.locator(".bn-side-menu button")).toHaveCount(0);
    expect(errors.filter((m) => !m.includes("ResizeObserver loop")), "pageerror").toEqual([]);
  } finally {
    await context.close();
  }
});

test("keyboard: Tab from the box does not get trapped in the preview, and the preview is read-only", async ({ browser }) => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await loginAs(page, ADMIN.email, ADMIN.password);
    await createNote(page, `E2E overlay ${RUN_ID} d`);
    const paragraphs = Array.from({ length: 4 }, (_, i) => para(i));
    await writeParagraphs(page, paragraphs);
    await selectBlocks(page, paragraphs[1]!, 1);
    const box = await openBox(page);
    await run(page, box);
    await expect(preview(page).locator('[contenteditable="true"]')).toHaveCount(0);
    // Tab from the box walks over its buttons and never lands inside the preview.
    await box.focus();
    for (let i = 0; i < 6; i += 1) {
      await page.keyboard.press("Tab");
      expect(await page.evaluate(() => document.activeElement?.closest(".kb-ai-overlay-host") ?? null)).toBeNull();
    }
    await box.focus();
    // Typing into the preview must not change anything.
    const before = await noteBlocks(page);
    await preview(page).click();
    await page.keyboard.type("zzz");
    expect(await noteBlocks(page)).toEqual(before);
    await expect(preview(page)).not.toContainText("zzz");
  } finally {
    await context.close();
  }
});

for (const [label, viewport, colorScheme] of [
  ["narrow", { width: 390, height: 844 }, "light"],
  ["dark", { width: 1280, height: 720 }, "dark"],
] as const) {
  test(`${label}: preview is visible and inside the viewport`, async ({ browser }) => {
    const context = await browser.newContext({ viewport, colorScheme });
    try {
      const page = await context.newPage();
      await loginAs(page, ADMIN.email, ADMIN.password);
      await createNote(page, `E2E overlay ${RUN_ID} ${label}`);
      const paragraphs = Array.from({ length: 4 }, (_, i) => para(i));
      await writeParagraphs(page, paragraphs);
      await selectBlocks(page, paragraphs[1]!, 2);
      const box = await openBox(page);
      await run(page, box);
      const r = (await host(page).boundingBox())!;
      expect(r.x).toBeGreaterThanOrEqual(-1);
      expect(r.x + r.width).toBeLessThanOrEqual(viewport.width + 1);
      const br = (await box.boundingBox())!;
      expect(br.x + br.width).toBeLessThanOrEqual(viewport.width + 1);
      await box.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(host(page)).toHaveCount(0);
    } finally {
      await context.close();
    }
  });
}
