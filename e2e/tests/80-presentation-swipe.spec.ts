import { expect, test, type Page } from "@playwright/test";
import { E2E_ORIGIN } from "../ports.js";
import { ADMIN, createNote, editorLocator, loginAs, waitForEditorSelection } from "./helpers.js";

/**
 * #573: on a presentation slide that scrolls vertically (data-prevent-swipe), a one-finger horizontal swipe changes slide, a vertical
 * swipe scrolls, short moves do nothing, and wide tables / code blocks keep their own horizontal scrolling. Real touch events via CDP.
 */

const ORIGIN = E2E_ORIGIN;

async function pasteMarkdown(page: Page, markdown: string): Promise<void> {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: ORIGIN });
  await editorLocator(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  await waitForEditorSelection(page);
  await page.evaluate((text) => navigator.clipboard.writeText(text), markdown);
  await page.keyboard.press("ControlOrMeta+v");
}

async function currentSlideId(page: Page): Promise<string | null> {
  return page.evaluate(() => document.querySelector(".reveal .slides section.present[data-kn-slide-id]")?.getAttribute("data-kn-slide-id") ?? null);
}

async function slideIdContaining(page: Page, text: string): Promise<string> {
  const id = await page.evaluate(
    (needle) => Array.from(document.querySelectorAll(".reveal .slides section[data-kn-slide-id]")).find((s) => s.textContent?.includes(needle))?.getAttribute("data-kn-slide-id") ?? null,
    text,
  );
  expect(id, `no slide containing ${text}`).not.toBeNull();
  return id!;
}

async function swipe(page: Page, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const steps = 12;
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: from.x, y: from.y }] });
  for (let i = 1; i <= steps; i++) {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps }],
    });
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await cdp.detach();
}

const scrollTopOf = (page: Page, id: string) => page.locator(`section[data-kn-slide-id="${id}"]`).evaluate((el) => el.scrollTop);

test("S1 (#573): swipe on slides that scroll vertically - horizontal changes slide once, vertical scrolls, short/diagonal-vertical moves do nothing, wide code and tables keep their own swipe, non-scrolling slides unchanged", async ({ browser }) => {
  test.setTimeout(180_000);
  const title = `E2E swipe ${Date.now()}`;
  const lines = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join("\n\n");
  const cols = 20;
  const table = [
    `| ${Array.from({ length: cols }, (_, i) => `WideHeader${i + 1}`).join(" | ")} |`,
    `| ${Array.from({ length: cols }, () => "---").join(" | ")} |`,
    `| ${Array.from({ length: cols }, (_, i) => `W1C${i + 1}`).join(" | ")} |`,
  ].join("\n");
  const markdown = [
    "## Short one", "", "short one text", "",
    "## Long", "", lines("long", 60), "",
    "## Short two", "", "short two text", "",
    "## Long code", "", lines("lc", 25), "", "```ts", `const wideCode = "${"x".repeat(300)}";`, "```", "", lines("lcafter", 25), "",
    "## Long table", "", lines("lt", 25), "", table, "", lines("ltafter", 25), "",
    "## Last", "", "last text", "",
  ].join("\n");

  const desktop = await browser.newContext();
  const owner = await desktop.newPage();
  await loginAs(owner, ADMIN.email, ADMIN.password);
  await createNote(owner, title);
  await pasteMarkdown(owner, markdown);
  const mobile = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 640 } });
  try {
    await expect(editorLocator(owner).getByText("ltafter 25")).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => owner.url()).toContain("/n/"); // note url is stable
    const noteUrl = owner.url();
    const page = await mobile.newPage();
    await loginAs(page, ADMIN.email, ADMIN.password);
    await page.goto(`${noteUrl}?present`);
    await expect(page.locator(".reveal.ready")).toBeVisible({ timeout: 20_000 });
    const shortOne = await slideIdContaining(page, "short one text");
    const long = await slideIdContaining(page, "long 60");
    const shortTwo = await slideIdContaining(page, "short two text");
    const longCode = await slideIdContaining(page, "wideCode");
    const longTable = await slideIdContaining(page, "WideHeader1");
    const last = await slideIdContaining(page, "last text");
    const section = (id: string) => page.locator(`section[data-kn-slide-id="${id}"]`);
    const settle = () => page.waitForTimeout(700); // any double advance would land within the animation

    await page.keyboard.press("ArrowRight");
    await expect.poll(() => currentSlideId(page)).toBe(shortOne);
    expect(await section(shortOne).getAttribute("data-prevent-swipe")).toBeNull();

    // non-scrolling slide: one swipe = exactly one slide (no double change from the new handler)
    await swipe(page, { x: 330, y: 320 }, { x: 60, y: 320 });
    await settle();
    expect(await currentSlideId(page)).toBe(long);
    await expect(section(long)).toHaveAttribute("data-prevent-swipe", "");
    await page.screenshot({ path: "test-results/swipe-1-long-top.png" });

    // vertical swipe scrolls and does not change slide; a mostly-vertical drag with some horizontal drift neither
    await swipe(page, { x: 200, y: 520 }, { x: 200, y: 160 });
    await settle();
    expect(await scrollTopOf(page, long)).toBeGreaterThan(0);
    expect(await currentSlideId(page)).toBe(long);
    const top1 = await scrollTopOf(page, long);
    await swipe(page, { x: 150, y: 520 }, { x: 230, y: 160 });
    await settle();
    expect(await scrollTopOf(page, long)).toBeGreaterThan(top1);
    expect(await currentSlideId(page)).toBe(long);
    await page.screenshot({ path: "test-results/swipe-2-long-scrolled.png" });

    // short horizontal move (<40px) does nothing
    await swipe(page, { x: 200, y: 320 }, { x: 170, y: 320 });
    await settle();
    expect(await currentSlideId(page)).toBe(long);

    // swipe right (prev) on the scrolling slide goes back, then swipe left comes forward again: exactly one step each
    await swipe(page, { x: 60, y: 320 }, { x: 330, y: 320 });
    await settle();
    expect(await currentSlideId(page)).toBe(shortOne);
    await swipe(page, { x: 330, y: 320 }, { x: 60, y: 320 });
    await settle();
    expect(await currentSlideId(page)).toBe(long);

    // horizontal swipe on the scrolling slide, mid-scroll position, changes slide once (a slightly diagonal swipe counts)
    await swipe(page, { x: 330, y: 400 }, { x: 60, y: 340 });
    await settle();
    expect(await currentSlideId(page)).toBe(shortTwo);
    await page.screenshot({ path: "test-results/swipe-3-short-two.png" });

    // slide with a wide code block inside a scrolling slide
    await swipe(page, { x: 330, y: 320 }, { x: 60, y: 320 });
    await settle();
    expect(await currentSlideId(page)).toBe(longCode);
    const widePre = section(longCode).locator("pre");
    await expect(widePre).toHaveAttribute("data-prevent-swipe", "");
    await widePre.scrollIntoViewIfNeeded();
    await page.screenshot({ path: "test-results/swipe-4-wide-code.png" });
    const preBox = (await widePre.boundingBox())!;
    await swipe(page, { x: preBox.x + preBox.width - 20, y: preBox.y + preBox.height / 2 }, { x: preBox.x + 20, y: preBox.y + preBox.height / 2 });
    await settle();
    await expect.poll(() => widePre.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    expect(await currentSlideId(page)).toBe(longCode);
    // the same swipe outside the code block (text above it) still changes slide
    await section(longCode).evaluate((el) => (el.scrollTop = 0));
    await swipe(page, { x: 330, y: 300 }, { x: 60, y: 300 });
    await settle();
    expect(await currentSlideId(page)).toBe(longTable);

    // wide table inside a scrolling slide
    const wrap = section(longTable).locator(".kn-present-table");
    await expect(wrap).toHaveAttribute("data-prevent-swipe", "");
    await wrap.scrollIntoViewIfNeeded();
    await page.screenshot({ path: "test-results/swipe-5-wide-table.png" });
    const wrapBox = (await wrap.boundingBox())!;
    await swipe(page, { x: wrapBox.x + wrapBox.width - 20, y: wrapBox.y + wrapBox.height / 2 }, { x: wrapBox.x + 20, y: wrapBox.y + wrapBox.height / 2 });
    await settle();
    await expect.poll(() => wrap.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    expect(await currentSlideId(page)).toBe(longTable);
    await section(longTable).evaluate((el) => (el.scrollTop = 0));
    await swipe(page, { x: 330, y: 300 }, { x: 60, y: 300 });
    await settle();
    expect(await currentSlideId(page)).toBe(last);
  } finally {
    await mobile.close();
    await desktop.close();
  }
});
