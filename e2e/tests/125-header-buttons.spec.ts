import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { ADMIN, createNote, createUserViaInvite, loginAs, randomEmail } from "./helpers.js";

const RUN = Date.now();
const PASSWORD = "e2e-header-buttons-pw";
const ALL = ["favorite", "width", "copy_link", "add_tag", "present", "compare", "ai_edits", "export", "move_to", "copy_to"] as const;
/** What the ⋮ menu calls each button's action. */
const MENU_ITEM: Record<(typeof ALL)[number], string> = {
  favorite: "Add to favorites",
  width: "Width",
  copy_link: "Copy link",
  add_tag: "Add tag",
  present: "Present",
  compare: "Compare side by side…",
  ai_edits: "AI edit history",
  export: "Export",
  move_to: "Move to…",
  copy_to: "Copy to…",
};

// By attribute, not by role: an open menu makes the rest of the page aria-hidden, and a role query then finds no header at all.
const headerOf = (page: Page): Locator => page.locator("header").filter({ has: page.locator("[data-kb-tour-target=noteMenu]") }).first();
const more = (page: Page): Locator => headerOf(page).getByRole("button", { name: "More", exact: true });
const pinsShown = (page: Page): Promise<(string | undefined)[]> =>
  headerOf(page)
    .locator("[data-header-control]")
    .evaluateAll((els) => els.filter((el) => el.getBoundingClientRect().width > 0).map((el) => (el as HTMLElement).dataset.headerControl));

async function withPerson(browser: Browser, title: string, run: (page: Page, context: BrowserContext) => Promise<void>, options: Parameters<Browser["newContext"]>[0] = {}): Promise<void> {
  const alice = { email: randomEmail(), password: PASSWORD, displayName: `Alice ${RUN}` };
  const adminContext = await browser.newContext();
  try {
    const admin = await adminContext.newPage();
    await loginAs(admin, ADMIN.email, ADMIN.password);
    await createUserViaInvite(admin, alice);
  } finally {
    await adminContext.close();
  }
  const setupContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  let url: string;
  try {
    const setup = await setupContext.newPage();
    await loginAs(setup, alice.email, alice.password);
    // Without a folder or a group there is nowhere to move a note to, so Move to… isn't offered at all.
    const folder = await setup.request.post("/api/folders", { data: { name: `E2E header buttons ${RUN}`, space: { kind: "personal" } } });
    expect(folder.status(), await folder.text()).toBe(201);
    await createNote(setup, title);
    url = setup.url();
  } finally {
    await setupContext.close();
  }
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, ...options });
  try {
    const page = await context.newPage();
    await loginAs(page, alice.email, alice.password);
    await page.goto(url);
    await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue(title, { timeout: 15_000 });
    await run(page, context);
  } finally {
    await context.close();
  }
}

async function choose(page: Page, noteHeaderButtons: readonly string[]): Promise<void> {
  const saved = await page.request.patch("/api/auth/profile", { data: { noteHeaderButtons } });
  expect(saved.status(), await saved.text()).toBe(200);
  await page.reload();
  await expect(page.getByRole("textbox", { name: "Note title" })).toBeVisible({ timeout: 15_000 });
}

async function rowNames(page: Page): Promise<(string | null)[]> {
  return page.getByRole("region", { name: "In the header" }).getByRole("checkbox").evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")));
}

test("choosing and ordering the header's buttons from the note's own menu, kept after a reload", async ({ browser }) => {
  await withPerson(browser, `E2E header buttons ${RUN}`, async (page) => {
    await expect.poll(() => pinsShown(page)).toEqual(["favorite", "width"]);
    await more(page).click();
    await page.getByRole("menuitem", { name: "Customize buttons…", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Header buttons" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Restore defaults" })).toBeDisabled();

    await page.getByRole("checkbox", { name: "Present", exact: true }).click();
    // The name is part of the target too.
    await page.getByRole("region", { name: "In the ⋮ menu" }).getByText("Export", { exact: true }).click();
    await expect.poll(() => rowNames(page)).toEqual(["Favorite", "Width", "Present", "Export"]);

    const row = (name: string) => page.getByRole("listitem").filter({ has: page.getByRole("checkbox", { name, exact: true }) });
    const grip = (await row("Export").locator("[title='Drag to reorder']").boundingBox())!;
    const first = (await row("Favorite").boundingBox())!;
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + grip.width / 2, first.y + 10, { steps: 12 });
    await expect.poll(() => rowNames(page)).toEqual(["Export", "Favorite", "Width", "Present"]);
    const dropped = page.waitForResponse((r) => r.url().endsWith("/api/auth/profile") && r.request().method() === "PATCH");
    await page.mouse.up();
    expect((await dropped).status()).toBe(200);

    const stepped = page.waitForResponse((r) => r.url().endsWith("/api/auth/profile") && r.request().method() === "PATCH");
    await page.getByRole("button", { name: "Move Width down", exact: true }).click();
    expect((await stepped).status()).toBe(200);
    await expect.poll(() => rowNames(page)).toEqual(["Export", "Favorite", "Present", "Width"]);

    await page.keyboard.press("Escape");
    await expect(page.getByRole("heading", { level: 1, name: "Header buttons" })).toHaveCount(0);
    await expect.poll(() => pinsShown(page)).toEqual(["export", "favorite", "present", "width"]);

    await page.reload();
    await expect.poll(() => pinsShown(page), { timeout: 15_000 }).toEqual(["export", "favorite", "present", "width"]);
    const lefts = await headerOf(page)
      .locator("[data-header-control], [data-kb-tour-target=share], [data-kb-tour-target=noteMenu]")
      .evaluateAll((els) => els.filter((el) => el.getBoundingClientRect().width > 0).map((el) => ({ left: el.getBoundingClientRect().left, name: el.getAttribute("aria-label") })).sort((a, b) => a.left - b.left).map((el) => el.name));
    expect(lefts.slice(-2)).toEqual(["Share", "More"]);
    expect(lefts).toHaveLength(6);
  });
});

test("every width: buttons stay inside the header, and what it doesn't show is in ⋮, without doubled lines", async ({ browser }) => {
  test.setTimeout(180_000);
  await withPerson(browser, `E2E header buttons fit ${RUN}`, async (page) => {
    await choose(page, ALL);
    const counts: number[] = [];
    for (const width of [1440, 1100, 900, 767, 700, 640]) {
      await page.setViewportSize({ width, height: 900 });
      await more(page).click();
      const menu = page.getByRole("menu");
      await expect(menu).toBeVisible();
      await expect(async () => {
        const shown = await pinsShown(page);
        for (const id of ALL) {
          await expect(menu.getByRole("menuitem", { name: MENU_ITEM[id], exact: true }), `${width}px: ${id}`).toHaveCount(shown.includes(id) ? 0 : 1, { timeout: 500 });
        }
      }).toPass({ timeout: 10_000 });
      const shown = await pinsShown(page);
      counts.push(shown.length);
      console.log(`MEASURE fit vw=${width} shown=${shown.join()}`);
      // Width goes first, then from the end.
      const others = ALL.filter((id) => id !== "width");
      expect(shown.filter((id) => id !== "width"), `${width}px`).toEqual(others.slice(0, shown.filter((id) => id !== "width").length));
      if (shown.includes("width")) expect(shown, `${width}px`).toHaveLength(ALL.length);

      const geometry = await headerOf(page).evaluate((h) => {
        const box = h.getBoundingClientRect();
        const right = box.right - parseFloat(getComputedStyle(h).paddingRight);
        const rights = [...h.querySelectorAll("button")].map((b) => b.getBoundingClientRect()).filter((r) => r.width > 1).map((r) => r.right);
        return { overflow: h.scrollWidth - h.clientWidth, beyond: Math.max(...rights) - right, title: h.querySelector("input")!.getBoundingClientRect().width };
      });
      expect(geometry.overflow, `${width}px`).toBeLessThanOrEqual(0);
      expect(geometry.beyond, `${width}px`).toBeLessThanOrEqual(0.5);
      expect(geometry.title, `${width}px`).toBeGreaterThanOrEqual(64);

      const lines = await menu.evaluate((el) =>
        [...el.children].filter((c) => getComputedStyle(c).display !== "none" && c.getBoundingClientRect().height > 0).map((c) => (c.getAttribute("role") === "separator" ? "-" : "x")).join(""),
      );
      expect(lines, `${width}px`).not.toMatch(/^-|--|-$/);
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
    }
    expect(counts[0]).toBe(ALL.length);
    // Not strictly fewer at each step: below 36rem the connection text goes away and makes room again.
    expect(counts.at(-1)).toBeLessThan(ALL.length);
  });
});

test("Present goes fullscreen from its button; Move to opens straight on the places; clearing everything leaves Share and ⋮", async ({ browser }) => {
  await withPerson(browser, `E2E header buttons press ${RUN}`, async (page) => {
    await choose(page, ["present", "move_to", "copy_to"]);
    await headerOf(page).getByRole("button", { name: "Present", exact: true }).click();
    await expect.poll(() => page.evaluate(() => document.fullscreenElement !== null)).toBe(true);
    const presentation = page.getByRole("dialog", { name: /— presentation$/ });
    await expect(presentation).toBeVisible({ timeout: 15_000 });
    await expect(page.locator(".reveal.ready")).toBeVisible({ timeout: 15_000 });
    // A synthetic Escape doesn't leave fullscreen the way the browser's own does, and the presentation leaves that one to the browser.
    await page.evaluate(() => document.exitFullscreen());
    await page.waitForTimeout(350); // the 300 ms anti-double-exit window
    await page.keyboard.press("Escape");
    await expect(presentation).toHaveCount(0);

    await expect(more(page)).toBeVisible();
    const copyTo = headerOf(page).getByRole("button", { name: "Copy to…", exact: true });
    await copyTo.click();
    await page.getByRole("menuitem", { name: "Make a copy", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(copyTo).toBeFocused();

    await choose(page, []);
    expect(await pinsShown(page)).toEqual([]);
    await expect(headerOf(page).getByRole("button", { name: "Share", exact: true })).toBeVisible();
  });
});

test("phone: the first two that a phone has, Export as a sheet, Add tag focused at once, and arrows instead of dragging", async ({ browser }) => {
  await withPerson(
    browser,
    `E2E header buttons phone ${RUN}`,
    async (page) => {
      await choose(page, ["width", "compare", "export", "add_tag", "favorite"]);
      await expect.poll(() => pinsShown(page)).toEqual(["export", "add_tag"]);

      await headerOf(page).getByRole("button", { name: "Export", exact: true }).tap();
      const sheet = page.getByRole("menu");
      await expect(sheet.getByRole("menuitem", { name: "Markdown (plain text)" })).toBeVisible();
      await expect(sheet.getByText("Export", { exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(sheet).toHaveCount(0);

      const addTag = headerOf(page).getByRole("button", { name: "Add tag", exact: true });
      // Synchronous within the click, which is what lets a phone raise its keyboard.
      expect(
        await addTag.evaluate((el: HTMLElement) => {
          el.click();
          return document.activeElement?.tagName;
        }),
      ).toBe("INPUT");
      await page.keyboard.press("Escape");
      await expect(addTag).toBeFocused();

      await more(page).tap();
      await expect(sheet.getByRole("menuitem", { name: "Add to favorites", exact: true })).toBeVisible();
      await expect(sheet.getByRole("menuitem", { name: "Export", exact: true })).toHaveCount(0);
      await sheet.getByRole("menuitem", { name: "Customize buttons…", exact: true }).tap();
      await expect(page.getByRole("heading", { level: 1, name: "Header buttons" })).toBeVisible();
      await expect(page.locator("[title='Drag to reorder']")).toHaveCount(0);
      await page.getByRole("button", { name: "Move Favorite up", exact: true }).tap();
      await expect.poll(() => rowNames(page)).toEqual(["Width", "Compare side by side", "Export", "Favorite", "Add tag"]);
      await expect(page.getByRole("listitem").filter({ hasText: "Also on phones" }).getByRole("checkbox")).toHaveCount(2);
    },
    { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
  );
});
