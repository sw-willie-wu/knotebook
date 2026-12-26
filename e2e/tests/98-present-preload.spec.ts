import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { E2E_ORIGIN } from "../ports.js";
import { ADMIN, createNote, createUserViaInvite, editorLocator, loginAs, randomEmail, waitForEditorSelection } from "./helpers.js";

/**
 * #233: the presentation chunk is warmed on hover/focus of a present entry, not on page load. Asserts network behaviour only
 * (which requests happen when); how much faster the first click gets is a timing question that does not belong in a CI assertion.
 */

const ORIGIN = E2E_ORIGIN;
const CHUNK = /\/PresentationOverlay[^/]*\.js(\?|$)/;

let noteUrl = "";
let publicUrl = "";
let ownerState: Awaited<ReturnType<BrowserContext["storageState"]>>;

function watchChunk(page: Page): string[] {
  const urls: string[] = [];
  page.on("request", (request) => {
    if (CHUNK.test(request.url())) urls.push(request.url());
  });
  return urls;
}

async function openNote(browser: Browser, options: { hasTouch?: boolean } = {}) {
  const context = await browser.newContext({ storageState: ownerState, ...options });
  const page = await context.newPage();
  const chunk = watchChunk(page);
  await page.goto(noteUrl);
  await page.locator('[data-testid="note-editor"]').first().waitFor({ timeout: 15_000 });
  await page.waitForLoadState("networkidle");
  return { context, page, chunk };
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  // Toggling a public link on admin would eat its PUBLIC_LINK_LIMIT allowance (see helpers.ts), so use a fresh account.
  const owner = { email: randomEmail(), password: "e2e-owner-password-1", displayName: "Preload owner" };
  const adminContext = await browser.newContext();
  try {
    const adminPage = await adminContext.newPage();
    await loginAs(adminPage, ADMIN.email, ADMIN.password);
    await createUserViaInvite(adminPage, owner);
  } finally {
    await adminContext.close();
  }
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await loginAs(page, owner.email, owner.password);
    await createNote(page, `E2E preload ${Date.now()}`);
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: ORIGIN });
    await editorLocator(page).click();
    await waitForEditorSelection(page);
    await page.evaluate((text) => navigator.clipboard.writeText(text), "## Slide One\n\none text\n\n## Slide Two\n\ntwo text\n");
    await page.keyboard.press("ControlOrMeta+v");
    await expect(editorLocator(page).getByText("two text")).toBeVisible({ timeout: 15_000 });
    noteUrl = page.url();
    await page.getByRole("button", { name: "Share", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Share note" });
    const publicRadio = dialog.getByRole("radio", { name: /^Public link/ });
    await expect(publicRadio).toBeEnabled();
    const publish = page.waitForResponse((res) => res.url().endsWith("/public-link") && res.request().method() === "PUT");
    await publicRadio.check();
    expect((await publish).status()).toBe(200);
    const ref = await dialog.getByLabel("Public link URL").inputValue();
    publicUrl = `/p/${ref}`;
    await expect(async () => {
      const res = await page.request.get(`/api/public/notes/${ref}`);
      expect(res.status()).toBe(200);
      expect(Buffer.from(((await res.json()) as { ydoc: string }).ydoc, "base64").toString("utf8")).toContain("two text");
    }).toPass({ timeout: 20_000 });
    ownerState = await context.storageState();
  } finally {
    await context.close();
  }
});

async function expectPresenting(page: Page): Promise<void> {
  await expect(page.locator(".reveal.ready")).toBeVisible({ timeout: 15_000 });
  await expect(page.locator(".reveal .slides section.present[data-kn-slide-id]")).toBeAttached();
}

test("P1: the chunk is not requested on load or when the menu opens, is requested once on hovering Present, and not again on a second hover", async ({ browser }) => {
  const { context, page, chunk } = await openNote(browser);
  try {
    expect(chunk).toEqual([]);
    await page.getByRole("button", { name: "More", exact: true }).click();
    const item = page.getByRole("menuitem", { name: "Present" });
    await expect(item).toBeVisible();
    await page.waitForTimeout(500);
    expect(chunk, "opening the menu alone must not load the chunk").toEqual([]);

    await item.hover();
    await expect.poll(() => chunk.length).toBe(1);

    await page.mouse.move(5, 400); // leave the item, then come back
    await item.hover();
    await page.waitForTimeout(500);
    expect(chunk).toHaveLength(1);

    await item.click();
    await expectPresenting(page);
    expect(chunk).toHaveLength(1);
  } finally {
    await context.close();
  }
});

test("P2: keyboard focus on the Present item loads the chunk (no pointer involved)", async ({ browser }) => {
  const { context, page, chunk } = await openNote(browser);
  try {
    await page.getByRole("button", { name: "More", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menuitem", { name: "Present" })).toBeVisible();
    // Walk the items with the arrow keys until Present has focus; the chunk must not load before that. Focus follows the key
    // asynchronously, so wait for each move to land before pressing again (else the walk overshoots).
    const activeText = () => page.evaluate(() => document.activeElement?.textContent?.trim() ?? "");
    let current = await activeText();
    for (let i = 0; i < 25 && current !== "Present"; i++) {
      expect(chunk, "chunk requested before Present was focused").toEqual([]);
      const before = current;
      await page.keyboard.press("ArrowDown");
      await expect.poll(activeText).not.toBe(before);
      current = await activeText();
    }
    expect(current).toBe("Present");
    await expect.poll(() => chunk.length).toBe(1);
    await page.keyboard.press("Enter");
    await expectPresenting(page);
  } finally {
    await context.close();
  }
});

test("P3: touch (no hover before the tap) still opens the presentation from the menu", async ({ browser }) => {
  const { context, page, chunk } = await openNote(browser, { hasTouch: true });
  try {
    expect(chunk).toEqual([]);
    await page.getByRole("button", { name: "More", exact: true }).tap();
    await page.getByRole("menuitem", { name: "Present" }).tap();
    await expectPresenting(page);
    expect(chunk.length).toBeLessThanOrEqual(1);
  } finally {
    await context.close();
  }
});

test("P4: a click with no prior hover opens the presentation (the chunk is loaded by the click itself)", async ({ browser }) => {
  const { context, page, chunk } = await openNote(browser);
  try {
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Present" }).dispatchEvent("click");
    await expectPresenting(page);
    expect(chunk).toHaveLength(1);
  } finally {
    await context.close();
  }
});

test("P5: public page: no chunk on load, hover and keyboard focus on Present load it once, click opens it; click without hover works", async ({ browser }) => {
  const hoverCtx = await browser.newContext();
  const focusCtx = await browser.newContext();
  const coldCtx = await browser.newContext();
  try {
    const hover = await hoverCtx.newPage();
    const hoverChunk = watchChunk(hover);
    await hover.goto(publicUrl);
    const button = hover.getByRole("button", { name: "Present" });
    await expect(button).toBeVisible();
    await hover.waitForLoadState("networkidle");
    expect(hoverChunk).toEqual([]);
    await button.hover();
    await expect.poll(() => hoverChunk.length).toBe(1);
    await button.hover();
    await hover.mouse.move(5, 400);
    await button.hover();
    await hover.waitForTimeout(500);
    expect(hoverChunk).toHaveLength(1);
    await button.click();
    await expectPresenting(hover);
    expect(hoverChunk).toHaveLength(1);

    const focus = await focusCtx.newPage();
    const focusChunk = watchChunk(focus);
    await focus.goto(publicUrl);
    await expect(focus.getByRole("button", { name: "Present" })).toBeVisible();
    await focus.waitForLoadState("networkidle");
    expect(focusChunk).toEqual([]);
    await focus.keyboard.press("Tab"); // the first focusable control on the public page is the Present button or a link before it
    for (let i = 0; i < 6 && focusChunk.length === 0; i++) {
      if (await focus.evaluate(() => document.activeElement?.textContent?.trim() === "Present")) break;
      await focus.keyboard.press("Tab");
    }
    await expect.poll(() => focusChunk.length).toBe(1);

    const cold = await coldCtx.newPage();
    const coldChunk = watchChunk(cold);
    await cold.goto(publicUrl);
    await cold.getByRole("button", { name: "Present" }).dispatchEvent("click");
    await expectPresenting(cold);
    expect(coldChunk).toHaveLength(1);
  } finally {
    await hoverCtx.close();
    await focusCtx.close();
    await coldCtx.close();
  }
});
