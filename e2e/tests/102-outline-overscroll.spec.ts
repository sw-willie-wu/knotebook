import { expect, test } from "@playwright/test";
import { E2E_ORIGIN } from "../ports.js";
import { ADMIN, loginAs } from "./helpers.js";

/**
 * Wheel over a scrolling outline never scrolls the note behind it (#677).
 * - 102-1: with the panel open on a note whose outline is taller than the viewport, the wheel at the end of the list leaves the note where it was and the list at its end.
 */

test.use({ actionTimeout: 15_000 });

const VIEWPORT = { width: 1440, height: 900 };

const filler = (tag: string): string => Array.from({ length: 6 }, (_, i) => `${tag} filler paragraph ${i}`).join("\n\n");
const LONG_MD = Array.from({ length: 80 }, (_, i) => [`## Section ${i + 1}`, filler(`s${i + 1}`)].join("\n\n")).join("\n\n");

test("102-1 wheel at the end of the outline list does not scroll the note", async ({ browser }) => {
  const context = await browser.newContext({ viewport: VIEWPORT });
  try {
    const page = await context.newPage();
    await loginAs(page, ADMIN.email, ADMIN.password);
    const res = await page.request.post("/api/notes", { headers: { Origin: E2E_ORIGIN }, data: { title: `Outline overscroll ${Date.now()}`, content: LONG_MD } });
    expect(res.status(), await res.text()).toBe(201);
    const note = (await res.json()) as { slug: string; ownerHandle: string };
    await page.goto(`/n/${note.ownerHandle}/${note.slug}`);
    await expect(page.getByRole("textbox", { name: "Note title" })).toBeVisible({ timeout: 15_000 });

    const scroller = page.getByTestId("article-column").locator("xpath=ancestor::div[contains(@class,'overflow-y-auto')][1]");
    const noteTop = (): Promise<number> => scroller.evaluate((el) => el.scrollTop);
    const rail = page.getByTestId("outline-rail");
    await expect(rail).toBeVisible({ timeout: 15_000 });
    await rail.hover();
    const panel = page.getByTestId("outline-panel");
    await expect(panel).toBeVisible();
    const list = panel.locator("[data-outline-item]").first().locator("xpath=ancestor::*[contains(@class,'overflow-y-auto')][1]");
    expect(await list.evaluate((el) => el.scrollHeight - el.clientHeight), "the outline list scrolls").toBeGreaterThan(100);
    expect(await noteTop()).toBe(0);

    const listBottom = (): Promise<number> => list.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
    await list.hover();
    for (let i = 0; i < 30 && (await listBottom()) > 1; i++) {
      await page.mouse.wheel(0, 600);
      await page.waitForTimeout(100);
      expect(await noteTop(), "scrolling the list moved the note").toBe(0);
    }
    expect(await listBottom(), "the wheel scrolls the list to its end").toBeLessThanOrEqual(1);

    for (let i = 0; i < 4; i++) {
      await page.mouse.wheel(0, 600);
      await page.waitForTimeout(150);
    }
    await expect(panel).toBeVisible();
    expect(await noteTop(), "the wheel past the end of the list scrolled the note").toBe(0);
    expect(await listBottom()).toBeLessThanOrEqual(1);
  } finally {
    await context.close();
  }
});
